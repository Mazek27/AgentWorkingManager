//! Ported from `leases.test.ts`, one test per `it(...)`. The service clock is the injected `t` (Node `now: () => t`);
//! long-poll cases run on real time with short timeouts instead of fake timers (no tokio `test-util`), and the expiry
//! timer case moves `t` close to the holder's expiry first. Plus a two-process race on the queue.

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::Activity;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};

const NAME: &str = "merge-deploy";
/// Long-poll re-check interval in most cases (long, so the bus and the expiry timer are what wake a waiter).
const POLL_MS: u64 = 30_000;

struct Fx {
    services: Arc<Services>,
    leases: Arc<LeasesService>,
    ctx: ServiceContext,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    /// Start of the leases clock: real now, since agent staleness compares it with real `lastSeenAt` times.
    start: i64,
    t: Arc<AtomicI64>,
}

async fn fx_on(db: Db<ServerEvent>, poll_ms: u64) -> Fx {
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let start = Utc::now().timestamp_millis();
    let t = Arc::new(AtomicI64::new(start));
    let tc = t.clone();
    let services = Services::new(ctx.clone())
        .with_config(LeasesConfig {
            now: Some(Arc::new(move || tc.load(Ordering::SeqCst))),
            poll_ms: Some(poll_ms),
        })
        .start();
    Fx {
        leases: services.get::<LeasesService>(),
        services,
        ctx,
        events,
        start,
        t,
    }
}

async fn fx_poll(poll_ms: u64) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    fx_on(db, poll_ms).await
}

async fn fx() -> Fx {
    fx_poll(POLL_MS).await
}

fn input(v: Value) -> AcquireLeaseInput {
    serde_json::from_value(v).unwrap()
}

fn rel() -> ReleaseLeaseInput {
    ReleaseLeaseInput {
        name: NAME.into(),
        acquired_at: None,
    }
}

fn type_of(a: &Activity) -> String {
    serde_json::to_value(a.activity_type)
        .unwrap()
        .as_str()
        .unwrap()
        .to_string()
}

impl Fx {
    async fn agent_in(&self, name: &str, project: &str) -> Agent {
        self.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
    }

    async fn agent(&self, name: &str) -> Agent {
        self.agent_in(name, "demo").await
    }

    async fn acq(&self, agent_id: &str, v: Value) -> AcquireLeaseResult {
        self.leases
            .acquire(agent_id, input(v), AcquireOptions::default())
            .await
            .unwrap()
    }

    /// A long-poll on a task of its own (the result is awaited later).
    fn spawn_acq(
        &self,
        agent_id: &str,
        v: Value,
        opts: AcquireOptions,
    ) -> tokio::task::JoinHandle<Result<AcquireLeaseResult, AwmError>> {
        let (l, id) = (self.leases.clone(), agent_id.to_string());
        tokio::spawn(async move { l.acquire(&id, input(v), opts).await })
    }

    async fn release(&self, agent_id: &str) -> ReleaseLeaseResult {
        self.leases.release(agent_id, rel()).await.unwrap()
    }

    fn advance(&self, ms: i64) {
        self.t.fetch_add(ms, Ordering::SeqCst);
    }

    fn now(&self) -> i64 {
        self.t.load(Ordering::SeqCst)
    }

    /// Oldest first, `lease.*` only.
    async fn lease_activity(&self, project_id: &str) -> Vec<Activity> {
        let mut rows = self
            .services
            .get::<ActivityService>()
            .list_for_project(project_id, 200, None)
            .await
            .unwrap();
        rows.retain(|a| type_of(a).starts_with("lease."));
        rows.reverse();
        rows
    }

    fn lease_events(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::LeaseChanged)
            .cloned()
            .collect()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    async fn sql(&self, q: &str) {
        awm_db::query(sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn waiter_count(&self) -> i64 {
        awm_db::query_scalar("SELECT count(*) FROM project_lease_waiters")
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

fn queue_ids(s: &LeaseState) -> Vec<String> {
    s.queue.iter().map(|w| w.agent_id.clone()).collect()
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

// --- leases: acquire

// Ported from leases.test.ts "a free lease is acquired: holder, lease.acquired activity, lease.changed with the name"
#[tokio::test]
async fn a_free_lease_is_acquired() {
    let f = fx().await;
    let a = f.agent("alice").await;
    f.clear();
    let r = f.acq(&a.id, json!({"name": NAME})).await;
    assert!(r.acquired);
    assert_eq!(r.position, None);
    let h = r.state.holder.clone().unwrap();
    assert_eq!(h.agent_id, a.id);
    assert_eq!(
        h.agent,
        Some(LeaseAgentRef {
            id: a.id.clone(),
            name: "alice".into(),
            stale_at: None
        })
    );
    assert_eq!(h.ttl_seconds, 1800);
    assert_eq!(h.acquired_at, iso_ms(f.start));
    assert_eq!(h.expires_at, iso_ms(f.start + 1_800_000));
    assert_eq!((h.task_id, h.task_key), (None, None));
    assert!(r.state.queue.is_empty());
    assert_eq!(f.lease_events(), vec![changed(&a.project_id, NAME)]);
    assert!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.r#type == ServerEventType::ActivityAdded)
    );
    let rows = f.lease_activity(&a.project_id).await;
    assert_eq!(type_of(&rows[0]), "lease.acquired");
    assert_eq!(rows[0].agent_id.as_deref(), Some(a.id.as_str()));
    // Stored JSON key order is part of the row.
    assert_eq!(
        serde_json::to_string(&rows[0].payload).unwrap(),
        serde_json::to_string(&json!({
            "name": NAME,
            "ttlSeconds": 1800,
            "expiresAt": iso_ms(f.start + 1_800_000),
            "waitedSeconds": null,
        }))
        .unwrap()
    );
}

// Ported from leases.test.ts "a held lease is not acquired without wait: no queue entry, the holder stays"
#[tokio::test]
async fn a_held_lease_is_not_acquired_without_wait() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    let r = f.acq(&b.id, json!({"name": NAME})).await;
    assert!(!r.acquired);
    assert_eq!(r.position, None);
    assert_eq!(r.state.holder.unwrap().agent_id, a.id);
    assert!(r.state.queue.is_empty());
    assert_eq!(f.waiter_count().await, 0);
}

// Ported from leases.test.ts "re-acquiring by the holder renews it (idempotent, one lease.acquired row)"
#[tokio::test]
async fn re_acquiring_by_the_holder_renews_it() {
    let f = fx().await;
    let a = f.agent("alice").await;
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 60})).await;
    f.advance(30_000);
    let r = f
        .acq(
            &a.id,
            json!({"name": NAME, "ttlSeconds": 120, "note": "deploying"}),
        )
        .await;
    assert!(r.acquired);
    let h = r.state.holder.unwrap();
    assert_eq!(h.acquired_at, iso_ms(f.start));
    assert_eq!(h.renewed_at, iso_ms(f.start + 30_000));
    assert_eq!(h.expires_at, iso_ms(f.start + 150_000));
    assert_eq!(h.ttl_seconds, 120);
    assert_eq!(h.note.as_deref(), Some("deploying"));
    let types: Vec<String> = f
        .lease_activity(&a.project_id)
        .await
        .iter()
        .map(type_of)
        .collect();
    assert_eq!(types, ["lease.acquired"]);
}

// Ported from leases.test.ts "accepts a task key or id of the agent project; another project task is NotFound"
#[tokio::test]
async fn accepts_a_task_key_or_id_of_the_agent_project() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let tasks = f.services.get::<TasksService>();
    let create = |pid: String, title: &'static str| {
        let tasks = tasks.clone();
        async move {
            tasks
                .create(
                    serde_json::from_value(json!({"projectId": pid, "title": title})).unwrap(),
                    &Actor::default(),
                    CreateOpts::default(),
                )
                .await
                .unwrap()
        }
    };
    let task = serde_json::to_value(create(a.project_id.clone(), "Ship it").await).unwrap();
    let (task_id, key) = (
        task["id"].as_str().unwrap().to_string(),
        task["key"].as_str().unwrap().to_string(),
    );
    let r = f
        .acq(&a.id, json!({"name": NAME, "taskId": key.to_lowercase()}))
        .await;
    let h = r.state.holder.unwrap();
    assert_eq!(h.task_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(h.task_key.as_deref(), Some(key.as_str()));
    assert_eq!(
        f.lease_activity(&a.project_id).await[0].task_id.as_deref(),
        Some(task_id.as_str())
    );

    let other = f.agent_in("olga", "other").await;
    let foreign =
        serde_json::to_value(create(other.project_id.clone(), "Elsewhere").await).unwrap();
    let foreign_id = foreign["id"].as_str().unwrap();
    for (agent_id, v) in [
        (a.id.as_str(), json!({"name": "x", "taskId": foreign_id})),
        (a.id.as_str(), json!({"name": "x", "taskId": "NOPE-9"})),
        ("missing", json!({"name": "x"})),
    ] {
        let r = f
            .leases
            .acquire(agent_id, input(v), AcquireOptions::default())
            .await;
        assert!(matches!(r, Err(AwmError::NotFound(_))), "{r:?}");
    }
}

// Ported from leases.test.ts "leases are scoped per project"
#[tokio::test]
async fn leases_are_scoped_per_project() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let o = f.agent_in("olga", "other").await;
    assert!(f.acq(&a.id, json!({"name": NAME})).await.acquired);
    assert!(f.acq(&o.id, json!({"name": NAME})).await.acquired);
}

// --- leases: FIFO queue

// Ported from leases.test.ts "three waiters get the lease in enqueue order; lease.queued rows carry the position"
#[tokio::test]
async fn three_waiters_get_the_lease_in_enqueue_order() {
    let f = fx().await;
    let (a, b, c, d) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("carol").await,
        f.agent("dave").await,
    );
    let wait = json!({"name": NAME, "wait": true});
    f.acq(&a.id, json!({"name": NAME})).await;
    let qb = f.acq(&b.id, wait.clone()).await;
    f.advance(1000);
    let qc = f.acq(&c.id, wait.clone()).await;
    f.advance(1000);
    let qd = f.acq(&d.id, wait.clone()).await;
    assert_eq!(
        [qb.position, qc.position, qd.position],
        [Some(1), Some(2), Some(3)]
    );
    assert_eq!(
        queue_ids(&qd.state),
        [b.id.clone(), c.id.clone(), d.id.clone()]
    );

    f.advance(1000);
    let r = f.release(&a.id).await;
    assert!(r.released && !r.left);
    // The lease is free, but only the queue head may take it.
    let rd = f.acq(&d.id, wait.clone()).await;
    assert!(!rd.acquired);
    assert_eq!(rd.position, Some(3));
    let rc = f.acq(&c.id, wait.clone()).await;
    assert!(!rc.acquired);
    assert_eq!(rc.position, Some(2));
    let gb = f.acq(&b.id, wait.clone()).await;
    assert!(gb.acquired);
    assert_eq!(gb.position, None);
    let q: Vec<(String, u32)> = gb
        .state
        .queue
        .iter()
        .map(|w| (w.agent_id.clone(), w.position))
        .collect();
    assert_eq!(q, [(c.id.clone(), 1), (d.id.clone(), 2)]);

    f.release(&b.id).await;
    assert!(!f.acq(&d.id, wait.clone()).await.acquired);
    assert!(f.acq(&c.id, wait.clone()).await.acquired);
    f.release(&c.id).await;
    assert!(f.acq(&d.id, wait.clone()).await.acquired);

    let rows = f.lease_activity(&a.project_id).await;
    let queued: Vec<(String, Value)> = rows
        .iter()
        .filter(|x| type_of(x) == "lease.queued")
        .map(|x| (x.agent_id.clone().unwrap(), x.payload["position"].clone()))
        .collect();
    assert_eq!(
        queued,
        [
            (b.id.clone(), json!(1)),
            (c.id.clone(), json!(2)),
            (d.id.clone(), json!(3))
        ]
    );
    let acquired: Vec<&Activity> = rows
        .iter()
        .filter(|x| type_of(x) == "lease.acquired")
        .collect();
    let who: Vec<String> = acquired
        .iter()
        .map(|x| x.agent_id.clone().unwrap())
        .collect();
    assert_eq!(who, [a.id, b.id, c.id, d.id]);
    assert_eq!(acquired[1].payload["waitedSeconds"], json!(3));
}

// Ported from leases.test.ts "a non-waiting caller never jumps the queue; a queued caller asking without wait keeps its place"
#[tokio::test]
async fn a_non_waiting_caller_never_jumps_the_queue() {
    let f = fx().await;
    let (a, b, e) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("eve").await,
    );
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&b.id, json!({"name": NAME, "wait": true})).await;
    f.release(&a.id).await;
    let r = f.acq(&e.id, json!({"name": NAME})).await;
    assert!(!r.acquired);
    assert_eq!(r.position, None);
    let r = f.acq(&e.id, json!({"name": NAME, "timeoutSec": 30})).await;
    assert!(!r.acquired);
    assert_eq!(r.position, None);
    assert_eq!(f.waiter_count().await, 1);
    // bob asks without wait: still first, so it takes the free lease.
    assert!(f.acq(&b.id, json!({"name": NAME})).await.acquired);
}

// Ported from leases.test.ts "a waiter that stops calling leaves the queue after the waiter TTL; a dead head is skipped"
#[tokio::test]
async fn a_waiter_that_stops_calling_leaves_the_queue() {
    let f = fx().await;
    let (a, b, c) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("carol").await,
    );
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&b.id, json!({"name": NAME, "wait": true})).await;
    f.advance(60_000);
    f.acq(&c.id, json!({"name": NAME, "wait": true})).await;
    f.advance((i64::from(LEASE_WAITER_TTL_SECONDS) - 60) * 1000 + 1);
    // bob has not called for longer than the waiter TTL: hidden on read, dropped on the next write.
    let s = f.leases.get(&a.project_id, NAME).await.unwrap();
    assert_eq!(queue_ids(&s), [c.id.as_str()]);
    f.release(&a.id).await;
    assert_eq!(f.waiter_count().await, 1);
    assert!(
        f.acq(&c.id, json!({"name": NAME, "wait": true}))
            .await
            .acquired
    );
}

// Ported from leases.test.ts "a removed or stale agent is not the queue head"
#[tokio::test]
async fn a_removed_or_stale_agent_is_not_the_queue_head() {
    let f = fx().await;
    let (a, b, c) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("carol").await,
    );
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&b.id, json!({"name": NAME, "wait": true})).await;
    f.acq(&c.id, json!({"name": NAME, "wait": true})).await;
    f.sql(&format!(
        "UPDATE agents SET removed_at = '{}' WHERE id = '{}'",
        iso_ms(f.start),
        b.id
    ))
    .await;
    f.release(&a.id).await;
    assert!(
        f.acq(&c.id, json!({"name": NAME, "wait": true}))
            .await
            .acquired
    );
}

// --- leases: expiry

// Ported from leases.test.ts "an expired lease is taken over and released with reason expired"
#[tokio::test]
async fn an_expired_lease_is_taken_over() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 10})).await;
    f.advance(9_000);
    assert!(!f.acq(&b.id, json!({"name": NAME})).await.acquired);
    f.advance(2_000);
    // A read shows it free.
    assert!(
        f.leases
            .get(&a.project_id, NAME)
            .await
            .unwrap()
            .holder
            .is_none()
    );
    assert!(f.acq(&b.id, json!({"name": NAME})).await.acquired);
    let rows = f.lease_activity(&a.project_id).await;
    let seq: Vec<(String, String)> = rows
        .iter()
        .map(|x| (type_of(x), x.agent_id.clone().unwrap()))
        .collect();
    assert_eq!(
        seq,
        [
            ("lease.acquired".to_string(), a.id.clone()),
            ("lease.released".to_string(), a.id.clone()),
            ("lease.acquired".to_string(), b.id.clone()),
        ]
    );
    assert_eq!(
        serde_json::to_string(&rows[1].payload).unwrap(),
        serde_json::to_string(&json!({"name": NAME, "reason": "expired", "heldSeconds": 11}))
            .unwrap()
    );
}

// Ported from leases.test.ts "sweepExpired releases expired leases and drops dead waiters; an idle sweep writes nothing"
#[tokio::test]
async fn sweep_expired_releases_and_drops_dead_waiters() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 10})).await;
    f.acq(&b.id, json!({"name": "other", "ttlSeconds": 3600}))
        .await;
    f.acq(&a.id, json!({"name": "other", "wait": true})).await;
    f.clear();
    assert_eq!(
        f.leases.sweep_expired(None).await.unwrap(),
        LeaseSweepResult::default()
    );
    assert!(f.events.lock().unwrap().is_empty());

    f.advance(i64::from(LEASE_WAITER_TTL_SECONDS) * 1000 + 1);
    assert_eq!(
        f.leases.sweep_expired(None).await.unwrap(),
        LeaseSweepResult {
            released: vec![format!("{}/{NAME}", a.project_id)],
            dropped_waiters: 1
        }
    );
    let mut names: Vec<String> = f
        .lease_events()
        .into_iter()
        .map(|e| e.name.unwrap())
        .collect();
    names.sort();
    assert_eq!(names, [NAME, "other"]);
    let list: Vec<(String, Option<String>, usize)> = f
        .leases
        .list(&a.project_id)
        .await
        .unwrap()
        .leases
        .into_iter()
        .map(|l| (l.name, l.holder.map(|h| h.agent_id), l.queue.len()))
        .collect();
    assert_eq!(list, [("other".to_string(), Some(b.id.clone()), 0)]);
    let rows = f.lease_activity(&a.project_id).await;
    let released = rows
        .iter()
        .find(|x| type_of(x) == "lease.released")
        .unwrap();
    assert_eq!(released.payload["name"], json!(NAME));
    assert_eq!(released.payload["reason"], json!("expired"));
}

// Ported from leases.test.ts "the stale sweep releases a stale agent leases (reason stale) and drops its waiter rows"
#[tokio::test]
async fn the_stale_sweep_releases_a_stale_agent_leases() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&b.id, json!({"name": "other"})).await;
    f.acq(&a.id, json!({"name": "other", "wait": true})).await;
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '2000-01-01T00:00:00.000Z' WHERE id = '{}'",
        a.id
    ))
    .await;
    f.clear();
    let swept = f
        .services
        .get::<AgentsService>()
        .sweep_stale(Some(60_000), None)
        .await
        .unwrap();
    assert_eq!(swept.agent_ids, [a.id.as_str()]);
    assert!(
        f.leases
            .get(&a.project_id, NAME)
            .await
            .unwrap()
            .holder
            .is_none()
    );
    assert_eq!(f.waiter_count().await, 0);
    let rows = f.lease_activity(&a.project_id).await;
    let released = rows
        .iter()
        .find(|x| type_of(x) == "lease.released")
        .unwrap();
    assert_eq!(released.agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(released.payload["name"], json!(NAME));
    assert_eq!(released.payload["reason"], json!("stale"));
    let mut names: Vec<String> = f
        .lease_events()
        .into_iter()
        .map(|e| e.name.unwrap())
        .collect();
    names.sort();
    assert_eq!(names, [NAME, "other"]);
}

/// The detached renewer of a host process: one tick of `awm-lock.mjs hold`.
async fn tick(f: &Fx, agent_id: &str) -> Result<RenewLeaseResult, AwmError> {
    let input = json!({"name": "run", "ttlSeconds": 180, "processBound": true});
    f.leases
        .renew(agent_id, serde_json::from_value(input).unwrap())
        .await
}

/// A subagent starts a detached run under a process-bound lease and hands back: cleanup removes it, then it turns
/// stale, while its renewer ticks every minute. Returns (holder, next); `next` waits in the queue.
async fn run_outlives_its_agent(f: &Fx) -> (Agent, Agent) {
    let holder = f.agent("main/sub-run").await;
    let next = f.agent("next").await;
    f.acq(&holder.id, json!({"name": "run", "ttlSeconds": 7200}))
        .await;
    let agents = f.services.get::<AgentsService>();
    let holder_of = async || {
        let s = f.leases.get(&holder.project_id, "run").await.unwrap();
        s.holder.map(|h| h.agent_id)
    };

    // 11 silent minutes: the idle cleanup (10 min, on by default) removes the agent.
    let min = 60_000;
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '{}' WHERE id = '{}'",
        iso_ms(f.start - 11 * min),
        holder.id
    ))
    .await;
    // The renewer is no heartbeat: the agent still counts as silent.
    tick(f, &holder.id).await.unwrap();
    let removed = agents.sweep_removed(Some(f.now())).await.unwrap();
    assert_eq!(removed.agent_ids, [holder.id.as_str()]);
    assert_eq!(holder_of().await, Some(holder.id.clone()), "after cleanup");

    // 16 silent minutes: the stale sweep marks the removed agent stale (15 min threshold).
    for _ in 0..5 {
        f.advance(min);
        tick(f, &holder.id).await.unwrap();
    }
    let swept = agents.sweep_stale(None, Some(f.now())).await.unwrap();
    assert_eq!(swept.agent_ids, [holder.id.as_str()]);
    assert_eq!(
        holder_of().await,
        Some(holder.id.clone()),
        "after the stale sweep"
    );
    let r = f.acq(&next.id, json!({"name": "run", "wait": true})).await;
    assert!(!r.acquired);
    assert_eq!(r.position, Some(1));
    // A stale, removed holder can still be renewed for.
    f.advance(min);
    tick(f, &holder.id).await.unwrap();
    (holder, next)
}

// AWM-673: the lease stays with the run, and the renewer's release (the process exited) hands it on.
#[tokio::test]
async fn a_lease_held_by_a_live_run_survives_agent_cleanup_and_staleness() {
    let f = fx().await;
    let (holder, next) = run_outlives_its_agent(&f).await;
    let r = f
        .leases
        .release(
            &holder.id,
            ReleaseLeaseInput {
                name: "run".into(),
                acquired_at: None,
            },
        )
        .await
        .unwrap();
    assert!(r.released);
    let a = f.services.get::<AgentsService>().must_get(&holder.id).await;
    let a = a.unwrap();
    assert!(
        a.stale_at.is_some() && a.removed_at.is_some(),
        "not resumed"
    );
    assert!(f.acq(&next.id, json!({"name": "run"})).await.acquired);
}

// AWM-673: a renewer that died too frees the lease after its TTL.
#[tokio::test]
async fn a_process_bound_lease_ends_when_its_renewer_dies() {
    let f = fx().await;
    let (holder, next) = run_outlives_its_agent(&f).await;
    f.advance(179_000);
    assert!(
        !f.acq(&next.id, json!({"name": "run", "wait": true}))
            .await
            .acquired
    );
    f.advance(1_000);
    assert!(f.acq(&next.id, json!({"name": "run"})).await.acquired);
    assert!(matches!(
        tick(&f, &holder.id).await,
        Err(AwmError::Conflict(_))
    ));
}

// AWM-673: a renewal by the agent itself takes the mark off, so staleness releases the lease again.
#[tokio::test]
async fn a_plain_renewal_clears_the_process_mark() {
    let f = fx().await;
    let a = f.agent("alice").await;
    f.acq(&a.id, json!({"name": "run"})).await;
    let min = 60_000;
    tick(&f, &a.id).await.unwrap();
    let plain = json!({"name": "run", "ttlSeconds": 7200});
    f.leases
        .renew(&a.id, serde_json::from_value(plain).unwrap())
        .await
        .unwrap();
    f.advance(16 * min);
    let agents = f.services.get::<AgentsService>();
    agents.sweep_stale(None, Some(f.now())).await.unwrap();
    let s = f.leases.get(&a.project_id, "run").await.unwrap();
    assert_eq!(s.holder, None);
}

// AWM-673: a renewer left over from an earlier acquisition changes nothing of a later one, not even a queue place.
#[tokio::test]
async fn a_stale_acquired_at_is_a_conflict_and_changes_nothing() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    let old = f.acq(&a.id, json!({"name": NAME})).await;
    let old = old.state.holder.unwrap().acquired_at;
    let renew = async |at: &str| {
        let input =
            json!({"name": NAME, "ttlSeconds": 180, "processBound": true, "acquiredAt": at});
        f.leases
            .renew(&a.id, serde_json::from_value(input).unwrap())
            .await
    };
    let release = async |at: &str| {
        let input = json!({"name": NAME, "acquiredAt": at});
        f.leases
            .release(&a.id, serde_json::from_value(input).unwrap())
            .await
    };
    let state = async || f.leases.get(&a.project_id, NAME).await.unwrap();
    assert!(renew(&old).await.is_ok());

    // Queued behind bob: the old renewer's release keeps the place.
    f.leases.release(&a.id, rel()).await.unwrap();
    f.acq(&b.id, json!({"name": NAME})).await;
    f.acq(&a.id, json!({"name": NAME, "wait": true})).await;
    assert!(matches!(release(&old).await, Err(AwmError::Conflict(_))));
    let s = state().await;
    assert_eq!(s.queue.len(), 1);
    let own = json!({"name": NAME, "acquiredAt": s.holder.unwrap().acquired_at});
    let own = serde_json::from_value(own).unwrap();
    assert!(f.leases.release(&b.id, own).await.unwrap().released);

    f.advance(1_000);
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 7200}))
        .await;
    f.advance(1_000);
    let before = state().await;
    f.clear();
    assert!(matches!(renew(&old).await, Err(AwmError::Conflict(_))));
    assert!(matches!(release(&old).await, Err(AwmError::Conflict(_))));
    assert_eq!(state().await, before);
    assert_eq!(f.lease_events().len(), 0);
    // Not marked process-bound either: staleness still releases it.
    f.advance(16 * 60_000);
    let agents = f.services.get::<AgentsService>();
    agents.sweep_stale(None, Some(f.now())).await.unwrap();
    assert_eq!(state().await.holder, None);
}

// --- leases: renew, release, forceRelease, list

// Ported from leases.test.ts "renew: holder only; an expired lease cannot be renewed"
#[tokio::test]
async fn renew_holder_only() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    let renew = |id: &str, ttl: Option<u32>| {
        let (l, id) = (f.leases.clone(), id.to_string());
        async move {
            l.renew(
                &id,
                RenewLeaseInput {
                    name: NAME.into(),
                    ttl_seconds: ttl,
                    process_bound: None,
                    acquired_at: None,
                },
            )
            .await
        }
    };
    assert_eq!(
        renew(&a.id, None).await,
        Err(AwmError::Conflict(format!(
            "Lease \"{NAME}\": not the holder"
        )))
    );
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 60})).await;
    assert!(matches!(
        renew(&b.id, None).await,
        Err(AwmError::Conflict(_))
    ));
    f.advance(50_000);
    f.clear();
    let h = renew(&a.id, None).await.unwrap().state.holder.unwrap();
    assert_eq!(h.expires_at, iso_ms(f.now() + 60_000));
    assert_eq!(h.ttl_seconds, 60);
    let h = renew(&a.id, Some(600)).await.unwrap().state.holder.unwrap();
    assert_eq!(h.expires_at, iso_ms(f.now() + 600_000));
    assert_eq!(f.lease_events().len(), 2);
    let types: Vec<String> = f
        .lease_activity(&a.project_id)
        .await
        .iter()
        .map(type_of)
        .collect();
    assert_eq!(types, ["lease.acquired"]);
    f.advance(601_000);
    assert_eq!(
        renew(&a.id, None).await,
        Err(AwmError::Conflict(format!(
            "Lease \"{NAME}\" expired; acquire it again"
        )))
    );
}

// Ported from leases.test.ts "release: a waiter leaves the queue silently; neither holder nor waiter is a no-op"
#[tokio::test]
async fn release_a_waiter_leaves_silently() {
    let f = fx().await;
    let (a, b, c) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("carol").await,
    );
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&b.id, json!({"name": NAME, "wait": true})).await;
    let before = f.lease_activity(&a.project_id).await.len();
    let r = f.release(&b.id).await;
    assert!(!r.released && r.left);
    assert!(r.state.queue.is_empty());
    assert_eq!(f.lease_activity(&a.project_id).await.len(), before);
    let r = f.release(&c.id).await;
    assert!(!r.released && !r.left);
    let r = f.release(&a.id).await;
    assert!(r.released && !r.left && r.state.holder.is_none());
    let rows = f.lease_activity(&a.project_id).await;
    let last = rows.last().unwrap();
    assert_eq!(type_of(last), "lease.released");
    assert_eq!(last.payload["reason"], json!("released"));
}

// Ported from leases.test.ts "forceRelease: reason forced; NotFound when nothing is held"
#[tokio::test]
async fn force_release_reason_forced() {
    let f = fx().await;
    let a = f.agent("alice").await;
    assert_eq!(
        f.leases
            .force_release(&a.project_id, NAME, &Actor::default())
            .await,
        Err(AwmError::not_found("Lease", NAME, None))
    );
    f.acq(&a.id, json!({"name": NAME})).await;
    f.advance(5_000);
    let s = f
        .leases
        .force_release(&a.project_id, NAME, &Actor::default())
        .await
        .unwrap();
    assert!(s.holder.is_none());
    let rows = f.lease_activity(&a.project_id).await;
    let last = rows.last().unwrap();
    assert_eq!(type_of(last), "lease.released");
    assert_eq!(last.agent_id, None);
    assert_eq!(
        serde_json::to_string(&last.payload).unwrap(),
        serde_json::to_string(&json!({"name": NAME, "reason": "forced", "heldSeconds": 5}))
            .unwrap()
    );
}

// Ported from leases.test.ts "list: names with a live holder or live waiters, sorted"
#[tokio::test]
async fn list_names_sorted() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": "zeta"})).await;
    f.acq(&a.id, json!({"name": "alpha", "ttlSeconds": 10}))
        .await;
    f.acq(&b.id, json!({"name": "zeta", "wait": true})).await;
    let names =
        |r: &ListLeasesResult| -> Vec<String> { r.leases.iter().map(|l| l.name.clone()).collect() };
    assert_eq!(
        names(&f.leases.list(&a.project_id).await.unwrap()),
        ["alpha", "zeta"]
    );
    f.advance(11_000);
    let r = f.leases.list(&a.project_id).await.unwrap();
    assert_eq!(names(&r), ["zeta"]);
    let w = &r.leases[0].queue;
    assert_eq!(w.len(), 1);
    assert_eq!(w[0].agent_id, b.id);
    assert_eq!(w[0].agent.as_ref().unwrap().name, "bob");
    assert_eq!(w[0].position, 1);
}

// --- leases: long-poll

// Ported from leases.test.ts "resolves as soon as the holder releases; unsubscribes afterwards"
#[tokio::test]
async fn long_poll_resolves_when_the_holder_releases() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    let listeners = f.ctx.bus.listener_count();
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 60}),
        AcquireOptions::default(),
    );
    sleep_ms(50).await;
    assert_eq!(f.ctx.bus.listener_count(), listeners + 1);
    f.release(&a.id).await;
    let r = tokio::time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(r.acquired);
    assert_eq!(r.position, None);
    assert_eq!(r.state.holder.unwrap().agent_id, b.id);
    assert_eq!(f.ctx.bus.listener_count(), listeners);
}

// Ported from leases.test.ts "a change of another lease name does not hand this one over"
#[tokio::test]
async fn long_poll_ignores_another_lease_name() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    f.acq(&a.id, json!({"name": "other"})).await;
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 1}),
        AcquireOptions::default(),
    );
    sleep_ms(50).await;
    f.leases
        .release(
            &a.id,
            ReleaseLeaseInput {
                name: "other".into(),
                acquired_at: None,
            },
        )
        .await
        .unwrap();
    let r = pending.await.unwrap().unwrap();
    assert!(!r.acquired);
    assert_eq!(r.position, Some(1));
}

// Ported from leases.test.ts "times out with the not-acquired result and its queue position"
#[tokio::test]
async fn long_poll_times_out() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    let listeners = f.ctx.bus.listener_count();
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 1}),
        AcquireOptions::default(),
    );
    sleep_ms(700).await;
    assert!(!pending.is_finished());
    let r = pending.await.unwrap().unwrap();
    assert!(!r.acquired);
    assert_eq!(r.position, Some(1));
    assert_eq!(f.ctx.bus.listener_count(), listeners);
}

// Ported from leases.test.ts "takes the lease when the holder TTL passes during the wait (expiry timer)"
#[tokio::test]
async fn long_poll_takes_the_lease_when_the_holder_ttl_passes() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME, "ttlSeconds": 10})).await;
    // 50 ms before the holder's expiry: the expiry timer fires ~55 ms after the wait starts.
    f.advance(9_950);
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 60, "ttlSeconds": 30}),
        AcquireOptions::default(),
    );
    // Queued before the clock passes the expiry (the timer re-arms every ~55 ms until then).
    while f.waiter_count().await == 0 {
        sleep_ms(5).await;
    }
    f.advance(50);
    let r = tokio::time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(r.acquired);
    let h = r.state.holder.unwrap();
    assert_eq!((h.agent_id, h.ttl_seconds), (b.id.clone(), 30));
    let seq: Vec<(String, Value)> = f
        .lease_activity(&a.project_id)
        .await
        .iter()
        .map(|x| {
            (
                type_of(x),
                x.payload.get("reason").cloned().unwrap_or(Value::Null),
            )
        })
        .collect();
    assert_eq!(
        seq,
        [
            ("lease.acquired".to_string(), Value::Null),
            ("lease.queued".to_string(), Value::Null),
            ("lease.released".to_string(), json!("expired")),
            ("lease.acquired".to_string(), Value::Null),
        ]
    );
}

// Ported from leases.test.ts "the poll catches a release written by another process (no bus event)"
#[tokio::test]
async fn long_poll_catches_a_release_by_another_process() {
    let f = fx_poll(50).await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 60}),
        AcquireOptions::default(),
    );
    sleep_ms(20).await;
    f.sql(&format!("DELETE FROM project_leases WHERE name = '{NAME}'"))
        .await;
    let r = tokio::time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(r.acquired);
}

// Ported from leases.test.ts "an abort signal ends the wait early with the not-acquired result"
#[tokio::test]
async fn an_abort_signal_ends_the_wait_early() {
    let f = fx().await;
    let a = f.agent("alice").await;
    let b = f.agent("bob").await;
    f.acq(&a.id, json!({"name": NAME})).await;
    let (abort, aborted) = tokio::sync::oneshot::channel::<()>();
    let pending = f.spawn_acq(
        &b.id,
        json!({"name": NAME, "wait": true, "timeoutSec": 120}),
        AcquireOptions {
            signal: Some(Box::pin(async move {
                let _ = aborted.await;
            })),
        },
    );
    sleep_ms(20).await;
    abort.send(()).unwrap();
    let r = tokio::time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!r.acquired);
    assert_eq!(r.position, Some(1));
}

// Ported from leases.test.ts "two long-polling waiters are served in queue order"
#[tokio::test]
async fn two_long_polling_waiters_are_served_in_queue_order() {
    let f = fx().await;
    let (a, b, c) = (
        f.agent("alice").await,
        f.agent("bob").await,
        f.agent("carol").await,
    );
    let wait = json!({"name": NAME, "wait": true, "timeoutSec": 60});
    f.acq(&a.id, json!({"name": NAME})).await;
    let pb = f.spawn_acq(&b.id, wait.clone(), AcquireOptions::default());
    sleep_ms(20).await;
    f.advance(1);
    let pc = f.spawn_acq(&c.id, wait.clone(), AcquireOptions::default());
    sleep_ms(20).await;
    f.release(&a.id).await;
    let secs = Duration::from_secs(5);
    assert!(
        tokio::time::timeout(secs, pb)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .acquired
    );
    assert!(!pc.is_finished());
    f.release(&b.id).await;
    assert!(
        tokio::time::timeout(secs, pc)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .acquired
    );
}

// --- leases: atomicity across processes

fn temp_db_path() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("awm-leases-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("awm.db")
}

/// Two service containers ("processes") on one DB file, each with its own pool and bus.
async fn two_processes(poll_ms: u64) -> (Fx, Fx, std::path::PathBuf) {
    let file = temp_db_path();
    let one = Db::<ServerEvent>::open(&file).await.unwrap();
    awm_db::migrations::run_migrations(one.sqlite_pool())
        .await
        .unwrap();
    let two = Db::<ServerEvent>::open(&file).await.unwrap();
    (fx_on(one, poll_ms).await, fx_on(two, poll_ms).await, file)
}

// Ported from leases.test.ts "two server processes on one DB file hand the lease out strictly one after the other"
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_processes_hand_the_lease_out_one_after_the_other() {
    let (s1, s2, file) = two_processes(POLL_MS).await;
    let a = s1.agent("alice").await;
    let b = s2.agent("bob").await;
    assert_eq!(a.project_id, b.project_id);
    let (ra, rb) = tokio::join!(
        s1.leases.acquire(
            &a.id,
            input(json!({"name": NAME})),
            AcquireOptions::default()
        ),
        s2.leases.acquire(
            &b.id,
            input(json!({"name": NAME})),
            AcquireOptions::default()
        ),
    );
    let (ra, rb) = (ra.unwrap(), rb.unwrap());
    assert!(ra.acquired != rb.acquired, "exactly one holder");
    let (winner, loser, wf, lf) = if ra.acquired {
        (&a, &b, &s1, &s2)
    } else {
        (&b, &a, &s2, &s1)
    };
    let s = lf.leases.get(&loser.project_id, NAME).await.unwrap();
    assert_eq!(s.holder.unwrap().agent_id, winner.id);
    // The primary key is the last guard against a second holder.
    let dup = awm_db::query(
        "INSERT INTO project_leases (project_id, name, holder_agent_id, ttl_seconds, acquired_at, renewed_at, expires_at) \
         VALUES (?, ?, ?, 60, 'x', 'x', 'x')",
    )
    .bind(&loser.project_id)
    .bind(NAME)
    .bind(&loser.id)
    .execute(lf.ctx.db.pool())
    .await
    .unwrap_err()
    .to_string();
    assert!(dup.contains("UNIQUE") || dup.contains("PRIMARY"), "{dup}");
    wf.leases.release(&winner.id, rel()).await.unwrap();
    assert!(
        lf.leases
            .acquire(
                &loser.id,
                input(json!({"name": NAME})),
                AcquireOptions::default()
            )
            .await
            .unwrap()
            .acquired
    );
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
}

// Two long-polling waiters in two processes race for the queue: they get distinct positions, and on release only
// the queue head takes the lease (the other process learns of the release by its poll, not the bus).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_processes_race_for_the_queue() {
    let (s1, s2, file) = two_processes(50).await;
    let a = s1.agent("alice").await;
    let b = s1.agent("bob").await;
    let c = s2.agent("carol").await;
    s1.acq(&a.id, json!({"name": NAME})).await;
    let wait = json!({"name": NAME, "wait": true, "timeoutSec": 5});
    let pb = s1.spawn_acq(&b.id, wait.clone(), AcquireOptions::default());
    let pc = s2.spawn_acq(&c.id, wait.clone(), AcquireOptions::default());
    // Wait for both to be queued (a fixed sleep misses on a loaded host).
    let q = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let q = s1.leases.get(&a.project_id, NAME).await.unwrap();
            if q.queue.len() == 2 {
                return q;
            }
            sleep_ms(10).await;
        }
    })
    .await
    .expect("both queued");
    let mut queued = queue_ids(&q);
    let head = queued[0].clone();
    queued.sort();
    let mut both = vec![b.id.clone(), c.id.clone()];
    both.sort();
    assert_eq!(queued, both, "both queued once");
    assert_eq!(
        q.queue.iter().map(|w| w.position).collect::<Vec<_>>(),
        [1, 2]
    );
    s1.release(&a.id).await;
    let (rb, rc) = (pb.await.unwrap().unwrap(), pc.await.unwrap().unwrap());
    let (won, lost) = if rb.acquired { (&rb, &rc) } else { (&rc, &rb) };
    assert!(won.acquired && !lost.acquired, "exactly one holder");
    assert_eq!(won.state.holder.as_ref().unwrap().agent_id, head);
    assert_eq!(lost.position, Some(1));
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
}
