//! Ported cases of `counters.test.ts` (one test per `it`).

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::leases::{AcquireOptions, LeasesService};
use crate::services::tasks::{CreateOpts, GetTaskOptions, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Activity, Agent};
use awm_shared::model_d::ReservationStatus;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    c: Arc<CountersService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx_on(db: Db<ServerEvent>) -> Fx {
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        c: services.get::<CountersService>(),
        services,
        ctx,
        events,
    }
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    fx_on(db).await
}

fn input(v: Value) -> ReserveNumberInput {
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn agent(&self, name: &str, project: &str) -> Agent {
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

    async fn task(&self, project_id: &str) -> String {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(json!({"projectId": project_id, "title": "T"})).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
            .task
            .id
    }

    async fn key(&self, task_id: &str) -> String {
        self.services
            .get::<TasksService>()
            .must_get(task_id, GetTaskOptions::default())
            .await
            .unwrap()
            .task
            .key
            .unwrap()
    }

    async fn try_reserve(&self, a: &Agent, v: Value) -> Result<ReserveNumberResult, AwmError> {
        self.c.reserve(&Actor::agent(a.id.clone()), input(v)).await
    }

    async fn reserve(&self, a: &Agent, v: Value) -> ReserveNumberResult {
        self.try_reserve(a, v).await.unwrap()
    }

    async fn get(&self, id: &str) -> NumberReservation {
        self.c.get(id).await.unwrap().unwrap()
    }

    /// The project's activity rows whose type starts with `prefix`, oldest first.
    async fn activity_of(&self, project_id: &str, prefix: &str) -> Vec<Activity> {
        let mut rows: Vec<Activity> = self
            .services
            .get::<ActivityService>()
            .list_for_project(project_id, 200, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .starts_with(prefix)
            })
            .collect();
        rows.reverse();
        rows
    }

    fn reservation_events(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::ReservationChanged)
            .cloned()
            .collect()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

fn values(r: &[NumberReservation]) -> Vec<&str> {
    r.iter().map(|x| x.value.as_str()).collect()
}

fn is_invalid<T: std::fmt::Debug>(r: Result<T, AwmError>) -> bool {
    matches!(r, Err(AwmError::InvalidInput(_)))
}

// Ported from counters.test.ts "starts a new counter from zero when the floor is omitted or "0""
#[tokio::test]
async fn starts_a_new_counter_from_zero() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": f.task(&a.project_id).await}),
        )
        .await;
    assert_eq!(r.reservation.value, "0001");
    assert_eq!(r.values, ["0001"]);
    assert_eq!(r.counter.kind, CounterKind::Int);
    assert_eq!(r.counter.width, 4);
    assert_eq!(r.counter.floor.as_deref(), Some("0000"));
    assert_eq!(r.counter.current.as_deref(), Some("0001"));
    let p = f
        .reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": f.task(&a.project_id).await, "floor": "0", "bump": "minor"}),
        )
        .await;
    assert_eq!(p.reservation.value, "0.1.0");
    let c = f
        .reserve(
            &a,
            json!({"counter": "custom", "taskId": f.task(&a.project_id).await, "floor": "0"}),
        )
        .await;
    assert_eq!(c.values, ["1"]);
    let t = f.task(&a.project_id).await;
    assert!(is_invalid(
        f.try_reserve(&a, json!({"counter": "fresh", "taskId": t, "floor": "-1"}))
            .await
    ));
}

// Ported from counters.test.ts "count reserves consecutive values in one call; reused while valid, re-reserved when
// main passes one or the count changes"
#[tokio::test]
async fn count_reserves_consecutive_values() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072", "count": 3}),
        )
        .await;
    assert!(!r.reused && r.superseded.is_none());
    assert_eq!(r.values, ["0073", "0074", "0075"]);
    assert_eq!(r.reservation.value, "0073");
    assert_eq!(values(&r.counter.reservations), ["0073", "0074", "0075"]);
    let created = f.activity_of(&a.project_id, "reservation.created").await;
    assert_eq!(created.len(), 3);
    let again = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "count": 3}),
        )
        .await;
    assert!(again.reused);
    assert_eq!(again.values, ["0073", "0074", "0075"]);
    assert_eq!(again.reservation.value, "0073");
    let other = f
        .reserve(&a, json!({"counter": "migration", "taskId": t2}))
        .await;
    assert_eq!(other.values, ["0076"]);
    // main took 0073: the whole range is re-reserved after the highest value in flight
    let renum = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0073", "count": 3}),
        )
        .await;
    assert!(!renum.reused);
    assert_eq!(renum.values, ["0077", "0078", "0079"]);
    assert_eq!(renum.superseded.unwrap().value, "0073");
    // a smaller count re-reserves too
    let fewer = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "count": 1}),
        )
        .await;
    assert_eq!(fewer.values, ["0077"]); // the freed range is reused from the bottom
    let list = f.c.list(&a.project_id, None, false).await.unwrap();
    assert_eq!(values(&list.counters[0].reservations), ["0076", "0077"]);
}

// Ported from counters.test.ts "seeds an int counter from the floor and keeps the zero padding"
#[tokio::test]
async fn seeds_an_int_counter_from_the_floor() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t = f.task(&a.project_id).await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t, "floor": "0072"}),
        )
        .await;
    assert_eq!(r.reservation.value, "0073");
    assert!(!r.reused);
    assert!(r.superseded.is_none());
    assert_eq!(r.counter.kind, CounterKind::Int);
    assert_eq!(r.counter.width, 4);
    assert_eq!(r.counter.floor.as_deref(), Some("0072"));
    assert_eq!(r.counter.current.as_deref(), Some("0073"));
    assert_eq!(r.counter.next.as_deref(), Some("0074"));
    assert_eq!(r.reservation.agent.as_ref().unwrap().id, a.id);
    assert_eq!(
        r.reservation.task_key.as_deref(),
        Some(f.key(&t).await.as_str())
    );
}

// Ported from counters.test.ts "seeds a semver counter: patch by default, minor on request"
#[tokio::test]
async fn seeds_a_semver_counter() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    let p = f
        .reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": t1, "floor": "0.65.0"}),
        )
        .await;
    assert_eq!(p.reservation.value, "0.65.1");
    let m = f
        .reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": t2, "bump": "minor"}),
        )
        .await;
    // base = highest active (0.65.1), minor bump of it
    assert_eq!(m.reservation.value, "0.66.0");
    let b = f.agent("bob", "demo").await;
    let t3 = f.task(&b.project_id).await;
    let q = f
        .reserve(
            &b,
            json!({"counter": "other-ver", "taskId": t3, "floor": "0.65.0", "bump": "minor"}),
        )
        .await;
    assert_eq!(q.reservation.value, "0.66.0");
    assert_eq!(q.counter.kind, CounterKind::Semver);
}

// Ported from counters.test.ts "rejects a floor that does not fit the counter kind"
#[tokio::test]
async fn rejects_a_floor_that_does_not_fit() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t = f.task(&a.project_id).await;
    let bad = f
        .try_reserve(
            &a,
            json!({"counter": "migration", "taskId": t, "floor": "1.2.3"}),
        )
        .await;
    match bad {
        Err(AwmError::InvalidInput(m)) => assert_eq!(
            m,
            "Floor \"1.2.3\" is not a valid integer for counter \"migration\" (omit it or pass \"0\" for a new counter)"
        ),
        other => panic!("{other:?}"),
    }
    let bad = f
        .try_reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": t, "floor": "12"}),
        )
        .await;
    assert!(matches!(&bad, Err(AwmError::InvalidInput(m)) if m.contains("x.y.z version")));
    f.reserve(
        &a,
        json!({"counter": "migration", "taskId": t, "floor": "0072"}),
    )
    .await;
    let t2 = f.task(&a.project_id).await;
    assert!(is_invalid(
        f.try_reserve(
            &a,
            json!({"counter": "migration", "taskId": t2, "floor": "x"})
        )
        .await
    ));
}

// Ported from counters.test.ts "gives two tasks distinct consecutive values; the same task again gets its value back"
#[tokio::test]
async fn two_tasks_get_distinct_values() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    let first = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
        )
        .await;
    let second = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t2, "floor": "0072"}),
        )
        .await;
    assert_eq!(
        [
            first.reservation.value.as_str(),
            second.reservation.value.as_str()
        ],
        ["0073", "0074"]
    );
    let again = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
        )
        .await;
    assert!(again.reused);
    assert_eq!(again.reservation.id, first.reservation.id);
    assert_eq!(again.reservation.value, "0073");
    assert_eq!(
        f.activity_of(&a.project_id, "reservation.created")
            .await
            .len(),
        2
    );
}

// Ported from counters.test.ts "accepts a task key and rejects unknown tasks and agents of another project"
#[tokio::test]
async fn accepts_a_task_key_and_rejects_unknowns() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let b = f.agent("bob", "elsewhere").await;
    let t = f.task(&a.project_id).await;
    let key = f.key(&t).await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "protocol", "taskId": key, "floor": "38"}),
        )
        .await;
    assert_eq!(r.reservation.value, "39");
    // the key lookup is case-insensitive
    let r = f
        .reserve(
            &a,
            json!({"counter": "protocol", "taskId": key.to_lowercase(), "floor": "38"}),
        )
        .await;
    assert!(r.reused);
    let nope = f
        .try_reserve(
            &a,
            json!({"counter": "protocol", "taskId": "nope", "floor": "38"}),
        )
        .await;
    assert!(
        matches!(&nope, Err(AwmError::NotFound(m)) if m.contains("nope")),
        "{nope:?}"
    );
    let other = f
        .try_reserve(
            &b,
            json!({"counter": "protocol", "taskId": t, "floor": "38"}),
        )
        .await;
    assert!(
        matches!(&other, Err(AwmError::Conflict(m)) if m == "The task belongs to another project"),
        "{other:?}"
    );
    // a human (no agent) may reserve for any task
    let t2 = f.task(&a.project_id).await;
    let h =
        f.c.reserve(
            &Actor::default(),
            input(json!({"counter": "protocol", "taskId": t2, "floor": "38"})),
        )
        .await
        .unwrap();
    assert_eq!(h.reservation.value, "40");
}

// Ported from counters.test.ts "supersedes the task value when the floor overtakes it"
#[tokio::test]
async fn supersedes_when_the_floor_overtakes() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t = f.task(&a.project_id).await;
    let first = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t, "floor": "0072"}),
        )
        .await;
    assert_eq!(first.reservation.value, "0073");
    let next = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t, "floor": "0073"}),
        )
        .await;
    assert!(!next.reused);
    assert_eq!(next.reservation.value, "0074");
    let sup = next.superseded.unwrap();
    assert_eq!(sup.id, first.reservation.id);
    assert_eq!(sup.status, ReservationStatus::Released);
    assert_eq!(
        sup.release_reason,
        Some(ReservationReleaseReason::Superseded)
    );
    let released = f.activity_of(&a.project_id, "reservation.released").await;
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].payload["value"], "0073");
    assert_eq!(released[0].payload["reason"], "superseded");
}

// Ported from counters.test.ts "retires other tasks' active values at or below the new floor as merged"
#[tokio::test]
async fn retires_other_tasks_values_as_merged() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    let t3 = f.task(&a.project_id).await;
    let r1 = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
        )
        .await;
    let r2 = f
        .reserve(&a, json!({"counter": "migration", "taskId": t2}))
        .await;
    assert_eq!(
        [r1.reservation.value.as_str(), r2.reservation.value.as_str()],
        ["0073", "0074"]
    );
    // t1's 0073 is on main now: t3 sees floor 0073
    f.clear();
    let r3 = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t3, "floor": "0073"}),
        )
        .await;
    assert_eq!(r3.reservation.value, "0075");
    assert_eq!(values(&r3.counter.reservations), ["0074", "0075"]);
    let g1 = f.get(&r1.reservation.id).await;
    assert_eq!(
        (g1.status, g1.release_reason),
        (
            ReservationStatus::Released,
            Some(ReservationReleaseReason::Merged)
        )
    );
    assert_eq!(
        f.get(&r2.reservation.id).await.status,
        ReservationStatus::Active
    );
    let released = f.activity_of(&a.project_id, "reservation.released").await;
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].task_id.as_deref(), Some(t1.as_str()));
    assert_eq!(released[0].payload["value"], "0073");
    assert_eq!(released[0].payload["reason"], "merged");
    assert!(!f.reservation_events().is_empty());
    // a reused own reservation still retires the merged ones of others
    let again = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t3, "floor": "0074"}),
        )
        .await;
    assert!(again.reused);
    let g2 = f.get(&r2.reservation.id).await;
    assert_eq!(
        (g2.status, g2.release_reason),
        (
            ReservationStatus::Released,
            Some(ReservationReleaseReason::Merged)
        )
    );
    assert_eq!(values(&again.counter.reservations), ["0075"]);
}

/// `release_for_task` as the tasks service calls it (its update / delete still use their own STAND-INs).
async fn release_task(
    f: &Fx,
    task_id: &str,
    project_id: &str,
    reason: ReservationReleaseReason,
) -> usize {
    let (c, t, p) = (f.c.clone(), task_id.to_string(), project_id.to_string());
    f.ctx
        .mutate(|tx| {
            Box::pin(async move {
                c.release_for_task(tx, &t, &p, reason, &Actor::default())
                    .await
            })
        })
        .await
        .unwrap()
}

// Ported from counters.test.ts "releases the reservations of a task when it is done (raising the floor) or deleted"
// (calls `release_for_task` directly: `tasks.update` / `tasks.delete` still run their counters STAND-INs).
#[tokio::test]
async fn releases_a_tasks_reservations_when_done_or_deleted() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let done = f.task(&a.project_id).await;
    let trashed = f.task(&a.project_id).await;
    let other = f.task(&a.project_id).await;
    let d = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": done, "floor": "0072"}),
        )
        .await;
    let p = f
        .reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": done, "floor": "0.68.0"}),
        )
        .await;
    let del = f
        .reserve(
            &a,
            json!({"counter": "protocol", "taskId": trashed, "floor": "40"}),
        )
        .await;
    f.clear();
    let n = release_task(&f, &done, &a.project_id, ReservationReleaseReason::TaskDone).await;
    assert_eq!(n, 2);
    for id in [&d.reservation.id, &p.reservation.id] {
        let g = f.get(id).await;
        assert_eq!(
            (g.status, g.release_reason),
            (
                ReservationStatus::Released,
                Some(ReservationReleaseReason::TaskDone)
            )
        );
    }
    assert_eq!(f.reservation_events().len(), 1);
    let mig =
        f.c.list(&a.project_id, Some("migration"), false)
            .await
            .unwrap()
            .counters
            .remove(0);
    // a done task's number is not proof it merged: the floor stays, the value is free again
    assert_eq!(mig.floor.as_deref(), Some("0072"));
    assert_eq!(mig.current.as_deref(), Some("0072"));
    assert_eq!(mig.next.as_deref(), Some("0073"));
    assert!(mig.reservations.is_empty());
    let r = f
        .reserve(&a, json!({"counter": "migration", "taskId": other}))
        .await;
    assert_eq!(r.reservation.value, "0073");

    release_task(
        &f,
        &trashed,
        &a.project_id,
        ReservationReleaseReason::TaskDeleted,
    )
    .await;
    let g = f.get(&del.reservation.id).await;
    assert_eq!(
        g.release_reason,
        Some(ReservationReleaseReason::TaskDeleted)
    );
    // a trashed task's value is only freed, not counted as used
    let proto =
        f.c.list(&a.project_id, Some("protocol"), false)
            .await
            .unwrap()
            .counters
            .remove(0);
    assert_eq!(proto.floor.as_deref(), Some("40"));
    assert_eq!(proto.next.as_deref(), Some("41"));
    assert!(proto.reservations.is_empty());
    let reasons: Vec<String> = f
        .activity_of(&a.project_id, "reservation.released")
        .await
        .iter()
        .map(|x| x.payload["reason"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(reasons, ["task_done", "task_done", "task_deleted"]);
    // nothing active: no event
    f.clear();
    assert_eq!(
        release_task(&f, &done, &a.project_id, ReservationReleaseReason::TaskDone).await,
        0
    );
    assert!(f.reservation_events().is_empty());
}

// Ported from counters.test.ts "a lower floor never lowers the counter"
#[tokio::test]
async fn a_lower_floor_never_lowers_the_counter() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    f.reserve(
        &a,
        json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
    )
    .await;
    let t2 = f.task(&a.project_id).await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t2, "floor": "0010"}),
        )
        .await;
    assert_eq!(r.reservation.value, "0074");
    assert_eq!(r.counter.floor.as_deref(), Some("0072"));
}

// Ported from counters.test.ts "release frees the highest value for the next reserve; release is idempotent; unknown
// id is 404"
#[tokio::test]
async fn release_is_idempotent_and_frees_the_value() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let actor = Actor::agent(a.id.clone());
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    let first = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
        )
        .await;
    let rel = f.c.release(&actor, &first.reservation.id).await.unwrap();
    assert_eq!(rel.reservation.status, ReservationStatus::Released);
    assert_eq!(
        rel.reservation.release_reason,
        Some(ReservationReleaseReason::Released)
    );
    assert!(rel.reservation.released_at.is_some());
    let again = f.c.release(&actor, &first.reservation.id).await.unwrap();
    assert_eq!(again.reservation.released_at, rel.reservation.released_at);
    assert_eq!(
        f.activity_of(&a.project_id, "reservation.released")
            .await
            .len(),
        1
    );
    let second = f
        .reserve(&a, json!({"counter": "migration", "taskId": t2}))
        .await;
    assert_eq!(second.reservation.value, "0073");
    let missing = f.c.release(&actor, "missing").await;
    assert!(
        matches!(&missing, Err(AwmError::NotFound(m)) if m.contains("Reservation")),
        "{missing:?}"
    );
}

// Ported from counters.test.ts "records activity and emits reservation.changed after commit"
#[tokio::test]
async fn records_activity_and_emits_reservation_changed() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t = f.task(&a.project_id).await;
    f.clear();
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t, "floor": "0072", "note": "schema"}),
        )
        .await;
    let ev = f.reservation_events();
    assert_eq!(
        ev,
        [ServerEvent::new(
            ServerEventType::ReservationChanged,
            a.project_id.clone()
        )]
    );
    let created = f.activity_of(&a.project_id, "reservation.created").await;
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].task_id.as_deref(), Some(t.as_str()));
    assert_eq!(created[0].agent_id.as_deref(), Some(a.id.as_str()));
    // stored payload text: JSON key order as Node's object literal
    let text: String = awm_db::query_scalar("SELECT payload FROM activity WHERE id = ?")
        .bind(&created[0].id)
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(
        text,
        format!(
            r#"{{"counter":"migration","value":"0073","reservationId":"{}","note":"schema"}}"#,
            r.reservation.id
        )
    );
    f.c.release(&Actor::agent(a.id.clone()), &r.reservation.id)
        .await
        .unwrap();
    assert_eq!(f.reservation_events().len(), 2);
    // a failed reserve emits nothing
    assert!(is_invalid(
        f.try_reserve(&a, json!({"counter": "newone", "taskId": t, "floor": "x"}))
            .await
    ));
    assert_eq!(f.reservation_events().len(), 2);
}

// Ported from counters.test.ts "list: counters sorted by name, active only unless includeReleased"
#[tokio::test]
async fn list_sorted_by_name_active_unless_include_released() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    f.reserve(
        &a,
        json!({"counter": "protocol", "taskId": t1, "floor": "38"}),
    )
    .await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
        )
        .await;
    f.reserve(&a, json!({"counter": "migration", "taskId": t2}))
        .await;
    f.c.release(&Actor::agent(a.id.clone()), &r.reservation.id)
        .await
        .unwrap();

    let active = f.c.list(&a.project_id, None, false).await.unwrap();
    let names: Vec<&str> = active.counters.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["migration", "protocol"]);
    assert_eq!(values(&active.counters[0].reservations), ["0074"]);
    assert_eq!(active.counters[0].current.as_deref(), Some("0074"));
    assert_eq!(active.counters[0].next.as_deref(), Some("0075"));

    let all = f.c.list(&a.project_id, None, true).await.unwrap();
    let pairs: Vec<(&str, ReservationStatus)> = all.counters[0]
        .reservations
        .iter()
        .map(|x| (x.value.as_str(), x.status))
        .collect();
    assert_eq!(
        pairs,
        [
            ("0074", ReservationStatus::Active),
            ("0073", ReservationStatus::Released)
        ]
    );

    let only =
        f.c.list(&a.project_id, Some("protocol"), false)
            .await
            .unwrap();
    assert_eq!(only.counters.len(), 1);
    assert_eq!(only.counters[0].name, "protocol");
    assert!(
        f.c.list("other-project", None, false)
            .await
            .unwrap()
            .counters
            .is_empty()
    );
}

// Ported from counters.test.ts "counters: atomicity" "two server instances on one DB file never hand out the same
// value"
#[tokio::test]
async fn two_instances_on_one_file_never_share_a_value() {
    let path = std::env::temp_dir().join(format!("awm-counters-{}.db", crate::util::new_id()));
    let file = path.to_str().unwrap().to_string();
    let one = Db::<ServerEvent>::open(&file).await.unwrap();
    awm_db::migrations::run_migrations(one.sqlite_pool())
        .await
        .unwrap();
    let two = Db::<ServerEvent>::open(&file).await.unwrap();
    let (f1, f2) = (fx_on(one).await, fx_on(two).await);
    let a = f1.agent("alice", "demo").await;
    let b = f2.agent("bob", "demo").await;
    let mut seen = Vec::new();
    for _ in 0..10 {
        let t1 = f1.task(&a.project_id).await;
        let t2 = f2.task(&a.project_id).await;
        // each instance reads the base inside its own IMMEDIATE transaction, so the stale floor of both is the same
        seen.push(
            f1.reserve(
                &a,
                json!({"counter": "migration", "taskId": t1, "floor": "0072"}),
            )
            .await
            .reservation
            .value,
        );
        seen.push(
            f2.reserve(
                &b,
                json!({"counter": "migration", "taskId": t2, "floor": "0072"}),
            )
            .await
            .reservation
            .value,
        );
    }
    let distinct: std::collections::HashSet<_> = seen.iter().collect();
    assert_eq!(distinct.len(), 20);
    assert_eq!(seen[19], "0092");
    // the partial unique index is the last guard against a duplicate active value
    let dup = awm_db::query(
        "INSERT INTO number_reservations (id, project_id, counter, value, status, created_at) \
         VALUES ('dup', ?, 'migration', '0073', 'active', 'x')",
    )
    .bind(&a.project_id)
    .execute(f2.ctx.db.pool())
    .await;
    assert!(dup.unwrap_err().to_string().contains("UNIQUE"));
    drop((f1, f2));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{file}{ext}"));
    }
}

#[tokio::test]
async fn set_floor_sets_exactly_and_may_lower() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t = f.task(&a.project_id).await;
    f.reserve(
        &a,
        json!({"counter": "migration", "taskId": t, "floor": "0090"}),
    )
    .await;
    let c =
        f.c.set_floor(&a.project_id, "migration", "72")
            .await
            .unwrap();
    assert_eq!(c.floor.as_deref(), Some("0072"));
    assert!(
        f.c.set_floor(&a.project_id, "migration", "x")
            .await
            .is_err()
    );
    assert!(f.c.set_floor(&a.project_id, "nope", "1").await.is_err());
}

impl Fx {
    async fn lease(&self, a: &Agent, name: &str) {
        let r = self
            .services
            .get::<LeasesService>()
            .acquire(
                &a.id,
                serde_json::from_value(json!({"name": name})).unwrap(),
                AcquireOptions::default(),
            )
            .await
            .unwrap();
        assert!(r.acquired);
    }

    async fn unlease(&self, a: &Agent) {
        self.services
            .get::<LeasesService>()
            .release(
                &a.id,
                serde_json::from_value(json!({"name": "merge-deploy"})).unwrap(),
            )
            .await
            .unwrap();
    }
}

/// Tasks A-D of agent "alice" hold 0079..0082 above floor 0078; "dan" is a second agent.
struct Queue {
    f: Fx,
    a: Agent,
    d: Agent,
    tasks: Vec<String>,
    first: Vec<NumberReservation>,
}

async fn queue() -> Queue {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let d = f.agent("dan", "demo").await;
    let (mut tasks, mut first) = (Vec::new(), Vec::new());
    for _ in 0..4 {
        let t = f.task(&a.project_id).await;
        let r = f
            .reserve(
                &a,
                json!({"counter": "migration", "taskId": t, "floor": "0078"}),
            )
            .await;
        tasks.push(t);
        first.push(r.reservation);
    }
    assert_eq!(values(&first), ["0079", "0080", "0081", "0082"]);
    Queue {
        f,
        a,
        d,
        tasks,
        first,
    }
}

impl Queue {
    fn input(&self, task: usize, floor: &str) -> Value {
        json!({"counter": "migration", "taskId": self.tasks[task], "floor": floor})
    }

    async fn released_as(&self, i: usize) -> Option<ReservationReleaseReason> {
        self.f.get(&self.first[i].id).await.release_reason
    }
}

const SUPERSEDED: Option<ReservationReleaseReason> = Some(ReservationReleaseReason::Superseded);

// ADR-9
#[tokio::test]
async fn lease_holder_gets_the_next_value_after_main() {
    let q = queue().await;
    q.f.lease(&q.d, "merge-deploy").await;
    let r = q.f.reserve(&q.d, q.input(3, "0078")).await;
    assert!(!r.reused);
    assert_eq!(r.values, ["0079"]);
    assert_eq!(r.superseded.unwrap().id, q.first[3].id);
    assert_eq!(q.released_as(0).await, SUPERSEDED);
    assert_eq!(q.released_as(1).await, None);
    assert_eq!(q.released_as(2).await, None);
    assert_eq!(values(&r.counter.reservations), ["0079", "0080", "0081"]);

    // the same call again changes nothing
    let before = q.f.activity_of(&q.a.project_id, "reservation.").await.len();
    let again = q.f.reserve(&q.d, q.input(3, "0078")).await;
    assert!(again.reused);
    assert_eq!(again.reservation.id, r.reservation.id);
    assert_eq!(
        q.f.activity_of(&q.a.project_id, "reservation.").await.len(),
        before
    );

    // the next holder, after D's merge
    q.f.unlease(&q.d).await;
    q.f.lease(&q.a, "merge-deploy").await;
    let next = q.f.reserve(&q.a, q.input(0, "0079")).await;
    assert_eq!(next.values, ["0080"]);
    assert!(next.superseded.is_none());
    assert_eq!(q.released_as(1).await, SUPERSEDED);
}

#[tokio::test]
async fn lease_holder_lowers_a_drifted_floor() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let actor = Actor::agent(a.id.clone());
    let t = f.task(&a.project_id).await;
    f.lease(&a, "merge-deploy").await;
    for (counter, stored, passed, want) in [
        ("migration", "0087", "0083", "0084"),
        ("protocol", "52", "50", "51"),
    ] {
        let r = f
            .reserve(
                &a,
                json!({"counter": counter, "taskId": t, "floor": stored}),
            )
            .await;
        f.c.release(&actor, &r.reservation.id).await.unwrap();
        let r = f
            .reserve(
                &a,
                json!({"counter": counter, "taskId": t, "floor": passed}),
            )
            .await;
        assert_eq!(r.values, [want]);
        assert_eq!(r.counter.floor.as_deref(), Some(passed));
    }
}

#[tokio::test]
async fn no_lease_mode_keeps_the_provisional_value() {
    let q = queue().await;
    let keeps = |r: ReserveNumberResult| {
        assert!(r.reused);
        assert_eq!(r.values, ["0082"]);
    };
    // another agent holds the lease
    q.f.lease(&q.a, "merge-deploy").await;
    keeps(q.f.reserve(&q.d, q.input(3, "0078")).await);
    q.f.unlease(&q.a).await;
    // another lease name
    q.f.lease(&q.d, "other").await;
    keeps(q.f.reserve(&q.d, q.input(3, "0078")).await);
    // the holder omits the floor
    q.f.lease(&q.d, "merge-deploy").await;
    keeps(
        q.f.reserve(&q.d, json!({"counter": "migration", "taskId": q.tasks[3]}))
            .await,
    );
    // the lease expired
    awm_db::query("UPDATE project_leases SET expires_at = '2000-01-01T00:00:00.000Z'")
        .execute(q.f.ctx.db.pool())
        .await
        .unwrap();
    keeps(q.f.reserve(&q.d, q.input(3, "0078")).await);
}

#[tokio::test]
async fn lease_mode_does_not_apply_to_semver_counters() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let t1 = f.task(&a.project_id).await;
    let t2 = f.task(&a.project_id).await;
    f.reserve(
        &a,
        json!({"counter": "plugin-version", "taskId": t1, "floor": "0.65.0"}),
    )
    .await;
    f.lease(&a, "merge-deploy").await;
    let r = f
        .reserve(
            &a,
            json!({"counter": "plugin-version", "taskId": t2, "floor": "0.60.0"}),
        )
        .await;
    assert_eq!(r.values, ["0.65.2"]);
    assert_eq!(r.counter.floor.as_deref(), Some("0.65.0"));
}

#[tokio::test]
async fn lease_holder_count_displaces_every_holder_of_the_range() {
    let q = queue().await;
    q.f.lease(&q.d, "merge-deploy").await;
    let mut input = q.input(3, "0078");
    input["count"] = json!(2);
    let r = q.f.reserve(&q.d, input).await;
    assert_eq!(r.values, ["0079", "0080"]);
    assert_eq!(q.released_as(0).await, SUPERSEDED);
    assert_eq!(q.released_as(1).await, SUPERSEDED);
    assert_eq!(q.released_as(2).await, None);
}
