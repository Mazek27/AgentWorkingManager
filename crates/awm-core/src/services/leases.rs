//! Project leases (`services/leases.ts`, CONTRACT "Project leases"): named, TTL-bound mutexes per project (e.g.
//! `merge-deploy`) with a FIFO waiter queue. Every write runs in one IMMEDIATE transaction (`ctx.mutate`): the purge of
//! expired / dead rows, the check and the insert happen under SQLite's write lock, so two agents (on any host, through
//! any server process on the same DB file, Node or Rust) get a lease strictly one after the other; the primary key
//! (project_id, name) is the last guard. A free lease goes to the queue head only. Changes of the holder or of the
//! queue membership record `lease.*` activity and emit `lease.changed {projectId, name}` after commit; a waiter's
//! `seen_at` refresh is silent (no event), so long-polling waiters never wake each other in a loop.
//!
//! The blocking `acquire` (`wait` + `timeoutSec > 0`) waits on a [`tokio::sync::Notify`] fed by a bus subscription
//! (committed `lease.changed` of this project + name, relayed ones included), the holder's expiry, a `poll_ms` re-check
//! (another process on the same DB file, which never reaches this bus), the timeout and an optional abort future. It
//! never holds a transaction while waiting. SQL lives in `awm_db::repo::leases`.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::{AgentsService, is_agent_stale};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use crate::errors::AwmError;
use crate::events::Subscription;
use crate::util::{iso, new_id};
use awm_db::Tx;
use awm_db::repo::leases as repo;
use awm_db::rows::{AgentsRow, ProjectLeaseWaitersRow, ProjectLeasesRow};
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::{ActivityType, Agent};
use awm_shared::model_d::{
    AcquireLeaseInput, AcquireLeaseResult, LEASE_TTL_DEFAULT_SECONDS, LEASE_WAITER_TTL_SECONDS,
    LeaseAgentRef, LeaseHolder, LeaseReleaseReason, LeaseState, LeaseWaiter, ListLeasesResult,
    ReleaseLeaseInput, ReleaseLeaseResult, RenewLeaseInput, RenewLeaseResult, ServerEvent,
    ServerEventType, validate_acquire_lease, validate_release_lease, validate_renew_lease,
};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use sqlx::SqliteConnection;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{Instant, MissedTickBehavior};

#[cfg(test)]
mod tests;

/// How often a long-polling `acquire` re-checks besides the bus wake-ups and the expiry timer: catches changes written
/// by another process on the same DB file (the other colour during a blue/green deploy), which never reach this bus.
pub const LEASE_WAIT_POLL_MS: u64 = 2_000;

/// A long-poll re-check that cannot acquire refreshes the waiter's `seen_at` at most this often (no write per poll).
pub const LEASE_SEEN_REFRESH_MS: i64 = 15_000;

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone, Default)]
pub struct LeasesConfig {
    /// Clock in ms (default now); every TTL / expiry / waiter-liveness decision uses it.
    pub now: Option<Clock>,
    /// Long-poll re-check interval (default LEASE_WAIT_POLL_MS).
    pub poll_ms: Option<u64>,
}

/// Ends a long-poll early with the normal not-acquired result when it resolves (server draining). A client that
/// disconnects just drops the `acquire` future: that also unsubscribes.
pub type AbortSignal = Pin<Box<dyn Future<Output = ()> + Send>>;

#[derive(Default)]
pub struct AcquireOptions {
    pub signal: Option<AbortSignal>,
}

/// What `sweep_expired` removed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LeaseSweepResult {
    /// `projectId/name` of every lease released as expired.
    pub released: Vec<String>,
    /// Number of dead waiter rows dropped (TTL passed, agent stale / removed / gone).
    pub dropped_waiters: usize,
}

#[derive(Debug, Clone)]
struct Normalized {
    name: String,
    ttl_seconds: Option<i64>,
    wait: bool,
    timeout_sec: u32,
    task_id: Option<String>,
    note: Option<String>,
}

fn iso_ms(ms: i64) -> String {
    iso(DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default())
}

/// `Date.parse`; `None` stands for NaN (every comparison with it is false).
fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `Math.max(0, Math.round((to - from) / 1000))`.
fn seconds_between(from_iso: &str, to_ms: i64) -> i64 {
    parse_ms(from_iso).map_or(0, |from| {
        (((to_ms - from) as f64 / 1000.0) + 0.5).floor().max(0.0) as i64
    })
}

fn is_expired(expires_at: &str, now_ms: i64) -> bool {
    parse_ms(expires_at).is_some_and(|t| t <= now_ms)
}

/// Conflict when the caller named an acquisition (`acquiredAt`) and the lease is not that one any more.
fn check_acquisition(
    lease: Option<&ProjectLeasesRow>,
    name: &str,
    agent_id: &str,
    acquired_at: Option<&str>,
) -> Result<(), AwmError> {
    let same = |at| lease.is_some_and(|l| l.holder_agent_id == agent_id && l.acquired_at == at);
    match acquired_at {
        Some(at) if !same(at) => Err(AwmError::Conflict(format!(
            "Lease \"{name}\": the acquisition of {at} ended"
        ))),
        _ => Ok(()),
    }
}

fn position_of(state: &LeaseState, agent_id: &str) -> Option<u32> {
    state
        .queue
        .iter()
        .find(|w| w.agent_id == agent_id)
        .map(|w| w.position)
}

fn agent_ref(a: Option<&AgentsRow>) -> Option<LeaseAgentRef> {
    a.map(|a| LeaseAgentRef {
        id: a.id.clone(),
        name: a.name.clone(),
        stale_at: a.stale_at.clone(),
    })
}

fn changed(project_id: &str, name: &str) -> ServerEvent {
    ServerEvent {
        name: Some(name.to_string()),
        ..ServerEvent::new(ServerEventType::LeaseChanged, project_id)
    }
}

fn reason_str(r: LeaseReleaseReason) -> Value {
    serde_json::to_value(r).unwrap_or(Value::Null)
}

fn payload(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// Removes the bus listener when the long-poll ends, also when its future is dropped (client gone).
struct Unsubscribe(Option<Subscription>);

impl Drop for Unsubscribe {
    fn drop(&mut self) {
        if let Some(s) = self.0.take() {
            s.unsubscribe();
        }
    }
}

#[derive(Clone)]
pub struct LeasesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    clock: Clock,
    poll_ms: u64,
}

impl Service for LeasesService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<LeasesConfig>();
        let this = Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            clock: cfg
                .now
                .clone()
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
            poll_ms: cfg.poll_ms.unwrap_or(LEASE_WAIT_POLL_MS),
        };
        // `agents.onStale((agent) => releaseAllOf(agent, clock()))`
        let hook = this.clone();
        this.agents.on_stale(Arc::new(move |tx, agent, _at| {
            let (s, id) = (hook.clone(), agent.id.clone());
            Box::pin(async move {
                let now = (s.clock)();
                s.release_all_of(tx, &id, now).await
            })
        }));
        this
    }
}

impl LeasesService {
    fn now(&self) -> i64 {
        (self.clock)()
    }

    // --- reads (on any connection: `tx.conn()` inside a transaction, a pool connection outside)

    async fn agents_by_id(
        conn: &mut SqliteConnection,
        ids: Vec<String>,
    ) -> Result<HashMap<String, AgentsRow>, AwmError> {
        let mut ids = ids;
        ids.sort();
        ids.dedup();
        Ok(repo::agents_by_ids(conn, &ids)
            .await?
            .into_iter()
            .map(|a| (a.id.clone(), a))
            .collect())
    }

    /// A waiter that must not stay in the queue: it has not called acquire for LEASE_WAITER_TTL_SECONDS, or its agent
    /// is gone, removed or stale. `live_agent_id` (the caller) is live by definition.
    fn dead_waiter(
        &self,
        w: &ProjectLeaseWaitersRow,
        by_id: &HashMap<String, AgentsRow>,
        now_ms: i64,
        live_agent_id: Option<&str>,
    ) -> bool {
        if Some(w.agent_id.as_str()) == live_agent_id {
            return false;
        }
        if parse_ms(&w.seen_at)
            .is_some_and(|s| s <= now_ms - i64::from(LEASE_WAITER_TTL_SECONDS) * 1000)
        {
            return true;
        }
        by_id.get(&w.agent_id).is_none_or(|a| {
            a.removed_at.is_some()
                || is_agent_stale(
                    &a.last_seen_at,
                    a.stale_at.as_deref(),
                    now_ms,
                    self.agents.stale_after_ms(),
                )
        })
    }

    async fn live_waiters(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        name: &str,
        now_ms: i64,
        live_agent_id: Option<&str>,
    ) -> Result<Vec<ProjectLeaseWaitersRow>, AwmError> {
        let rows = repo::waiters(conn, project_id, name).await?;
        let by_id =
            Self::agents_by_id(conn, rows.iter().map(|w| w.agent_id.clone()).collect()).await?;
        Ok(rows
            .into_iter()
            .filter(|w| !self.dead_waiter(w, &by_id, now_ms, live_agent_id))
            .collect())
    }

    /// The lease as callers see it at `now_ms`: an expired holder shows as free, dead waiters are hidden (a read
    /// never deletes).
    async fn state_of(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        name: &str,
        now_ms: i64,
        live_agent_id: Option<&str>,
    ) -> Result<LeaseState, AwmError> {
        let lease = repo::lease(conn, project_id, name)
            .await?
            .filter(|l| !is_expired(&l.expires_at, now_ms));
        let queue = self
            .live_waiters(conn, project_id, name, now_ms, live_agent_id)
            .await?;
        let mut ids: Vec<String> = lease.iter().map(|l| l.holder_agent_id.clone()).collect();
        ids.extend(queue.iter().map(|w| w.agent_id.clone()));
        let by_id = Self::agents_by_id(conn, ids).await?;
        let mut task_ids: Vec<String> = lease.iter().filter_map(|l| l.task_id.clone()).collect();
        task_ids.extend(queue.iter().filter_map(|w| w.task_id.clone()));
        task_ids.sort();
        task_ids.dedup();
        let keys: HashMap<String, Option<String>> = repo::task_keys(conn, &task_ids)
            .await?
            .into_iter()
            .collect();
        let key_of = |t: &Option<String>| t.as_ref().and_then(|t| keys.get(t).cloned().flatten());
        Ok(LeaseState {
            project_id: project_id.to_string(),
            name: name.to_string(),
            holder: lease.map(|l| LeaseHolder {
                agent: agent_ref(by_id.get(&l.holder_agent_id)),
                task_key: key_of(&l.task_id),
                agent_id: l.holder_agent_id,
                task_id: l.task_id,
                note: l.note,
                ttl_seconds: l.ttl_seconds,
                acquired_at: l.acquired_at,
                renewed_at: l.renewed_at,
                expires_at: l.expires_at,
            }),
            queue: queue
                .into_iter()
                .enumerate()
                .map(|(i, w)| LeaseWaiter {
                    agent: agent_ref(by_id.get(&w.agent_id)),
                    task_key: key_of(&w.task_id),
                    agent_id: w.agent_id,
                    task_id: w.task_id,
                    note: w.note,
                    enqueued_at: w.enqueued_at,
                    seen_at: w.seen_at,
                    position: (i + 1) as u32,
                })
                .collect(),
        })
    }

    /// A task id or key (`AWM-12`) of a live task in `project_id`, as its id; NotFound otherwise (another project's
    /// task included).
    async fn resolve_task(
        conn: &mut SqliteConnection,
        project_id: &str,
        reference: Option<&str>,
    ) -> Result<Option<String>, AwmError> {
        let Some(r) = reference else {
            return Ok(None);
        };
        if let Some(id) = repo::live_task_by_id(conn, project_id, r).await? {
            return Ok(Some(id));
        }
        let by_key = match parse_task_key(r) {
            Some(k) => {
                repo::live_task_by_key(conn, project_id, &k.project_key, k.number as i64).await?
            }
            None => None,
        };
        by_key
            .map(Some)
            .ok_or_else(|| AwmError::not_found("Task", r, None))
    }

    // --- writes inside a transaction

    /// Deletes `lease` and records `lease.released {name, reason, heldSeconds}` (attributed to the holder, or for a
    /// forced release to `forced_by`).
    async fn release_row(
        &self,
        tx: &mut Tx<ServerEvent>,
        lease: &ProjectLeasesRow,
        reason: LeaseReleaseReason,
        now_ms: i64,
        forced_by: Option<String>,
    ) -> Result<(), AwmError> {
        repo::delete_lease(tx.conn(), &lease.project_id, &lease.name).await?;
        let agent_id = if reason == LeaseReleaseReason::Forced {
            forced_by
        } else {
            Some(lease.holder_agent_id.clone())
        };
        self.activity
            .record(
                tx,
                RecordActivityInput {
                    task_id: lease.task_id.clone(),
                    agent_id,
                    created_at: Some(iso_ms(now_ms)),
                    ..RecordActivityInput::new(
                        &lease.project_id,
                        ActivityType::LeaseReleased,
                        payload(json!({
                            "name": lease.name,
                            "reason": reason_str(reason),
                            "heldSeconds": seconds_between(&lease.acquired_at, now_ms),
                        })),
                    )
                },
                Default::default(),
            )
            .await?;
        tx.emit(changed(&lease.project_id, &lease.name));
        Ok(())
    }

    /// Releases this name's lease when it expired (`reason: 'expired'`) and drops its dead waiters (no activity;
    /// `lease.changed`). The caller (`live_agent_id`) is never dropped.
    async fn purge(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        name: &str,
        now_ms: i64,
        live_agent_id: Option<&str>,
    ) -> Result<(), AwmError> {
        if let Some(lease) = repo::lease(tx.conn(), project_id, name).await?
            && is_expired(&lease.expires_at, now_ms)
        {
            self.release_row(tx, &lease, LeaseReleaseReason::Expired, now_ms, None)
                .await?;
        }
        let rows = repo::waiters(tx.conn(), project_id, name).await?;
        let by_id =
            Self::agents_by_id(tx.conn(), rows.iter().map(|w| w.agent_id.clone()).collect())
                .await?;
        let dead: Vec<String> = rows
            .iter()
            .filter(|w| self.dead_waiter(w, &by_id, now_ms, live_agent_id))
            .map(|w| w.id.clone())
            .collect();
        if !dead.is_empty() {
            repo::delete_waiters(tx.conn(), &dead).await?;
            tx.emit(changed(project_id, name));
        }
        Ok(())
    }

    /// Releases every lease `agent_id` holds (`reason: 'stale'`) and drops its waiter rows; runs in the stale sweep's
    /// transaction. A lease a host process renews stays: only its TTL, a release or a force release ends it.
    async fn release_all_of(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
        now_ms: i64,
    ) -> Result<(), AwmError> {
        for lease in repo::held_by(tx.conn(), agent_id).await? {
            if lease.process_bound {
                continue;
            }
            self.release_row(tx, &lease, LeaseReleaseReason::Stale, now_ms, None)
                .await?;
        }
        let waiting = repo::waiting_of(tx.conn(), agent_id).await?;
        let ids: Vec<String> = waiting.iter().map(|w| w.id.clone()).collect();
        repo::delete_waiters(tx.conn(), &ids).await?;
        for w in &waiting {
            tx.emit(changed(&w.project_id, &w.name));
        }
        Ok(())
    }

    /// One acquire attempt in one IMMEDIATE transaction (CONTRACT "Project leases"): purge, then renew (the caller
    /// holds it), take it (free and the caller is the queue head or the queue is empty), or queue / stay queued
    /// (`wait`) or report the existing position (no `wait`: a non-waiting caller never jumps the queue).
    async fn attempt(
        &self,
        agent: &Agent,
        input: &Normalized,
    ) -> Result<AcquireLeaseResult, AwmError> {
        let (this, agent, input) = (self.clone(), agent.clone(), input.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.attempt_in(tx, &agent, &input).await }))
            .await
    }

    async fn attempt_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent: &Agent,
        input: &Normalized,
    ) -> Result<AcquireLeaseResult, AwmError> {
        let now_ms = self.now();
        let ts = iso_ms(now_ms);
        let project_id = agent.project_id.as_str();
        let name = input.name.as_str();
        let me = Some(agent.id.as_str());
        self.purge(tx, project_id, name, now_ms, me).await?;
        let lease = repo::lease(tx.conn(), project_id, name).await?;
        let queue = repo::waiters(tx.conn(), project_id, name).await?;
        let mine = queue.iter().find(|w| w.agent_id == agent.id).cloned();
        let acquired = |state| AcquireLeaseResult {
            acquired: true,
            state,
            position: None,
        };

        if let Some(lease) = lease.as_ref().filter(|l| l.holder_agent_id == agent.id) {
            let ttl = input.ttl_seconds.unwrap_or(lease.ttl_seconds);
            repo::renew_lease(
                tx.conn(),
                project_id,
                name,
                ttl,
                &ts,
                &iso_ms(now_ms + ttl * 1000),
                input.task_id.as_deref(),
                input.note.as_deref(),
                false,
            )
            .await?;
            if let Some(m) = &mine {
                repo::delete_waiters(tx.conn(), std::slice::from_ref(&m.id)).await?;
            }
            tx.emit(changed(project_id, name));
            let state = self
                .state_of(tx.conn(), project_id, name, now_ms, me)
                .await?;
            return Ok(acquired(state));
        }

        if lease.is_none() && queue.first().is_none_or(|w| w.agent_id == agent.id) {
            let ttl = input
                .ttl_seconds
                .or(mine.as_ref().map(|m| m.ttl_seconds))
                .unwrap_or(i64::from(LEASE_TTL_DEFAULT_SECONDS));
            let task_id = input
                .task_id
                .clone()
                .or_else(|| mine.as_ref().and_then(|m| m.task_id.clone()));
            let expires_at = iso_ms(now_ms + ttl * 1000);
            // The primary key (project_id, name) is the last guard: a second holder fails the insert and rolls back.
            repo::insert_lease(
                tx.conn(),
                &ProjectLeasesRow {
                    project_id: project_id.to_string(),
                    name: name.to_string(),
                    holder_agent_id: agent.id.clone(),
                    task_id: task_id.clone(),
                    note: input
                        .note
                        .clone()
                        .or_else(|| mine.as_ref().and_then(|m| m.note.clone())),
                    ttl_seconds: ttl,
                    acquired_at: ts.clone(),
                    renewed_at: ts.clone(),
                    expires_at: expires_at.clone(),
                    process_bound: false,
                },
            )
            .await?;
            if let Some(m) = &mine {
                repo::delete_waiters(tx.conn(), std::slice::from_ref(&m.id)).await?;
            }
            let waited = mine.as_ref().map_or(Value::Null, |m| {
                json!(seconds_between(&m.enqueued_at, now_ms))
            });
            self.activity
                .record(
                    tx,
                    RecordActivityInput {
                        task_id,
                        agent_id: Some(agent.id.clone()),
                        created_at: Some(ts.clone()),
                        ..RecordActivityInput::new(
                            project_id,
                            ActivityType::LeaseAcquired,
                            payload(json!({
                                "name": name,
                                "ttlSeconds": ttl,
                                "expiresAt": expires_at,
                                "waitedSeconds": waited,
                            })),
                        )
                    },
                    Default::default(),
                )
                .await?;
            tx.emit(changed(project_id, name));
            let state = self
                .state_of(tx.conn(), project_id, name, now_ms, me)
                .await?;
            return Ok(acquired(state));
        }

        if let Some(m) = &mine {
            // Still waiting (or asking without `wait` while queued): keep the place, refresh liveness and the request.
            repo::update_waiter(
                tx.conn(),
                &m.id,
                &ts,
                input.ttl_seconds,
                input.task_id.as_deref(),
                input.note.as_deref(),
            )
            .await?;
        } else if input.wait {
            repo::insert_waiter(
                tx.conn(),
                &ProjectLeaseWaitersRow {
                    id: new_id(),
                    project_id: project_id.to_string(),
                    name: name.to_string(),
                    agent_id: agent.id.clone(),
                    task_id: input.task_id.clone(),
                    note: input.note.clone(),
                    ttl_seconds: input
                        .ttl_seconds
                        .unwrap_or(i64::from(LEASE_TTL_DEFAULT_SECONDS)),
                    enqueued_at: ts.clone(),
                    seen_at: ts.clone(),
                },
            )
            .await?;
            let state = self
                .state_of(tx.conn(), project_id, name, now_ms, me)
                .await?;
            let position = position_of(&state, &agent.id);
            self.activity
                .record(
                    tx,
                    RecordActivityInput {
                        task_id: input.task_id.clone(),
                        agent_id: Some(agent.id.clone()),
                        created_at: Some(ts),
                        ..RecordActivityInput::new(
                            project_id,
                            ActivityType::LeaseQueued,
                            payload(json!({"name": name, "position": position})),
                        )
                    },
                    Default::default(),
                )
                .await?;
            tx.emit(changed(project_id, name));
            return Ok(AcquireLeaseResult {
                acquired: false,
                state,
                position,
            });
        }
        let state = self
            .state_of(tx.conn(), project_id, name, now_ms, me)
            .await?;
        let position = position_of(&state, &agent.id);
        Ok(AcquireLeaseResult {
            acquired: false,
            state,
            position,
        })
    }

    // --- long-poll

    /// Read-only pre-check of a long-poll re-attempt: true when a full attempt could hand the lease to the caller
    /// (free or expired, and the caller is the head of the live queue).
    async fn could_acquire(
        &self,
        agent: &Agent,
        name: &str,
        now_ms: i64,
    ) -> Result<bool, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if let Some(l) = repo::lease(&mut c, &agent.project_id, name).await?
            && !is_expired(&l.expires_at, now_ms)
        {
            return Ok(l.holder_agent_id == agent.id);
        }
        let live = self
            .live_waiters(&mut c, &agent.project_id, name, now_ms, Some(&agent.id))
            .await?;
        Ok(live.first().is_none_or(|w| w.agent_id == agent.id))
    }

    /// Refreshes the caller's waiter `seen_at` when it is older than LEASE_SEEN_REFRESH_MS (silent: no event).
    async fn refresh_seen(&self, agent: &Agent, name: &str, now_ms: i64) -> Result<(), AwmError> {
        let (pid, aid, name) = (agent.project_id.clone(), agent.id.clone(), name.to_string());
        let (seen, cutoff) = (iso_ms(now_ms), iso_ms(now_ms - LEASE_SEEN_REFRESH_MS));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Ok(repo::refresh_seen(tx.conn(), &pid, &name, &aid, &seen, &cutoff).await?)
                })
            })
            .await
    }

    /// One re-check; `final_` (timeout / abort) always runs a full attempt.
    async fn retry(
        &self,
        agent: &Agent,
        input: &Normalized,
        final_: bool,
    ) -> Result<AcquireLeaseResult, AwmError> {
        let now_ms = self.now();
        if final_ || self.could_acquire(agent, &input.name, now_ms).await? {
            return self.attempt(agent, input).await;
        }
        self.refresh_seen(agent, &input.name, now_ms).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        let state = self
            .state_of(
                &mut c,
                &agent.project_id,
                &input.name,
                now_ms,
                Some(&agent.id),
            )
            .await?;
        let position = position_of(&state, &agent.id);
        Ok(AcquireLeaseResult {
            acquired: false,
            state,
            position,
        })
    }

    /// Time until the current holder's lease expires (+5 ms); none while the lease is free or ours.
    fn expiry_delay(&self, state: &LeaseState, agent_id: &str) -> Option<Duration> {
        let h = state.holder.as_ref().filter(|h| h.agent_id != agent_id)?;
        let at = parse_ms(&h.expires_at)?;
        Some(Duration::from_millis(
            (at - self.now()).max(0).unsigned_abs() + 5,
        ))
    }

    /// Long-poll: re-attempts on every committed `lease.changed` of this project + name (the `wake` subscription was
    /// taken before the first attempt, so no change is missed), when the holder's lease expires, every `poll_ms` and
    /// once more at the timeout or on abort.
    async fn long_poll(
        &self,
        agent: &Agent,
        input: &Normalized,
        first: AcquireLeaseResult,
        wake: Arc<Notify>,
        mut signal: Option<AbortSignal>,
    ) -> Result<AcquireLeaseResult, AwmError> {
        let deadline = Instant::now() + Duration::from_secs(u64::from(input.timeout_sec));
        let period = Duration::from_millis(self.poll_ms.max(1));
        let mut poll = tokio::time::interval_at(Instant::now() + period, period);
        poll.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut state = first.state;
        loop {
            let expiry = self.expiry_delay(&state, &agent.id);
            let final_ = tokio::select! {
                () = wake.notified() => false,
                _ = poll.tick() => false,
                () = async {
                    match expiry {
                        Some(d) => tokio::time::sleep(d).await,
                        None => std::future::pending().await,
                    }
                } => false,
                () = tokio::time::sleep_until(deadline) => true,
                () = async {
                    match signal.as_mut() {
                        Some(s) => s.await,
                        None => std::future::pending().await,
                    }
                } => true,
            };
            let result = self.retry(agent, input, final_).await?;
            if result.acquired || final_ {
                return Ok(result);
            }
            state = result.state;
        }
    }

    // --- public API

    /// acquire_lease: takes the lease `input.name` in the agent's project, renews it when the agent already holds it,
    /// or queues the agent (`wait`). With `wait` and `timeoutSec > 0` it waits until acquired, the timeout or
    /// `opts.signal` resolves (then the normal not-acquired result). `taskId` = a task id or key of the agent's
    /// project. NotFound for an unknown agent or task.
    pub async fn acquire(
        &self,
        agent_id: &str,
        raw: AcquireLeaseInput,
        opts: AcquireOptions,
    ) -> Result<AcquireLeaseResult, AwmError> {
        validate_acquire_lease(&raw).map_err(AwmError::from)?;
        let agent = self.agents.must_get(agent_id).await?;
        self.agents.touch(agent_id).await?;
        let task_id = {
            let mut c = self.ctx.db.pool().acquire().await?;
            Self::resolve_task(&mut c, &agent.project_id, raw.task_id.as_deref()).await?
        };
        let input = Normalized {
            name: raw.name,
            ttl_seconds: raw.ttl_seconds.map(i64::from),
            wait: raw.wait,
            timeout_sec: if raw.wait { raw.timeout_sec } else { 0 },
            task_id,
            note: raw.note,
        };
        if input.timeout_sec == 0 {
            return self.attempt(&agent, &input).await;
        }
        // Subscribed before the first attempt: a change committed between it and the wait still wakes us.
        let wake = Arc::new(Notify::new());
        let (w, pid, name) = (wake.clone(), agent.project_id.clone(), input.name.clone());
        let _sub = Unsubscribe(Some(self.ctx.subscribe(move |e| {
            if e.r#type == ServerEventType::LeaseChanged
                && e.project_id == pid
                && e.name.as_ref().is_none_or(|n| *n == name)
            {
                w.notify_one();
            }
        })));
        let first = self.attempt(&agent, &input).await?;
        if first.acquired {
            return Ok(first);
        }
        self.long_poll(&agent, &input, first, wake, opts.signal)
            .await
    }

    /// renew_lease: extends the caller's lease to now + `ttlSeconds` (default: the lease's TTL). Conflict when the
    /// caller does not hold it or it already expired. No activity; emits `lease.changed`. With `processBound` a host
    /// process renews on the holder's behalf: the lease outlives the agent, whose liveness is not refreshed. A plain
    /// renewal (or re-acquire) clears that mark. `acquiredAt` limits the call to that acquisition (else Conflict).
    pub async fn renew(
        &self,
        agent_id: &str,
        input: RenewLeaseInput,
    ) -> Result<RenewLeaseResult, AwmError> {
        validate_renew_lease(&input).map_err(AwmError::from)?;
        let agent = self.agents.must_get(agent_id).await?;
        let process_bound = input.process_bound.unwrap_or(false);
        if !process_bound {
            self.agents.touch(agent_id).await?;
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let now_ms = this.now();
                    let (pid, name) = (agent.project_id.as_str(), input.name.as_str());
                    let lease = repo::lease(tx.conn(), pid, name)
                        .await?
                        .filter(|l| l.holder_agent_id == agent.id)
                        .ok_or_else(|| {
                            AwmError::Conflict(format!("Lease \"{name}\": not the holder"))
                        })?;
                    check_acquisition(Some(&lease), name, &agent.id, input.acquired_at.as_deref())?;
                    if is_expired(&lease.expires_at, now_ms) {
                        return Err(AwmError::Conflict(format!(
                            "Lease \"{name}\" expired; acquire it again"
                        )));
                    }
                    let ttl = input.ttl_seconds.map_or(lease.ttl_seconds, i64::from);
                    repo::renew_lease(
                        tx.conn(),
                        pid,
                        name,
                        ttl,
                        &iso_ms(now_ms),
                        &iso_ms(now_ms + ttl * 1000),
                        None,
                        None,
                        process_bound,
                    )
                    .await?;
                    tx.emit(changed(pid, name));
                    let state = this
                        .state_of(tx.conn(), pid, name, now_ms, Some(&agent.id))
                        .await?;
                    Ok(RenewLeaseResult { state })
                })
            })
            .await
    }

    /// release_lease: the holder releases (`lease.released {reason: 'released'}`), a waiter leaves the queue (no
    /// activity); neither: `{released: false, left: false}` (idempotent, no error). An expired lease is purged first.
    /// Releasing a process-bound lease (its renewer does, when the process exits) is no sign of life of the agent.
    /// `acquiredAt` limits the call to that acquisition: Conflict otherwise, and nothing changes (queue place included).
    pub async fn release(
        &self,
        agent_id: &str,
        input: ReleaseLeaseInput,
    ) -> Result<ReleaseLeaseResult, AwmError> {
        validate_release_lease(&input).map_err(AwmError::from)?;
        let agent = self.agents.must_get(agent_id).await?;
        let by_process = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::lease(&mut c, &agent.project_id, &input.name)
                .await?
                .is_some_and(|l| l.process_bound && l.holder_agent_id == agent.id)
        };
        // Only a renewer names the acquisition: no heartbeat either, also when it is stale.
        if !by_process && input.acquired_at.is_none() {
            self.agents.touch(agent_id).await?;
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let now_ms = this.now();
                    let (pid, name) = (agent.project_id.as_str(), input.name.as_str());
                    let held = repo::lease(tx.conn(), pid, name).await?;
                    check_acquisition(
                        held.as_ref(),
                        name,
                        &agent.id,
                        input.acquired_at.as_deref(),
                    )?;
                    this.purge(tx, pid, name, now_ms, Some(&agent.id)).await?;
                    let mut released = false;
                    if let Some(lease) = repo::lease(tx.conn(), pid, name).await?
                        && lease.holder_agent_id == agent.id
                    {
                        this.release_row(tx, &lease, LeaseReleaseReason::Released, now_ms, None)
                            .await?;
                        released = true;
                    }
                    let mine = repo::waiters(tx.conn(), pid, name)
                        .await?
                        .into_iter()
                        .find(|w| w.agent_id == agent.id);
                    if let Some(m) = &mine {
                        repo::delete_waiters(tx.conn(), std::slice::from_ref(&m.id)).await?;
                        tx.emit(changed(pid, name));
                    }
                    let state = this.state_of(tx.conn(), pid, name, now_ms, None).await?;
                    Ok(ReleaseLeaseResult {
                        released,
                        left: mine.is_some(),
                        state,
                    })
                })
            })
            .await
    }

    /// Force release by a UI user (REST, admin): `lease.released {reason: 'forced'}` attributed to `actor`'s agent
    /// (none for the UI). NotFound when nothing is held.
    pub async fn force_release(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<LeaseState, AwmError> {
        let (this, pid, name, by) = (
            self.clone(),
            project_id.to_string(),
            name.to_string(),
            actor.agent_id.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let now_ms = this.now();
                    let lease = repo::lease(tx.conn(), &pid, &name)
                        .await?
                        .filter(|l| !is_expired(&l.expires_at, now_ms))
                        .ok_or_else(|| AwmError::not_found("Lease", &name, None))?;
                    this.release_row(tx, &lease, LeaseReleaseReason::Forced, now_ms, by)
                        .await?;
                    this.state_of(tx.conn(), &pid, &name, now_ms, None).await
                })
            })
            .await
    }

    /// One lease's state (free with an empty queue when unknown). Read-only: expired holders show as free.
    pub async fn get(&self, project_id: &str, name: &str) -> Result<LeaseState, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        self.state_of(&mut c, project_id, name, self.now(), None)
            .await
    }

    /// Every name with a live holder or live waiters, sorted by name. Read-only.
    pub async fn list(&self, project_id: &str) -> Result<ListLeasesResult, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut names = repo::names(&mut c, project_id).await?;
        // JS default sort: UTF-16 code unit order.
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        names.dedup();
        let now_ms = self.now();
        let mut leases = Vec::new();
        for name in names {
            let s = self
                .state_of(&mut c, project_id, &name, now_ms, None)
                .await?;
            if s.holder.is_some() || !s.queue.is_empty() {
                leases.push(s);
            }
        }
        Ok(ListLeasesResult { leases })
    }

    /// Stale sweeper tick: releases every expired lease (`reason: 'expired'`) and drops dead waiters in every project.
    /// Nothing to do: no writes, no events. `now_ms` defaults to the clock.
    pub async fn sweep_expired(&self, now_ms: Option<i64>) -> Result<LeaseSweepResult, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| self.now());
        // Read-only pre-check, so an idle tick takes no write lock; the transaction reads both again.
        {
            let mut c = self.ctx.db.pool().acquire().await?;
            if repo::expired(&mut c, &iso_ms(now_ms)).await?.is_empty()
                && self.dead_rows(&mut c, now_ms).await?.is_empty()
            {
                return Ok(LeaseSweepResult::default());
            }
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut result = LeaseSweepResult::default();
                    for lease in repo::expired(tx.conn(), &iso_ms(now_ms)).await? {
                        this.release_row(tx, &lease, LeaseReleaseReason::Expired, now_ms, None)
                            .await?;
                        result
                            .released
                            .push(format!("{}/{}", lease.project_id, lease.name));
                    }
                    let dead = this.dead_rows(tx.conn(), now_ms).await?;
                    let ids: Vec<String> = dead.iter().map(|w| w.id.clone()).collect();
                    repo::delete_waiters(tx.conn(), &ids).await?;
                    for w in &dead {
                        tx.emit(changed(&w.project_id, &w.name));
                    }
                    result.dropped_waiters = dead.len();
                    Ok(result)
                })
            })
            .await
    }

    async fn dead_rows(
        &self,
        conn: &mut SqliteConnection,
        now_ms: i64,
    ) -> Result<Vec<ProjectLeaseWaitersRow>, AwmError> {
        let rows = repo::all_waiters(conn).await?;
        let by_id =
            Self::agents_by_id(conn, rows.iter().map(|w| w.agent_id.clone()).collect()).await?;
        Ok(rows
            .into_iter()
            .filter(|w| self.dead_waiter(w, &by_id, now_ms, None))
            .collect())
    }
}
