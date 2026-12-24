//! Ported from `sprints.test.ts` (every `it`, same order).

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::tasks::{CreateOpts, GetTaskOptions};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use std::sync::Mutex;

const TODAY: &str = "2026-10-13";

struct Fx {
    ctx: ServiceContext,
    svc: Arc<SprintsService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

fn clock() -> DateTime<Utc> {
    format!("{TODAY}T15:30:00.000Z").parse().unwrap()
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone())
        .with_config(SprintsConfig {
            clock: Some(Arc::new(clock)),
        })
        .start();
    Fx {
        svc: services.get::<SprintsService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn create_input(v: Value) -> CreateSprintInput {
    serde_json::from_value(v).unwrap()
}

fn update_input(v: Value) -> UpdateSprintInput {
    serde_json::from_value(v).unwrap()
}

fn complete_input(v: Value) -> CompleteSprintInput {
    serde_json::from_value(v).unwrap()
}

fn set_input(v: Value) -> SetSprintInput {
    serde_json::from_value(v).unwrap()
}

/// `base` with the keys of `extra` added.
fn with(mut base: Value, extra: Value) -> Value {
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    base
}

impl Fx {
    async fn register(&self, name: &str, project: &str) -> (Agent, Project) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        self.clear();
        (r.agent, r.project)
    }

    async fn setup(&self) -> (Project, Actor) {
        let (agent, project) = self.register("alice", "demo").await;
        (project, Actor::agent(agent.id))
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn sprint(&self, pid: &str, v: Value) -> Sprint {
        self.svc.create(pid, create_input(v), &ui()).await.unwrap()
    }

    async fn start(&self, id: &str) -> Sprint {
        self.svc.start(id, &ui()).await.unwrap()
    }

    async fn complete(&self, id: &str, v: Value) -> CompleteSprintResult {
        self.svc
            .complete(id, complete_input(v), &ui())
            .await
            .unwrap()
    }

    /// Creates a task; returns its id.
    async fn task(&self, v: Value) -> String {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
            .task
            .id
    }

    async fn delete_task(&self, id: &str) {
        self.services
            .get::<TasksService>()
            .delete(id, &ui())
            .await
            .unwrap();
    }

    async fn update_task(&self, id: &str, v: Value) {
        self.services
            .get::<TasksService>()
            .update(id, serde_json::from_value(v).unwrap(), &ui())
            .await
            .unwrap();
    }

    async fn task_sprint(&self, id: &str) -> Option<String> {
        self.services
            .get::<TasksService>()
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
            .task
            .sprint_id
    }

    /// `sprint.*` activity of the project, oldest first.
    async fn activity(&self, pid: &str) -> Vec<(String, Value)> {
        let rows: Vec<(String, String)> = awm_db::query_as(
            "SELECT type, payload::text FROM activity WHERE project_id = ? AND type LIKE 'sprint.%' ORDER BY rowid",
        )
        .bind(pid)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(t, p)| (t, serde_json::from_str(&p).unwrap()))
            .collect()
    }

    /// The `sprintId` change of each `task.updated` of the task that touched it.
    async fn sprint_updates(&self, task_id: &str) -> Vec<Value> {
        let rows: Vec<(String,)> = awm_db::query_as(
            "SELECT payload::text FROM activity WHERE task_id = ? AND type = 'task.updated' ORDER BY rowid",
        )
        .bind(task_id)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(p,)| serde_json::from_str::<Value>(&p).unwrap())
            .filter(|p| {
                p["changed"]
                    .as_array()
                    .is_some_and(|c| c.iter().any(|x| x == "sprintId"))
            })
            .map(|p| p["sprintId"].clone())
            .collect()
    }

    fn has_event(&self, t: ServerEventType, pid: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| *e == ServerEvent::new(t, pid))
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    async fn set_completed_at(&self, id: &str, at: &str) {
        self.sql(&format!(
            "UPDATE sprints SET completed_at = '{at}' WHERE id = '{id}'"
        ))
        .await;
    }
}

fn err<T: std::fmt::Debug>(r: Result<T, AwmError>) -> AwmError {
    r.unwrap_err()
}

fn conflict(m: &str) -> AwmError {
    AwmError::Conflict(m.to_string())
}

fn stats(
    total: i64,
    done: i64,
    open: i64,
    estimated_minutes: i64,
    done_minutes: i64,
    unestimated: i64,
) -> SprintStats {
    SprintStats {
        total,
        done,
        open,
        estimated_minutes,
        done_minutes,
        unestimated,
    }
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

// --- create

// Ported from sprints.test.ts "defaults: today (UTC), then the day after the latest non-completed sprint; 14 days long"
#[tokio::test]
async fn create_defaults() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let s1 = f
        .svc
        .create(&p.id, create_input(json!({"name": "Sprint 1"})), &actor)
        .await
        .unwrap();
    assert_eq!(
        (
            s1.name.as_str(),
            s1.goal.clone(),
            s1.start_date.as_str(),
            s1.end_date.as_str(),
            s1.state,
            s1.started_at.clone(),
            s1.completed_at.clone()
        ),
        (
            "Sprint 1",
            None,
            TODAY,
            "2026-10-26",
            SprintState::Planned,
            None,
            None
        )
    );
    let s2 = f
        .sprint(&p.id, json!({"name": "Sprint 2", "goal": "Ship it"}))
        .await;
    assert_eq!(
        (
            s2.start_date.as_str(),
            s2.end_date.as_str(),
            s2.goal.as_deref()
        ),
        ("2026-10-27", "2026-11-09", Some("Ship it"))
    );
    // A start date alone gets the default length.
    let later = f
        .sprint(&p.id, json!({"name": "Later", "startDate": "2027-01-01"}))
        .await;
    assert_eq!(later.end_date, "2027-01-14");
    let short = f
        .sprint(
            &p.id,
            json!({"name": "Short", "startDate": "2027-03-01", "endDate": "2027-03-01"}),
        )
        .await;
    assert_eq!(short.end_date, "2027-03-01");
    assert_eq!(
        f.activity(&p.id).await[0],
        (
            "sprint.created".to_string(),
            json!({"name": "Sprint 1", "startDate": TODAY, "endDate": "2026-10-26"})
        )
    );
    assert!(f.has_event(ServerEventType::SprintChanged, &p.id));
}

// Ported from sprints.test.ts "a completed sprint or one that ended in the past does not push the default start beyond today"
#[tokio::test]
async fn create_default_start_ignores_past_and_completed() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    f.sprint(
        &p.id,
        json!({"name": "Old", "startDate": "2026-01-01", "endDate": "2026-01-14"}),
    )
    .await;
    assert_eq!(
        f.sprint(&p.id, json!({"name": "Now"})).await.start_date,
        TODAY
    );
    let (_, other) = f.register("bob", "other").await;
    let done = f
        .sprint(
            &other.id,
            json!({"name": "Done", "startDate": "2026-12-01", "endDate": "2026-12-31"}),
        )
        .await;
    f.start(&done.id).await;
    f.complete(&done.id, json!({"openTasks": "backlog"})).await;
    assert_eq!(
        f.sprint(&other.id, json!({"name": "Next"}))
            .await
            .start_date,
        TODAY
    );
}

// Ported from sprints.test.ts "rejects a taken name (case-insensitive), reserved names, end before start, the cap and an unknown project"
#[tokio::test]
async fn create_rejections() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    f.sprint(&p.id, json!({"name": "Alpha"})).await;
    assert_eq!(
        err(f
            .svc
            .create(&p.id, create_input(json!({"name": "ALPHA"})), &ui())
            .await),
        conflict("Sprint name already exists: ALPHA")
    );
    for name in ["none", "Active", "BACKLOG"] {
        assert!(
            awm_shared::model_b::validate_create_sprint_input(&create_input(json!({"name": name})))
                .is_err()
        );
        assert!(matches!(
            err(f
                .svc
                .create(&p.id, create_input(json!({"name": name})), &ui())
                .await),
            AwmError::InvalidInput(_)
        ));
    }
    assert!(
        awm_shared::model_b::validate_create_sprint_input(&create_input(
            json!({"name": "x", "startDate": "2026-10-10", "endDate": "2026-10-09"})
        ))
        .is_err()
    );
    assert_eq!(
        err(f
            .svc
            .create(
                &p.id,
                create_input(json!({"name": "Past", "endDate": "2026-10-01"})),
                &ui()
            )
            .await),
        AwmError::InvalidInput("endDate must not be before startDate".into())
    );
    assert!(matches!(
        err(f
            .svc
            .create("nope", create_input(json!({"name": "X"})), &ui())
            .await),
        AwmError::NotFound(_)
    ));
    for i in 1..MAX_SPRINTS_PER_PROJECT {
        f.sql(&format!(
            "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) \
             VALUES ('cap-{i}', '{}', 'Cap {i}', '2026-01-01', '2026-01-02', 'completed', 'x', 'x')",
            p.id
        ))
        .await;
    }
    assert_eq!(
        err(f
            .svc
            .create(&p.id, create_input(json!({"name": "One more"})), &ui())
            .await),
        conflict(&format!(
            "Too many sprints in the project (max {MAX_SPRINTS_PER_PROJECT})"
        ))
    );
    assert_eq!(f.activity(&p.id).await.len(), 1);
}

// --- lookups

// Ported from sprints.test.ts "get / getByName (case-insensitive) / mustGetByName lists the names / active"
#[tokio::test]
async fn lookups() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    let a = f.sprint(&p.id, json!({"name": "Alpha"})).await;
    f.sprint(&p.id, json!({"name": "Beta"})).await;
    assert_eq!(f.svc.get(&a.id).await.unwrap().unwrap().name, "Alpha");
    assert!(f.svc.get("nope").await.unwrap().is_none());
    assert!(matches!(
        err(f.svc.must_get("nope").await),
        AwmError::NotFound(_)
    ));
    assert_eq!(
        f.svc
            .get_by_name(&p.id, " alpha ")
            .await
            .unwrap()
            .unwrap()
            .id,
        a.id
    );
    assert_eq!(
        err(f.svc.must_get_by_name(&p.id, "gamma").await),
        AwmError::NotFound("Sprint not found: gamma (available: Alpha, Beta)".into())
    );
    let (_, empty) = f.register("bob", "empty").await;
    assert_eq!(
        err(f.svc.must_get_by_name(&empty.id, "x").await),
        AwmError::NotFound("Sprint not found: x (none defined)".into())
    );
    assert!(f.svc.active(&p.id).await.unwrap().is_none());
    f.start(&a.id).await;
    assert_eq!(f.svc.active(&p.id).await.unwrap().unwrap().id, a.id);
}

// --- update

// Ported from sprints.test.ts "capacityHours: set on create, updated, null clears it, listed; invalid values are rejected"
#[tokio::test]
async fn capacity_hours() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    let a = f
        .sprint(&p.id, json!({"name": "Cap", "capacityHours": 40.5}))
        .await;
    assert_eq!(a.capacity_hours, Some(40.5));
    assert_eq!(
        f.sprint(&p.id, json!({"name": "NoCap"}))
            .await
            .capacity_hours,
        None
    );
    let up = f
        .svc
        .update(&a.id, update_input(json!({"capacityHours": 60})), &ui())
        .await
        .unwrap();
    assert_eq!(up.capacity_hours, Some(60.0));
    let listed = f.svc.list(&p.id).await.unwrap();
    assert_eq!(
        listed
            .iter()
            .find(|x| x.sprint.id == a.id)
            .unwrap()
            .sprint
            .capacity_hours,
        Some(60.0)
    );
    let cleared = f
        .svc
        .update(&a.id, update_input(json!({"capacityHours": null})), &ui())
        .await
        .unwrap();
    assert_eq!(cleared.capacity_hours, None);
    for c in [0, 10001] {
        assert!(
            awm_shared::model_b::validate_create_sprint_input(&create_input(
                json!({"name": "X", "capacityHours": c})
            ))
            .is_err()
        );
    }
}

// Ported from sprints.test.ts "diffs the fields, a no-op writes nothing, goal null clears it, rename conflicts and bad dates are rejected"
#[tokio::test]
async fn update_diffs_the_fields() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let a = f.sprint(&p.id, json!({"name": "Alpha", "goal": "g"})).await;
    f.sprint(&p.id, json!({"name": "Beta"})).await;
    f.clear();
    let before = f.activity(&p.id).await.len();
    let same = f
        .svc
        .update(
            &a.id,
            update_input(json!({"name": "Alpha", "goal": "g", "startDate": a.start_date})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(same, a);
    assert_eq!(f.activity(&p.id).await.len(), before);
    assert!(f.events.lock().unwrap().is_empty());
    let up = f
        .svc
        .update(
            &a.id,
            update_input(json!({"name": "Alpha 2", "goal": null, "endDate": "2026-10-20"})),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(
        (up.name.as_str(), up.goal.clone(), up.end_date.as_str()),
        ("Alpha 2", None, "2026-10-20")
    );
    assert_eq!(
        f.activity(&p.id).await.last().unwrap(),
        &(
            "sprint.updated".to_string(),
            json!({"name": "Alpha 2", "changed": ["name", "goal", "endDate"]})
        )
    );
    assert!(f.has_event(ServerEventType::SprintChanged, &p.id));
    assert_eq!(
        err(f
            .svc
            .update(&a.id, update_input(json!({"name": "beta"})), &ui())
            .await),
        conflict("Sprint name already exists: beta")
    );
    assert!(matches!(
        err(f
            .svc
            .update(&a.id, update_input(json!({"name": "none"})), &ui())
            .await),
        AwmError::InvalidInput(_)
    ));
    assert_eq!(
        err(f
            .svc
            .update(
                &a.id,
                update_input(json!({"startDate": "2026-10-21"})),
                &ui()
            )
            .await),
        AwmError::InvalidInput("endDate must not be before startDate".into())
    );
    // The active sprint can still be edited.
    f.start(&a.id).await;
    let ed = f
        .svc
        .update(&a.id, update_input(json!({"endDate": "2026-10-27"})), &ui())
        .await
        .unwrap();
    assert_eq!(ed.end_date, "2026-10-27");
    assert!(matches!(
        err(f
            .svc
            .update("nope", update_input(json!({"goal": "x"})), &ui())
            .await),
        AwmError::NotFound(_)
    ));
}

// --- start

// Ported from sprints.test.ts "planned -> active; one active sprint per project (also enforced by the DB); other transitions are rejected"
#[tokio::test]
async fn start_transitions() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let a = f.sprint(&p.id, json!({"name": "Alpha"})).await;
    let b = f.sprint(&p.id, json!({"name": "Beta"})).await;
    f.clear();
    let started = f.svc.start(&a.id, &actor).await.unwrap();
    assert_eq!(started.state, SprintState::Active);
    assert!(started.started_at.is_some());
    assert_eq!(
        f.activity(&p.id).await.last().unwrap(),
        &(
            "sprint.started".to_string(),
            json!({"name": "Alpha", "sprintId": a.id, "startDate": a.start_date, "endDate": a.end_date})
        )
    );
    assert!(f.has_event(ServerEventType::SprintChanged, &p.id));
    assert_eq!(
        err(f.svc.start(&b.id, &ui()).await),
        conflict("Sprint Alpha is already active")
    );
    assert_eq!(
        err(f.svc.start(&a.id, &ui()).await),
        conflict("Sprint Alpha is already active")
    );
    let dup = awm_db::query(awm_db::sqlx::AssertSqlSafe(format!(
        "UPDATE sprints SET state = 'active' WHERE id = '{}'",
        b.id
    )))
    .execute(f.ctx.db.pool())
    .await;
    assert!(
        dup.unwrap_err()
            .as_database_error()
            .is_some_and(|e| e.is_unique_violation())
    );
    // Another project has its own active sprint.
    let (_, other) = f.register("bob", "other").await;
    let o = f.sprint(&other.id, json!({"name": "Alpha"})).await;
    assert_eq!(f.start(&o.id).await.state, SprintState::Active);
    f.complete(&a.id, json!({"openTasks": "backlog"})).await;
    assert_eq!(
        err(f.svc.start(&a.id, &ui()).await),
        conflict("Sprint Alpha is completed (read-only)")
    );
    assert_eq!(f.start(&b.id).await.state, SprintState::Active);
    assert!(matches!(
        err(f.svc.start("nope", &ui()).await),
        AwmError::NotFound(_)
    ));
}

// --- stats and list

// Ported from sprints.test.ts "counts live tasks (archived included, deleted excluded) and sums S/M/L/XL + numeric estimates"
#[tokio::test]
async fn stats_count_live_tasks() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    let s = f.sprint(&p.id, json!({"name": "Alpha"})).await;
    let make = |title: &str, extra: Value| {
        with(
            json!({"projectId": p.id, "title": title, "sprintId": s.id}),
            extra,
        )
    };
    f.task(make("s", json!({"estimate": "S", "status": "done"})))
        .await; // 30
    f.task(make("m", json!({"estimate": "M"}))).await; // 120
    f.task(make("l", json!({"estimate": "L", "status": "done"})))
        .await; // 480
    f.task(make("xl", json!({"estimate": "XL"}))).await; // 1440
    f.task(make("n", json!({"estimate": 45}))).await; // 45
    f.task(make("u", json!({}))).await; // unestimated
    let archived = f
        .task(make("archived", json!({"estimate": "S", "status": "done"})))
        .await;
    f.sql(&format!(
        "UPDATE tasks SET archived_at = '2026-10-13T00:00:00.000Z' WHERE id = '{archived}'"
    ))
    .await;
    let deleted = f
        .task(make("deleted", json!({"estimate": "XL", "status": "done"})))
        .await;
    f.delete_task(&deleted).await;
    f.task(json!({"projectId": p.id, "title": "backlog", "estimate": "XL"}))
        .await;
    let listed = f.svc.list(&p.id).await.unwrap();
    assert_eq!(
        listed[0].stats,
        stats(7, 3, 4, 30 + 120 + 480 + 1440 + 45 + 30, 30 + 480 + 30, 1)
    );
    assert_eq!(
        f.svc.must_get_with_stats(&s.id).await.unwrap().stats.total,
        7
    );
}

// Ported from sprints.test.ts "lists active first, then planned by start date, then completed newest first; 404 for an unknown project"
#[tokio::test]
async fn list_order() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    let late = f
        .sprint(&p.id, json!({"name": "Late", "startDate": "2027-02-01"}))
        .await;
    let early = f
        .sprint(&p.id, json!({"name": "Early", "startDate": "2027-01-01"}))
        .await;
    let c1 = f.sprint(&p.id, json!({"name": "C1"})).await;
    let c2 = f.sprint(&p.id, json!({"name": "C2"})).await;
    let act = f.sprint(&p.id, json!({"name": "Now"})).await;
    for c in [&c1, &c2] {
        f.start(&c.id).await;
        f.complete(&c.id, json!({"openTasks": "backlog"})).await;
    }
    f.set_completed_at(&c1.id, "2026-10-01T00:00:00.000Z").await;
    f.set_completed_at(&c2.id, "2026-10-05T00:00:00.000Z").await;
    f.start(&act.id).await;
    let names: Vec<String> = f
        .svc
        .list(&p.id)
        .await
        .unwrap()
        .into_iter()
        .map(|s| s.sprint.name)
        .collect();
    assert_eq!(names, ["Now", "Early", "Late", "C2", "C1"]);
    assert_eq!(late.state, SprintState::Planned);
    assert_eq!(early.state, SprintState::Planned);
    assert!(matches!(
        err(f.svc.list("nope").await),
        AwmError::NotFound(_)
    ));
}

// --- complete

struct Plan {
    project: Project,
    actor: Actor,
    s: Sprint,
    next: Sprint,
    done: String,
    open1: String,
    open2: String,
}

async fn plan(f: &Fx) -> Plan {
    let (project, actor) = f.setup().await;
    let s = f.sprint(&project.id, json!({"name": "Alpha"})).await;
    let next = f.sprint(&project.id, json!({"name": "Beta"})).await;
    let t = |title: &str, extra: Value| {
        with(
            json!({"projectId": project.id, "title": title, "sprintId": s.id}),
            extra,
        )
    };
    let done = f
        .task(t("done", json!({"status": "done", "estimate": "M"})))
        .await;
    let open1 = f.task(t("open 1", json!({"estimate": "S"}))).await;
    let open2 = f.task(t("open 2", json!({"status": "in_progress"}))).await;
    f.start(&s.id).await;
    f.clear();
    Plan {
        project,
        actor,
        s,
        next,
        done,
        open1,
        open2,
    }
}

// Ported from sprints.test.ts "backlog: freezes the stats before the carry-over, moves the open tasks to the backlog (task.updated each)"
#[tokio::test]
async fn complete_backlog() {
    let f = fx().await;
    let pl = plan(&f).await;
    let res = f
        .svc
        .complete(
            &pl.s.id,
            complete_input(json!({"openTasks": "backlog"})),
            &pl.actor,
        )
        .await
        .unwrap();
    let snapshot = SprintCompletedStats {
        stats: stats(3, 1, 2, 150, 120, 1),
        carried_over: 2,
        open_tasks: SprintCarryOver::Backlog,
        to_sprint_id: None,
    };
    assert_eq!(
        sorted(res.moved.clone()),
        sorted(vec![pl.open1.clone(), pl.open2.clone()])
    );
    assert_eq!(res.sprint.sprint.state, SprintState::Completed);
    assert_eq!(res.sprint.completed_stats, Some(snapshot.clone()));
    assert!(res.sprint.sprint.completed_at.is_some());
    // `stats` of a completed sprint = the snapshot (without the carry-over fields).
    assert_eq!(res.sprint.stats, stats(3, 1, 2, 150, 120, 1));
    assert_eq!(f.task_sprint(&pl.open1).await, None);
    assert_eq!(f.task_sprint(&pl.done).await, Some(pl.s.id.clone()));
    assert_eq!(
        f.sprint_updates(&pl.open1).await,
        vec![json!({"from": pl.s.id, "to": null})]
    );
    assert_eq!(
        f.activity(&pl.project.id).await.last().unwrap(),
        &(
            "sprint.completed".to_string(),
            json!({"name": "Alpha", "sprintId": pl.s.id, "stats": snapshot, "moved": 2})
        )
    );
    assert!(f.has_event(ServerEventType::SprintChanged, &pl.project.id));
    assert!(f.has_event(ServerEventType::TaskChanged, &pl.project.id));
    assert!(f.svc.active(&pl.project.id).await.unwrap().is_none());
}

// Ported from sprints.test.ts "keep: open tasks stay in the read-only sprint, may leave it later, and the snapshot stays frozen"
#[tokio::test]
async fn complete_keep() {
    let f = fx().await;
    let pl = plan(&f).await;
    let res = f.complete(&pl.s.id, json!({"openTasks": "keep"})).await;
    assert!(res.moved.is_empty());
    let cs = res.sprint.completed_stats.unwrap();
    assert_eq!(
        (cs.carried_over, cs.open_tasks, cs.to_sprint_id),
        (2, SprintCarryOver::Keep, None)
    );
    assert_eq!(f.task_sprint(&pl.open1).await, Some(pl.s.id.clone()));
    assert!(!f.has_event(ServerEventType::TaskChanged, &pl.project.id));
    // Read-only: no edit, no start, no delete, no complete, no task planned into it.
    let ro = conflict("Sprint Alpha is completed (read-only)");
    assert_eq!(
        err(f
            .svc
            .update(&pl.s.id, update_input(json!({"goal": "x"})), &ui())
            .await),
        ro
    );
    assert_eq!(err(f.svc.delete(&pl.s.id, &ui()).await), ro);
    assert_eq!(
        err(f
            .svc
            .complete(
                &pl.s.id,
                complete_input(json!({"openTasks": "backlog"})),
                &ui()
            )
            .await),
        ro
    );
    let created = f
        .services
        .get::<TasksService>()
        .create(
            serde_json::from_value(
                json!({"projectId": pl.project.id, "title": "x", "sprintId": pl.s.id}),
            )
            .unwrap(),
            &ui(),
            CreateOpts::default(),
        )
        .await;
    assert!(matches!(err(created), AwmError::Conflict(_)));
    // Moving a kept task out is allowed; the frozen stats do not change.
    f.update_task(&pl.open1, json!({"sprintId": pl.next.id}))
        .await;
    f.update_task(&pl.done, json!({"estimate": "XL"})).await;
    let listed = f.svc.list(&pl.project.id).await.unwrap();
    let kept = listed.iter().find(|x| x.sprint.id == pl.s.id).unwrap();
    assert_eq!(kept.stats, stats(3, 1, 2, 150, 120, 1));
    assert_eq!(
        f.svc.velocity(&pl.project.id).await.unwrap().sprints[0].done_minutes,
        120
    );
}

// Ported from sprints.test.ts "move: carries the open tasks into a planned sprint of the same project"
#[tokio::test]
async fn complete_move() {
    let f = fx().await;
    let pl = plan(&f).await;
    let res = f
        .svc
        .complete(
            &pl.s.id,
            complete_input(json!({"openTasks": "move", "toSprintId": pl.next.id})),
            &pl.actor,
        )
        .await
        .unwrap();
    assert_eq!(
        sorted(res.moved.clone()),
        sorted(vec![pl.open1.clone(), pl.open2.clone()])
    );
    let cs = res.sprint.completed_stats.unwrap();
    assert_eq!(
        (cs.carried_over, cs.open_tasks, cs.to_sprint_id),
        (2, SprintCarryOver::Move, Some(pl.next.id.clone()))
    );
    assert_eq!(f.task_sprint(&pl.open2).await, Some(pl.next.id.clone()));
    assert_eq!(
        f.sprint_updates(&pl.open2).await,
        vec![json!({"from": pl.s.id, "to": pl.next.id})]
    );
    let (t, p) = f.activity(&pl.project.id).await.pop().unwrap();
    assert_eq!(t, "sprint.completed");
    assert_eq!(
        (p["moved"].clone(), p["toSprint"].clone()),
        (json!(2), json!("Beta"))
    );
    let listed = f.svc.list(&pl.project.id).await.unwrap();
    assert_eq!(
        listed
            .iter()
            .find(|x| x.sprint.id == pl.next.id)
            .unwrap()
            .stats
            .total,
        2
    );
}

// Ported from sprints.test.ts "rejects a sprint that is not active and a bad move target, writing nothing"
#[tokio::test]
async fn complete_rejections() {
    let f = fx().await;
    let pl = plan(&f).await;
    assert_eq!(
        err(f
            .svc
            .complete(
                &pl.next.id,
                complete_input(json!({"openTasks": "backlog"})),
                &ui()
            )
            .await),
        conflict("Sprint Beta is not active")
    );
    assert!(
        awm_shared::model_b::validate_complete_sprint_input(&complete_input(
            json!({"openTasks": "move"})
        ))
        .is_err()
    );
    assert!(matches!(
        err(f
            .svc
            .complete(
                &pl.s.id,
                complete_input(json!({"openTasks": "move"})),
                &ui()
            )
            .await),
        AwmError::InvalidInput(_)
    ));
    assert!(matches!(
        err(f
            .svc
            .complete(
                &pl.s.id,
                complete_input(json!({"openTasks": "move", "toSprintId": "nope"})),
                &ui()
            )
            .await),
        AwmError::NotFound(_)
    ));
    assert_eq!(
        err(f
            .svc
            .complete(
                &pl.s.id,
                complete_input(json!({"openTasks": "move", "toSprintId": pl.s.id})),
                &ui()
            )
            .await),
        conflict("Sprint Alpha is not planned")
    );
    let (_, other) = f.register("bob", "other").await;
    let foreign = f.sprint(&other.id, json!({"name": "Foreign"})).await;
    assert_eq!(
        err(f
            .svc
            .complete(
                &pl.s.id,
                complete_input(json!({"openTasks": "move", "toSprintId": foreign.id})),
                &ui()
            )
            .await),
        conflict("Sprint Foreign belongs to another project")
    );
    assert_eq!(
        f.svc.must_get(&pl.s.id).await.unwrap().state,
        SprintState::Active
    );
    assert!(
        !f.activity(&pl.project.id)
            .await
            .iter()
            .any(|(t, _)| t == "sprint.completed")
    );
    assert!(matches!(
        err(f
            .svc
            .complete(
                "nope",
                complete_input(json!({"openTasks": "backlog"})),
                &ui()
            )
            .await),
        AwmError::NotFound(_)
    ));
}

// --- delete

// Ported from sprints.test.ts "deletes a planned sprint only and detaches its tasks"
#[tokio::test]
async fn delete_planned_only() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let s = f.sprint(&p.id, json!({"name": "Alpha"})).await;
    let live = f
        .task(json!({"projectId": p.id, "title": "live", "sprintId": s.id}))
        .await;
    let trashed = f
        .task(json!({"projectId": p.id, "title": "trashed", "sprintId": s.id}))
        .await;
    f.delete_task(&trashed).await;
    f.clear();
    assert_eq!(f.svc.delete(&s.id, &actor).await.unwrap().name, "Alpha");
    assert!(f.svc.get(&s.id).await.unwrap().is_none());
    assert_eq!(f.task_sprint(&live).await, None);
    let (t, payload) = f.activity(&p.id).await.pop().unwrap();
    assert_eq!(t, "sprint.deleted");
    assert_eq!(payload["name"], "Alpha");
    assert_eq!(payload["sprintId"], json!(s.id));
    assert_eq!(payload["detachedTasks"], 1);
    let ids: Vec<String> = payload["taskIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(sorted(ids), sorted(vec![live.clone(), trashed.clone()]));
    assert!(f.has_event(ServerEventType::SprintChanged, &p.id));
    assert!(f.has_event(ServerEventType::TaskChanged, &p.id));

    let empty = f.sprint(&p.id, json!({"name": "Empty"})).await;
    f.clear();
    f.svc.delete(&empty.id, &ui()).await.unwrap();
    assert!(f.has_event(ServerEventType::SprintChanged, &p.id));
    assert!(!f.has_event(ServerEventType::TaskChanged, &p.id));

    let act = f.sprint(&p.id, json!({"name": "Act"})).await;
    f.start(&act.id).await;
    assert_eq!(
        err(f.svc.delete(&act.id, &ui()).await),
        conflict("Sprint Act is active; only a planned sprint can be deleted")
    );
    assert!(matches!(
        err(f.svc.delete("nope", &ui()).await),
        AwmError::NotFound(_)
    ));
}

// --- upsertByName

// Ported from sprints.test.ts "creates, updates by name (case-insensitive), starts on request and refuses a completed sprint"
#[tokio::test]
async fn upsert_by_name() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let input = |v: Value| set_input(with(json!({"projectId": p.id}), v));
    let (c, created) = f
        .svc
        .upsert_by_name(input(json!({"name": "Alpha", "goal": "g"})), &actor)
        .await
        .unwrap();
    assert!(created);
    assert_eq!(
        (c.name.as_str(), c.goal.as_deref(), c.state),
        ("Alpha", Some("g"), SprintState::Planned)
    );
    let (u, created) = f
        .svc
        .upsert_by_name(
            input(json!({"name": "ALPHA", "endDate": "2026-10-20"})),
            &actor,
        )
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(
        (
            u.id.as_str(),
            u.name.as_str(),
            u.goal.as_deref(),
            u.end_date.as_str()
        ),
        (c.id.as_str(), "Alpha", Some("g"), "2026-10-20")
    );
    let (s, _) = f
        .svc
        .upsert_by_name(input(json!({"name": "alpha", "start": true})), &ui())
        .await
        .unwrap();
    assert_eq!(s.state, SprintState::Active);
    // Already active: start is a no-op.
    let (again, _) = f
        .svc
        .upsert_by_name(
            input(json!({"name": "Alpha", "start": true, "goal": null})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!((again.state, again.goal), (SprintState::Active, None));
    let (_, b_created) = f
        .svc
        .upsert_by_name(input(json!({"name": "Beta"})), &ui())
        .await
        .unwrap();
    assert!(b_created);
    // Gamma cannot start while Alpha is active: nothing is written (Gamma is not created either).
    assert_eq!(
        err(f
            .svc
            .upsert_by_name(input(json!({"name": "Gamma", "start": true})), &ui())
            .await),
        conflict("Sprint Alpha is already active")
    );
    assert!(f.svc.get_by_name(&p.id, "Gamma").await.unwrap().is_none());
    f.complete(&c.id, json!({"openTasks": "backlog"})).await;
    assert_eq!(
        err(f
            .svc
            .upsert_by_name(input(json!({"name": "Alpha", "goal": "x"})), &ui())
            .await),
        conflict("Sprint Alpha is completed (read-only)")
    );
    assert!(
        awm_shared::model_b::validate_set_sprint_input(&input(json!({"name": "backlog"}))).is_err()
    );
}

// Ported from sprints.test.ts "sets, keeps and clears capacityHours"
#[tokio::test]
async fn upsert_capacity_hours() {
    let f = fx().await;
    let (p, actor) = f.setup().await;
    let input = |v: Value| set_input(with(json!({"projectId": p.id}), v));
    let cap = |s: (Sprint, bool)| s.0.capacity_hours;
    let up = |v: Value| f.svc.upsert_by_name(input(v), &actor);
    assert_eq!(
        cap(up(json!({"name": "Cap", "capacityHours": 40}))
            .await
            .unwrap()),
        Some(40.0)
    );
    assert_eq!(
        cap(up(json!({"name": "cap", "goal": "g"})).await.unwrap()),
        Some(40.0)
    );
    assert_eq!(
        cap(up(json!({"name": "cap", "capacityHours": 12.5}))
            .await
            .unwrap()),
        Some(12.5)
    );
    assert_eq!(
        cap(up(json!({"name": "cap", "capacityHours": null}))
            .await
            .unwrap()),
        None
    );
    assert_eq!(
        cap(up(json!({"name": "NoCap", "capacityHours": null}))
            .await
            .unwrap()),
        None
    );
    for c in [0, 10001] {
        assert!(
            awm_shared::model_b::validate_set_sprint_input(&input(
                json!({"name": "x", "capacityHours": c})
            ))
            .is_err()
        );
    }
}

// --- velocity

// Ported from sprints.test.ts "lists completed sprints oldest -> newest from their snapshots and averages the newest 3"
#[tokio::test]
async fn velocity() {
    let f = fx().await;
    let (p, _) = f.setup().await;
    let empty = f.svc.velocity(&p.id).await.unwrap();
    assert_eq!(
        (
            empty.sprints.len(),
            empty.average_done_minutes,
            empty.average_done
        ),
        (0, None, None)
    );
    for (i, estimate) in [30, 120, 480, 1440].into_iter().enumerate() {
        let s = f
            .sprint(&p.id, json!({"name": format!("S{}", i + 1)}))
            .await;
        f.task(json!({"projectId": p.id, "title": format!("t{i}"), "sprintId": s.id, "status": "done", "estimate": estimate})).await;
        f.task(json!({"projectId": p.id, "title": format!("open{i}"), "sprintId": s.id, "estimate": "S"})).await;
        f.start(&s.id).await;
        f.complete(&s.id, json!({"openTasks": "backlog"})).await;
        f.set_completed_at(&s.id, &format!("2026-0{}-15T00:00:00.000Z", i + 1))
            .await;
    }
    let v = f.svc.velocity(&p.id).await.unwrap();
    let rows: Vec<(String, i64, i64, i64, i64)> = v
        .sprints
        .iter()
        .map(|x| {
            (
                x.name.clone(),
                x.done,
                x.total,
                x.done_minutes,
                x.estimated_minutes,
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("S1".to_string(), 1, 2, 30, 60),
            ("S2".to_string(), 1, 2, 120, 150),
            ("S3".to_string(), 1, 2, 480, 510),
            ("S4".to_string(), 1, 2, 1440, 1470),
        ]
    );
    assert_eq!(
        v.average_done_minutes,
        Some(((120 + 480 + 1440) as f64 / 3.0).round() as i64)
    );
    assert_eq!(v.average_done, Some(1));
    assert!(matches!(
        err(f.svc.velocity("nope").await),
        AwmError::NotFound(_)
    ));
}

// --- date helpers

// Ported from sprints.test.ts "addDays and daysLeftUtc (today and the end day included, never negative)"
#[test]
fn date_helpers() {
    assert_eq!(add_days("2026-10-13", 13), "2026-10-26");
    assert_eq!(add_days("2026-12-31", 1), "2027-01-01");
    let at = DateTime::parse_from_rfc3339("2026-10-13T23:59:00.000Z")
        .unwrap()
        .timestamp_millis();
    assert_eq!(days_left_utc("2026-10-26", at), 14);
    assert_eq!(days_left_utc("2026-10-13", at), 1);
    assert_eq!(days_left_utc("2026-10-12", at), 0);
}
