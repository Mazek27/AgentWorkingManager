//! Number reservations (`services/counters.ts`, CONTRACT "Number reservations"): per-project named counters (migration
//! numbers, plugin versions) from which a task reserves the next free value. `reserve` runs in one IMMEDIATE
//! transaction (`ctx.mutate`): reading the highest active value and inserting the next one happen under SQLite's write
//! lock, so two callers never read the same base; the partial unique index (project_id, counter, value) WHERE status =
//! 'active' is the last guard. The server never reads the repo: the caller's `floor` (highest value on the freshly
//! pulled main branch) seeds and raises the counter. SQL lives in `awm_db::repo::counters`.
//!
//! Lease mode (ADR-9): an int counter, a passed `floor` and a caller holding the project's unexpired `merge-deploy`
//! lease. The holder is the one merging, so its floor replaces the stored one (also downwards) and it gets exactly
//! floor+1.., displacing whoever held those values. Semver counters and everyone else never lower a floor.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::counters as repo;
use awm_db::repo::leases;
use awm_db::rows::{NumberReservationsRow, ProjectCountersRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::counters::{
    self as h, CounterValue, bump_counter_value, compare_counter_values, format_counter_value,
    infer_counter_shape, parse_counter_value,
};
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::ActivityType;
use awm_shared::model_d::{
    CounterBump, CounterKind, CounterState, LeaseAgentRef, ListReservationsResult,
    NumberReservation, ReleaseReservationResult, ReservationReleaseReason, ReserveNumberInput,
    ReserveNumberResult, ServerEvent, ServerEventType, validate_reserve_number,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// Released reservations shown per counter when `include_released` is set.
pub const RELEASED_RESERVATIONS_SHOWN: i64 = 20;

#[derive(Clone)]
pub struct CountersService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
}

impl Service for CountersService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
        }
    }
}

fn hkind(kind: &str) -> h::CounterKind {
    if kind == "semver" {
        h::CounterKind::Semver
    } else {
        h::CounterKind::Int
    }
}

fn kind_str(k: h::CounterKind) -> &'static str {
    match k {
        h::CounterKind::Int => "int",
        h::CounterKind::Semver => "semver",
    }
}

fn hbump(b: Option<CounterBump>) -> h::CounterBump {
    match b {
        Some(CounterBump::Major) => h::CounterBump::Major,
        Some(CounterBump::Minor) => h::CounterBump::Minor,
        _ => h::CounterBump::Patch,
    }
}

fn reason_str(r: ReservationReleaseReason) -> &'static str {
    match r {
        ReservationReleaseReason::Released => "released",
        ReservationReleaseReason::Superseded => "superseded",
        ReservationReleaseReason::Merged => "merged",
        ReservationReleaseReason::TaskDone => "task_done",
        ReservationReleaseReason::TaskDeleted => "task_deleted",
    }
}

fn cmp(kind: h::CounterKind, a: &str, b: &str) -> i32 {
    compare_counter_values(kind, a, b)
}

fn bump(
    kind: h::CounterKind,
    width: usize,
    base: &str,
    b: h::CounterBump,
) -> Result<String, AwmError> {
    bump_counter_value(kind, width, base, b).map_err(AwmError::Internal)
}

fn reserved_event(project_id: &str) -> ServerEvent {
    ServerEvent::new(ServerEventType::ReservationChanged, project_id)
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// Active rows of a counter, sorted by value.
async fn active_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    counter: &str,
    kind: h::CounterKind,
) -> Result<Vec<NumberReservationsRow>, AwmError> {
    let mut rows = repo::active(conn, project_id, counter).await?;
    rows.sort_by(|a, b| cmp(kind, &a.value, &b.value).cmp(&0));
    Ok(rows)
}

/// Highest of the floor and the active values; None when both are absent.
fn current_of(c: &ProjectCountersRow, active: &[NumberReservationsRow]) -> Option<String> {
    let kind = hkind(&c.kind);
    let mut cur = c.floor.clone();
    for r in active {
        if cur.as_deref().is_none_or(|x| cmp(kind, &r.value, x) > 0) {
            cur = Some(r.value.clone());
        }
    }
    cur
}

async fn to_reservations(
    conn: &mut SqliteConnection,
    rows: &[NumberReservationsRow],
) -> Result<Vec<NumberReservation>, AwmError> {
    let mut keys: HashMap<String, Option<String>> = HashMap::new();
    let mut agents: HashMap<String, Option<LeaseAgentRef>> = HashMap::new();
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let task_key = match &r.task_id {
            Some(id) => {
                if !keys.contains_key(id) {
                    keys.insert(id.clone(), repo::task_key(conn, id).await?);
                }
                keys[id].clone()
            }
            None => None,
        };
        let agent = match &r.agent_id {
            Some(id) => {
                if !agents.contains_key(id) {
                    let a = repo::agent_ref(conn, id)
                        .await?
                        .map(|(id, name, stale_at)| LeaseAgentRef { id, name, stale_at });
                    agents.insert(id.clone(), a);
                }
                agents[id].clone()
            }
            None => None,
        };
        out.push(NumberReservation {
            id: r.id.clone(),
            project_id: r.project_id.clone(),
            counter: r.counter.clone(),
            value: r.value.clone(),
            task_id: r.task_id.clone(),
            task_key,
            agent,
            user_id: r.user_id.clone(),
            note: r.note.clone(),
            status: serde_json::from_value(Value::String(r.status.clone()))
                .map_err(|e| AwmError::Internal(e.to_string()))?,
            release_reason: r
                .release_reason
                .clone()
                .and_then(|s| serde_json::from_value(Value::String(s)).ok()),
            created_at: r.created_at.clone(),
            released_at: r.released_at.clone(),
        });
    }
    Ok(out)
}

async fn one(
    conn: &mut SqliteConnection,
    row: &NumberReservationsRow,
) -> Result<NumberReservation, AwmError> {
    Ok(to_reservations(conn, std::slice::from_ref(row))
        .await?
        .remove(0))
}

async fn state_of(
    conn: &mut SqliteConnection,
    c: &ProjectCountersRow,
    include_released: bool,
) -> Result<CounterState, AwmError> {
    let kind = hkind(&c.kind);
    let mut rows = active_rows(conn, &c.project_id, &c.name, kind).await?;
    let cur = current_of(c, &rows);
    if include_released {
        rows.extend(
            repo::released(conn, &c.project_id, &c.name, RELEASED_RESERVATIONS_SHOWN).await?,
        );
    }
    let next = match &cur {
        Some(v) => Some(bump(kind, c.width as usize, v, h::CounterBump::Patch)?),
        None => None,
    };
    Ok(CounterState {
        name: c.name.clone(),
        kind: if kind == h::CounterKind::Semver {
            CounterKind::Semver
        } else {
            CounterKind::Int
        },
        width: c.width as u32,
        floor: c.floor.clone(),
        current: cur,
        next,
        reservations: to_reservations(conn, &rows).await?,
    })
}

/// A task id or key of a live task, with its project. NotFound when unknown.
async fn resolve_task(
    conn: &mut SqliteConnection,
    reference: &str,
) -> Result<repo::TaskRef, AwmError> {
    if let Some(t) = repo::live_task(conn, reference).await? {
        return Ok(t);
    }
    let by_key = match parse_task_key(reference) {
        Some(k) => repo::live_task_by_key(conn, &k.project_key, k.number as i64).await?,
        None => None,
    };
    by_key.ok_or_else(|| AwmError::not_found("Task", reference, None))
}

impl CountersService {
    async fn release_row(
        &self,
        tx: &mut Tx<ServerEvent>,
        row: &NumberReservationsRow,
        reason: ReservationReleaseReason,
        actor: &Actor,
        ts: &str,
    ) -> Result<NumberReservationsRow, AwmError> {
        let reason = reason_str(reason);
        repo::release(tx.conn(), &row.id, reason, ts).await?;
        let mut input = RecordActivityInput::new(
            row.project_id.clone(),
            ActivityType::ReservationReleased,
            obj(
                json!({"counter": row.counter, "value": row.value, "reservationId": row.id, "reason": reason}),
            ),
        );
        input.task_id = row.task_id.clone();
        input.agent_id = actor.agent_id.clone().or_else(|| row.agent_id.clone());
        input.created_at = Some(ts.to_string());
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(NumberReservationsRow {
            status: "released".into(),
            release_reason: Some(reason.into()),
            released_at: Some(ts.to_string()),
            ..row.clone()
        })
    }

    /// reserve_number: the next free value of `input.counter` for `input.task_id` (see the module comment). The task's
    /// own still-valid reservation comes back unchanged (`reused: true`, no activity); one that main passed (value <=
    /// floor) is released as 'superseded' and replaced; other tasks' active values <= floor are released as 'merged'.
    /// `count` reserves that many consecutive values (one row each; a changed count re-reserves the range). An omitted
    /// floor on a new counter (or "0") means zero. Conflict for an agent of another project; InvalidInput for a floor
    /// that does not fit the counter kind; NotFound for an unknown task.
    /// In lease mode (module comment) the result is floor+1..floor+count: other tasks' active rows of those values are
    /// released as 'superseded', and the own reservation is reused only when it is exactly that range.
    pub async fn reserve(
        &self,
        actor: &Actor,
        input: ReserveNumberInput,
    ) -> Result<ReserveNumberResult, AwmError> {
        validate_reserve_number(&input).map_err(AwmError::from)?;
        let (this, actor) = (self.clone(), actor.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.reserve_tx(tx, &actor, input).await }))
            .await
    }

    async fn reserve_tx(
        &self,
        tx: &mut Tx<ServerEvent>,
        actor: &Actor,
        input: ReserveNumberInput,
    ) -> Result<ReserveNumberResult, AwmError> {
        let ts = now();
        let (task_id, project_id) = resolve_task(tx.conn(), &input.task_id).await?;
        if let Some(agent_id) = actor.agent_id.as_deref().filter(|a| !a.is_empty()) {
            let p = repo::agent_project(tx.conn(), agent_id)
                .await?
                .ok_or_else(|| AwmError::not_found("Agent", agent_id, None))?;
            if p != project_id {
                return Err(AwmError::Conflict(
                    "The task belongs to another project".into(),
                ));
            }
        }

        let name = input.counter.as_str();
        let existing = repo::counter(tx.conn(), &project_id, name).await?;
        // Omitted floor on a new counter (or floor "0" on any): start from zero, so the first value is 1 / 0.0.1.
        let raw_floor = input
            .floor
            .clone()
            .or_else(|| existing.is_none().then(|| "0".to_string()));
        let (kind, width) = match &existing {
            Some(c) => (hkind(&c.kind), c.width as usize),
            None => {
                let s = infer_counter_shape(name, raw_floor.as_deref().unwrap_or("0"));
                (s.kind, s.width)
            }
        };
        let zero_value = match kind {
            h::CounterKind::Semver => CounterValue::Semver([0, 0, 0]),
            h::CounterKind::Int => CounterValue::Int(0),
        };
        let in_lease = match actor.agent_id.as_deref() {
            Some(agent_id) if kind == h::CounterKind::Int && input.floor.is_some() => {
                leases::lease(tx.conn(), &project_id, "merge-deploy")
                    .await?
                    .is_some_and(|l| l.holder_agent_id == agent_id && l.expires_at > ts)
            }
            _ => false,
        };

        let mut floor = existing.as_ref().and_then(|c| c.floor.clone());
        if let Some(raw) = &raw_floor {
            let zero = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == "0";
            let parsed = if zero {
                Some(zero_value)
            } else {
                parse_counter_value(kind, raw)
            };
            let Some(parsed) = parsed else {
                let what = if kind == h::CounterKind::Semver {
                    "x.y.z version"
                } else {
                    "integer"
                };
                return Err(AwmError::InvalidInput(format!(
                    "Floor \"{raw}\" is not a valid {what} for counter \"{name}\" (omit it or pass \"0\" for a new counter)"
                )));
            };
            let normalized = format_counter_value(width, parsed);
            if in_lease
                || floor
                    .as_deref()
                    .is_none_or(|f| cmp(kind, &normalized, f) > 0)
            {
                floor = Some(normalized);
            }
        }
        let floor = floor.unwrap_or_else(|| format_counter_value(width, zero_value));
        let count = input.count.unwrap_or(1) as usize;

        match &existing {
            None => {
                let row = ProjectCountersRow {
                    project_id: project_id.clone(),
                    name: name.to_string(),
                    kind: kind_str(kind).into(),
                    width: width as i64,
                    floor: Some(floor.clone()),
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                };
                repo::insert_counter(tx.conn(), &row).await?;
            }
            Some(c) if c.floor.as_deref() != Some(floor.as_str()) => {
                repo::set_floor(tx.conn(), &project_id, name, &floor, &ts).await?;
            }
            Some(_) => {}
        }
        let counter = repo::counter(tx.conn(), &project_id, name)
            .await?
            .ok_or_else(|| AwmError::Internal("counter row missing".into()))?;

        let mut active = active_rows(tx.conn(), &project_id, name, kind).await?;
        // A floor at or above another task's active value proves that value is on main: retire it ('merged') so the
        // list shows only numbers still in flight. The caller's own one is handled below ('superseded').
        let (merged, rest): (Vec<_>, Vec<_>) = active.into_iter().partition(|r| {
            r.task_id.as_deref() != Some(task_id.as_str()) && cmp(kind, &r.value, &floor) <= 0
        });
        active = rest;
        for r in &merged {
            self.release_row(tx, r, ReservationReleaseReason::Merged, actor, &ts)
                .await?;
        }
        if !merged.is_empty() {
            tx.emit(reserved_event(&project_id));
        }
        let (own, rest): (Vec<_>, Vec<_>) = active
            .into_iter()
            .partition(|r| r.task_id.as_deref() == Some(task_id.as_str()));
        active = rest;
        let mut wanted = Vec::new();
        if in_lease {
            let mut v = floor.clone();
            for _ in 0..count {
                v = bump(kind, width, &v, hbump(input.bump))?;
                wanted.push(v.clone());
            }
            // Released before any insert: the partial unique index allows one active row per value.
            for r in active.iter().filter(|r| wanted.contains(&r.value)) {
                self.release_row(tx, r, ReservationReleaseReason::Superseded, actor, &ts)
                    .await?;
            }
        }
        let mut superseded = None;
        if !own.is_empty() {
            // Still valid (every value above the floor; in lease mode exactly the wanted range) and the same count:
            // returned unchanged.
            let valid = if in_lease {
                own.iter().map(|r| &r.value).eq(&wanted)
            } else {
                own.len() == count && own.iter().all(|r| cmp(kind, &r.value, &floor) > 0)
            };
            if valid {
                return Ok(ReserveNumberResult {
                    reservation: one(tx.conn(), &own[0]).await?,
                    values: own.iter().map(|r| r.value.clone()).collect(),
                    reused: true,
                    superseded: None,
                    counter: state_of(tx.conn(), &counter, false).await?,
                });
            }
            // Main passed one of them, or the count changed: release them all and reserve a fresh consecutive range.
            let mut released = Vec::with_capacity(own.len());
            for r in &own {
                released.push(
                    self.release_row(tx, r, ReservationReleaseReason::Superseded, actor, &ts)
                        .await?,
                );
            }
            superseded = Some(one(tx.conn(), &released[0]).await?);
        }

        let mut base = match current_of(&counter, &active) {
            Some(v) if !in_lease => v,
            _ => floor.clone(),
        };
        let mut rows = Vec::with_capacity(count);
        for _ in 0..count {
            let value = bump(kind, width, &base, hbump(input.bump))?;
            base = value.clone();
            let row = NumberReservationsRow {
                id: new_id(),
                project_id: project_id.clone(),
                counter: name.to_string(),
                value: value.clone(),
                task_id: Some(task_id.clone()),
                agent_id: actor.agent_id.clone(),
                user_id: None,
                note: input.note.clone(),
                status: "active".into(),
                release_reason: None,
                created_at: ts.clone(),
                released_at: None,
            };
            repo::insert_reservation(tx.conn(), &row).await?;
            let mut payload =
                obj(json!({"counter": name, "value": value, "reservationId": row.id}));
            if let Some(n) = input.note.as_deref().filter(|n| !n.is_empty()) {
                payload.insert("note".into(), json!(n));
            }
            let mut a = RecordActivityInput::new(
                project_id.clone(),
                ActivityType::ReservationCreated,
                payload,
            );
            a.task_id = Some(task_id.clone());
            a.agent_id = actor.agent_id.clone();
            a.created_at = Some(ts.clone());
            self.activity
                .record(tx, a, RecordActivityOptions::default())
                .await?;
            rows.push(row);
        }
        tx.emit(reserved_event(&project_id));
        Ok(ReserveNumberResult {
            reservation: one(tx.conn(), &rows[0]).await?,
            values: rows.iter().map(|r| r.value.clone()).collect(),
            reused: false,
            superseded,
            counter: state_of(tx.conn(), &counter, false).await?,
        })
    }

    /// release_reservation: active -> released (reason 'released'); an already released one comes back unchanged
    /// (idempotent, no activity); NotFound for an unknown id.
    pub async fn release(
        &self,
        actor: &Actor,
        reservation_id: &str,
    ) -> Result<ReleaseReservationResult, AwmError> {
        let (this, actor, id) = (self.clone(), actor.clone(), reservation_id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = repo::reservation(tx.conn(), &id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Reservation", &id, None))?;
                    if row.status != "active" {
                        return Ok(ReleaseReservationResult {
                            reservation: one(tx.conn(), &row).await?,
                        });
                    }
                    let released = this
                        .release_row(tx, &row, ReservationReleaseReason::Released, &actor, &now())
                        .await?;
                    tx.emit(reserved_event(&row.project_id));
                    Ok(ReleaseReservationResult {
                        reservation: one(tx.conn(), &released).await?,
                    })
                })
            })
            .await
    }

    /// Releases the active reservations of a task that was finished (`TaskDone`) or trashed (`TaskDeleted`), inside the
    /// caller's transaction (the tasks service's update / delete). The counter floor is never touched here: only a reserve whose
    /// `floor` comes from main (reason `merged`) proves a number is used, a finished task may never have merged it. Emits `reservation.changed {project_id}` when any was released. Returns the number
    /// released. `reason` is `TaskDone` or `TaskDeleted` (as Node's `'task_done' | 'task_deleted'`).
    pub async fn release_for_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
        reason: ReservationReleaseReason,
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        let rows = repo::active_for_task(tx.conn(), task_id).await?;
        if rows.is_empty() {
            return Ok(0);
        }
        let ts = now();
        for r in &rows {
            self.release_row(tx, r, reason, actor, &ts).await?;
        }
        tx.emit(reserved_event(project_id));
        Ok(rows.len())
    }

    /// Sets a counter's floor to exactly `raw` (a human correction: unlike `reserve`, it may lower it). NotFound for an
    /// unknown counter, InvalidInput for a value that does not fit the counter kind. No activity row (shortcut: a
    /// dedicated activity type when the audit trail matters).
    pub async fn set_floor(
        &self,
        project_id: &str,
        name: &str,
        raw: &str,
    ) -> Result<CounterState, AwmError> {
        let (project_id, name, raw) = (project_id.to_string(), name.to_string(), raw.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let c = repo::counter(tx.conn(), &project_id, &name)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Counter", &name, None))?;
                    let kind = hkind(&c.kind);
                    let parsed = if raw.trim() == "0" {
                        Some(match kind {
                            h::CounterKind::Semver => CounterValue::Semver([0, 0, 0]),
                            h::CounterKind::Int => CounterValue::Int(0),
                        })
                    } else {
                        parse_counter_value(kind, &raw)
                    }
                    .ok_or_else(|| {
                        AwmError::InvalidInput(format!(
                            "Floor \"{raw}\" does not fit counter \"{name}\""
                        ))
                    })?;
                    let floor = format_counter_value(c.width as usize, parsed);
                    repo::set_floor(tx.conn(), &project_id, &name, &floor, &now()).await?;
                    tx.emit(reserved_event(&project_id));
                    let c = repo::counter(tx.conn(), &project_id, &name)
                        .await?
                        .ok_or_else(|| AwmError::Internal("counter row missing".into()))?;
                    state_of(tx.conn(), &c, false).await
                })
            })
            .await
    }

    /// One reservation by id (any status), or None.
    pub async fn get(&self, reservation_id: &str) -> Result<Option<NumberReservation>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        match repo::reservation(&mut conn, reservation_id).await? {
            Some(r) => Ok(Some(one(&mut conn, &r).await?)),
            None => Ok(None),
        }
    }

    /// Every counter of the project (sorted by name; `counter` narrows it), with active reservations by value and,
    /// with `include_released`, the newest released ones after them.
    pub async fn list(
        &self,
        project_id: &str,
        counter: Option<&str>,
        include_released: bool,
    ) -> Result<ListReservationsResult, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let rows = repo::counters(&mut conn, project_id, counter.filter(|c| !c.is_empty())).await?;
        let mut counters = Vec::with_capacity(rows.len());
        for c in &rows {
            counters.push(state_of(&mut conn, c, include_released).await?);
        }
        Ok(ListReservationsResult { counters })
    }
}

#[cfg(test)]
mod tests;
