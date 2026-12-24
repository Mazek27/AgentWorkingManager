//! Ported from `schedules.test.ts` (one test per `it`), plus the `cron-due.ts` helpers against instants computed by
//! the Node `nextCronRun` (time zones, DST gaps and overlaps, the catch-up cap). Labels and milestones are plain
//! INSERTs (their services are not ported); a failing `tasks.create` (the Node tests stub it) is a SQLite trigger
//! that aborts the task insert with `boom`.

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::cron_due::{CATCH_UP_STEPS, latest_run_up_to, next_cron_run_iso};
use crate::services::tasks::GetTaskOptions;
use awm_db::Db;
use awm_shared::model_a::Activity;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    s: Arc<SchedulesService>,
    clock: Arc<Mutex<DateTime<Utc>>>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    pid: String,
    agent: String,
}

fn at(iso: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(iso).unwrap().into()
}

/// `setup()` of the Node test: alice registered in project `demo`; the clock on Friday 2026-10-09 10:00Z.
async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(Mutex::new(at("2026-10-09T10:00:00.000Z")));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(SchedulesConfig {
            clock: Arc::new(move || *c.lock().unwrap()),
        })
        .start();
    let reg = services
        .get::<AgentsService>()
        .register(
            serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
            RegisterOptions::default(),
        )
        .await
        .unwrap();
    let fx = Fx {
        s: services.get::<SchedulesService>(),
        services,
        ctx,
        clock,
        events,
        pid: reg.project.id,
        agent: reg.agent.id,
    };
    fx.clear();
    fx
}

fn ci(v: Value) -> CreateScheduleInput {
    serde_json::from_value(v).unwrap()
}
fn ui(v: Value) -> UpdateScheduleInput {
    serde_json::from_value(v).unwrap()
}
fn none() -> Actor {
    Actor::default()
}

impl Fx {
    fn actor(&self) -> Actor {
        Actor::agent(self.agent.clone())
    }
    fn set_clock(&self, iso: &str) {
        *self.clock.lock().unwrap() = at(iso);
    }
    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
    fn events(&self) -> Vec<ServerEvent> {
        self.events.lock().unwrap().clone()
    }
    async fn sql(&self, sql: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }
    async fn create(&self, v: Value) -> Schedule {
        self.s.create(&self.pid, ci(v), &none()).await.unwrap()
    }
    async fn try_create(&self, v: Value) -> Result<Schedule, AwmError> {
        self.s.create(&self.pid, ci(v), &none()).await
    }
    async fn update(&self, id: &str, v: Value) -> Result<Schedule, AwmError> {
        self.s.update(id, ui(v), &none()).await
    }
    async fn upsert(&self, v: Value, actor: &Actor) -> Result<(Schedule, bool), AwmError> {
        let mut v = v;
        v["projectId"] = json!(self.pid);
        self.s
            .upsert_by_name(serde_json::from_value(v).unwrap(), actor)
            .await
    }
    async fn run_due(&self, iso: &str) -> RunDueResult {
        self.s.run_due(Some(at(iso))).await.unwrap()
    }
    async fn template(&self, v: Value) -> String {
        self.services
            .get::<TemplatesService>()
            .create(&self.pid, serde_json::from_value(v).unwrap(), &none())
            .await
            .unwrap()
            .id
    }
    async fn milestone(&self, id: &str, name: &str) {
        self.sql(&format!("INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('{id}', '{}', '{name}', 't', 't')", self.pid)).await;
    }
    async fn label(&self, id: &str, name: &str) {
        self.sql(&format!("INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('{id}', '{}', '{name}', 'gray', 't', 't')", self.pid)).await;
    }
    /// Makes `tasks.create` fail with `boom` for titles starting with `prefix` (the Node tests stub the method).
    async fn fail_tasks(&self, prefix: &str) {
        self.sql(&format!("CREATE TRIGGER boom BEFORE INSERT ON tasks WHEN NEW.title LIKE '{prefix}%' BEGIN SELECT RAISE(ABORT, 'boom'); END")).await;
    }
    async fn heal_tasks(&self) {
        self.sql("DROP TRIGGER boom").await;
    }
    /// The task as its REST JSON.
    async fn task(&self, id: &str) -> Value {
        let t = self
            .services
            .get::<TasksService>()
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap();
        serde_json::to_value(t).unwrap()
    }
    async fn activity(&self, limit: i64) -> Vec<Activity> {
        self.services
            .get::<ActivityService>()
            .list_for_project(&self.pid, limit, None)
            .await
            .unwrap()
    }
    async fn activity_of(&self, ty: ActivityType) -> Option<Activity> {
        self.activity(50)
            .await
            .into_iter()
            .find(|a| a.activity_type == ty)
    }
    fn changed(&self) -> ServerEvent {
        ServerEvent::new(ServerEventType::ScheduleChanged, &self.pid)
    }
}

/// `created[i].schedule.name`.
fn names(r: &RunDueResult) -> Vec<String> {
    r.created.iter().map(|c| c.schedule.name.clone()).collect()
}

fn labels_of(task: &Value) -> Vec<String> {
    let mut l: Vec<String> = task["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap().to_string())
        .collect();
    l.sort();
    l
}

// --- config

// Ported from schedules.test.ts "create stores the schedule with its next run, records schedule.created and emits schedule.changed"
#[tokio::test]
async fn create_stores_next_run_activity_and_event() {
    let fx = fx().await;
    fx.template(json!({"name": "chore", "subtasks": ["Update", "Test"]}))
        .await;
    fx.milestone("m1", "Q4").await;
    fx.clear();
    let s =
        fx.s.create(
            &fx.pid,
            ci(
                json!({"name": "Deps", "cron": "0 9 * * 1", "timezone": "Europe/Warsaw",
                "title": "Dependency update", "template": "CHORE", "milestone": "q4"}),
            ),
            &fx.actor(),
        )
        .await
        .unwrap();
    assert_eq!(s.project_id, fx.pid);
    assert_eq!(
        (
            s.name.as_str(),
            s.cron.as_str(),
            s.timezone.as_str(),
            s.title.as_str()
        ),
        ("Deps", "0 9 * * 1", "Europe/Warsaw", "Dependency update")
    );
    assert_eq!(s.description, None);
    assert_eq!(s.template.as_deref(), Some("chore"));
    assert_eq!(s.milestone.as_deref(), Some("Q4"));
    assert!(s.enabled);
    assert_eq!((s.last_run_at, s.last_task_id), (None, None));
    // Monday 2026-10-12 09:00 CEST.
    assert_eq!(s.next_run_at.as_deref(), Some("2026-10-12T07:00:00.000Z"));
    let list: Vec<String> =
        fx.s.list(&fx.pid)
            .await
            .unwrap()
            .into_iter()
            .map(|x| x.name)
            .collect();
    assert_eq!(list, ["Deps"]);
    let act = fx.activity_of(ActivityType::ScheduleCreated).await.unwrap();
    assert_eq!(act.task_id, None);
    assert_eq!(act.agent_name.as_deref(), Some("alice"));
    assert_eq!(
        Value::Object(act.payload),
        json!({"name": "Deps", "cron": "0 9 * * 1", "timezone": "Europe/Warsaw", "enabled": true})
    );
    // Key order of the stored payload (JSON.stringify order).
    let raw: String =
        awm_db::query_scalar("SELECT payload::text FROM activity WHERE type = 'schedule.created'")
            .fetch_one(fx.ctx.db.pool())
            .await
            .unwrap();
    crate::assert_stored_eq!(
        raw,
        r#"{"name":"Deps","cron":"0 9 * * 1","timezone":"Europe/Warsaw","enabled":true}"#
    );
    assert!(fx.events().contains(&fx.changed()));
}

// Ported from schedules.test.ts "defaults to UTC and enabled; a disabled schedule has no next run"
#[tokio::test]
async fn defaults_utc_enabled_and_disabled_has_no_next_run() {
    let fx = fx().await;
    let a = fx
        .create(json!({"name": "a", "cron": "@daily", "title": "A"}))
        .await;
    assert_eq!(a.timezone, "UTC");
    assert!(a.enabled);
    assert_eq!(a.next_run_at.as_deref(), Some("2026-10-10T00:00:00.000Z"));
    let b = fx
        .create(json!({"name": "b", "cron": "@daily", "title": "B", "enabled": false}))
        .await;
    assert_eq!(b.next_run_at, None);
}

// Ported from schedules.test.ts "names are unique per project case-insensitively; unknown template / milestone / project are NotFound"
#[tokio::test]
async fn names_unique_and_unknown_refs_not_found() {
    let fx = fx().await;
    fx.create(json!({"name": "Deps", "cron": "@daily", "title": "A"}))
        .await;
    assert!(matches!(
        fx.try_create(json!({"name": "deps", "cron": "@daily", "title": "A"}))
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(
        fx.try_create(json!({"name": "x", "cron": "@daily", "title": "A", "template": "nope"}))
            .await
            .unwrap_err(),
        AwmError::NotFound("Template not found: nope (none defined)".into())
    );
    assert!(matches!(
        fx.try_create(json!({"name": "x", "cron": "@daily", "title": "A", "milestone": "nope"}))
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert_eq!(
        fx.s.create(
            "nope",
            ci(json!({"name": "x", "cron": "@daily", "title": "A"})),
            &none()
        )
        .await
        .unwrap_err(),
        AwmError::NotFound("Project not found: nope".into())
    );
    let other = fx
        .create(json!({"name": "Other", "cron": "@daily", "title": "B"}))
        .await;
    assert_eq!(
        fx.update(&other.id, json!({"name": "DEPS"}))
            .await
            .unwrap_err(),
        AwmError::Conflict("Schedule name already exists: DEPS".into())
    );
}

// Ported from schedules.test.ts "update diffs fields, recomputes nextRunAt on cron / time zone / enabled changes, and a no-op writes nothing"
#[tokio::test]
async fn update_diffs_and_recomputes_next_run() {
    let fx = fx().await;
    fx.template(json!({"name": "chore", "subtasks": ["x"]}))
        .await;
    let s = fx
        .create(json!({"name": "Deps", "cron": "0 9 * * *", "title": "A", "template": "chore"}))
        .await;
    assert_eq!(s.next_run_at.as_deref(), Some("2026-10-10T09:00:00.000Z"));
    fx.set_clock("2026-10-09T12:00:00.000Z");
    let moved = fx
        .update(
            &s.id,
            json!({"cron": "0 13 * * *", "timezone": "Europe/Warsaw", "template": null}),
        )
        .await
        .unwrap();
    assert_eq!(
        (moved.cron.as_str(), moved.timezone.as_str()),
        ("0 13 * * *", "Europe/Warsaw")
    );
    assert_eq!((moved.template, moved.template_id), (None, None));
    // 13:00 CEST today = 11:00Z, already past at 12:00Z -> tomorrow.
    assert_eq!(
        moved.next_run_at.as_deref(),
        Some("2026-10-10T11:00:00.000Z")
    );
    let changed = fx.activity_of(ActivityType::ScheduleUpdated).await.unwrap();
    assert_eq!(
        Value::Object(changed.payload),
        json!({"name": "Deps", "changed": ["cron", "timezone", "template"]})
    );

    assert_eq!(
        fx.update(&s.id, json!({"enabled": false}))
            .await
            .unwrap()
            .next_run_at,
        None
    );
    fx.set_clock("2026-10-11T12:00:00.000Z");
    assert_eq!(
        fx.update(&s.id, json!({"enabled": true}))
            .await
            .unwrap()
            .next_run_at
            .as_deref(),
        Some("2026-10-12T11:00:00.000Z")
    );
    // A title change does not move the next run.
    fx.set_clock("2026-10-30T00:00:00.000Z");
    assert_eq!(
        fx.update(&s.id, json!({"title": "B"}))
            .await
            .unwrap()
            .next_run_at
            .as_deref(),
        Some("2026-10-12T11:00:00.000Z")
    );

    fx.clear();
    let before = fx.activity(50).await.len();
    fx.update(
        &s.id,
        json!({"title": "B", "cron": "0 13 * * *", "enabled": true}),
    )
    .await
    .unwrap();
    assert_eq!(fx.activity(50).await.len(), before);
    assert_eq!(fx.events(), vec![]);
}

// Ported from schedules.test.ts "upsertByName creates (needing cron and title) or updates; deleteByName lists the available names"
#[tokio::test]
async fn upsert_by_name_and_delete_by_name() {
    let fx = fx().await;
    let actor = fx.actor();
    assert!(matches!(
        fx.upsert(json!({"name": "Deps", "title": "A"}), &none())
            .await,
        Err(AwmError::InvalidInput(_))
    ));
    let (made, created) = fx
        .upsert(
            json!({"name": "Deps", "cron": "@weekly", "title": "A", "description": "Bump"}),
            &actor,
        )
        .await
        .unwrap();
    assert!(created);
    assert_eq!(
        (made.name.as_str(), made.description.as_deref()),
        ("Deps", Some("Bump"))
    );
    let (upd, created) = fx
        .upsert(json!({"name": "DEPS", "description": null}), &actor)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(
        (upd.name.as_str(), upd.description, upd.cron.as_str()),
        ("Deps", None, "@weekly")
    );
    assert_eq!(
        fx.s.delete_by_name(&fx.pid, "nope", &none())
            .await
            .unwrap_err(),
        AwmError::NotFound("Schedule not found: nope (available: Deps)".into())
    );
    assert_eq!(
        fx.s.delete_by_name(&fx.pid, "deps", &actor)
            .await
            .unwrap()
            .name,
        "Deps"
    );
    assert_eq!(fx.s.list(&fx.pid).await.unwrap(), vec![]);
    let last = fx.activity(5).await.remove(0);
    assert_eq!(last.activity_type, ActivityType::ScheduleDeleted);
    assert_eq!(Value::Object(last.payload), json!({"name": "Deps"}));
}

// Ported from schedules.test.ts "deleting the template or milestone keeps the schedule without it"
#[tokio::test]
async fn deleting_template_or_milestone_keeps_schedule() {
    let fx = fx().await;
    let tpl = fx
        .template(json!({"name": "chore", "subtasks": ["x"]}))
        .await;
    fx.milestone("m1", "Q4").await;
    let s = fx
        .create(json!({"name": "Deps", "cron": "@daily", "title": "A", "template": "chore", "milestone": "Q4"}))
        .await;
    fx.services
        .get::<TemplatesService>()
        .delete(&tpl, &none())
        .await
        .unwrap();
    fx.sql("DELETE FROM milestones WHERE id = 'm1'").await;
    let got = fx.s.must_get(&s.id).await.unwrap();
    assert_eq!(
        (
            got.template_id,
            got.template,
            got.milestone_id,
            got.milestone
        ),
        (None, None, None, None)
    );
}

// --- runs

// Ported from schedules.test.ts "runDue creates the task (dated title, description, template steps, milestone) and moves nextRunAt"
#[tokio::test]
async fn run_due_creates_task_and_moves_next_run() {
    let fx = fx().await;
    fx.template(json!({"name": "chore", "subtasks": ["Update", "Test"]}))
        .await;
    fx.milestone("m1", "Q4").await;
    let s = fx
        .create(json!({"name": "Deps", "cron": "0 9 * * 1", "timezone": "Europe/Warsaw",
            "title": "Dependency update", "description": "Bump the deps", "template": "chore", "milestone": "Q4"}))
        .await;
    // Not due yet.
    let none_yet = fx.run_due("2026-10-12T06:59:59.000Z").await;
    assert!(none_yet.created.is_empty() && none_yet.failed.is_empty());
    fx.clear();
    let r = fx.run_due("2026-10-12T07:00:20.000Z").await;
    assert!(r.failed.is_empty());
    assert_eq!(r.created.len(), 1);
    let task = fx.task(&r.created[0].task_id).await;
    assert_eq!(task["title"], "Dependency update 2026-10-12");
    assert_eq!(task["description"], "Bump the deps");
    assert_eq!(task["status"], "todo");
    assert_eq!(task["assignedAgentId"], Value::Null);
    assert_eq!(task["milestoneId"], json!(s.milestone_id));
    assert_eq!(task["blockedBy"], json!([]));
    let steps: Vec<&str> = task["subtasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["title"].as_str().unwrap())
        .collect();
    assert_eq!(steps, ["Update", "Test"]);
    let created = task["activity"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["type"] == "task.created")
        .unwrap()
        .clone();
    assert_eq!(created["agentId"], Value::Null);
    let p = &created["payload"];
    assert_eq!(p["title"], "Dependency update 2026-10-12");
    assert_eq!(p["template"], "chore");
    assert_eq!(p["milestone"], "Q4");
    assert_eq!(p["scheduleId"], json!(s.id));
    assert_eq!(p["schedule"], "Deps");
    assert_eq!(p["scheduleRun"], "auto");
    let sch = &r.created[0].schedule;
    assert_eq!(sch.last_run_at.as_deref(), Some("2026-10-12T07:00:20.000Z"));
    assert_eq!(
        sch.last_task_id.as_ref(),
        task["id"].as_str().map(str::to_string).as_ref()
    );
    assert_eq!(sch.next_run_at.as_deref(), Some("2026-10-19T07:00:00.000Z"));
    let events = fx.events();
    assert!(events.contains(&fx.changed()));
    assert!(
        events
            .iter()
            .any(|e| e.r#type == ServerEventType::TaskChanged
                && e.task_id.as_deref() == task["id"].as_str()
                && e.status == Some(awm_shared::model_a::Status::Todo))
    );
    // Already run: the same tick again creates nothing.
    assert!(
        fx.run_due("2026-10-12T07:01:00.000Z")
            .await
            .created
            .is_empty()
    );
}

// Ported from schedules.test.ts "dates the title by the scheduled run in the schedule zone, even when the tick comes after midnight"
#[tokio::test]
async fn dates_title_by_scheduled_run() {
    let fx = fx().await;
    fx.create(json!({"name": "late", "cron": "59 23 * * *", "title": "Nightly"}))
        .await;
    let r = fx.run_due("2026-10-10T00:00:30.000Z").await;
    assert_eq!(
        fx.task(&r.created[0].task_id).await["title"],
        "Nightly 2026-10-09"
    );
}

// Ported from schedules.test.ts "blocks the new task on the previous one while that is open, not once it is done or deleted"
#[tokio::test]
async fn blocks_on_open_previous_task() {
    let fx = fx().await;
    let tasks = fx.services.get::<TasksService>();
    let s = fx
        .create(json!({"name": "d", "cron": "0 9 * * *", "title": "Daily"}))
        .await;
    let first = fx.run_due("2026-10-10T09:00:00.000Z").await.created[0]
        .task_id
        .clone();
    let second = fx.run_due("2026-10-11T09:00:00.000Z").await.created[0]
        .task_id
        .clone();
    assert_eq!(fx.task(&second).await["blockedBy"], json!([first]));
    for id in [&first, &second] {
        tasks
            .update(
                id,
                serde_json::from_value(json!({"status": "done"})).unwrap(),
                &none(),
            )
            .await
            .unwrap();
    }
    let third = fx.run_due("2026-10-12T09:00:00.000Z").await.created[0]
        .task_id
        .clone();
    assert_eq!(fx.task(&third).await["blockedBy"], json!([]));
    tasks.delete(&third, &none()).await.unwrap();
    let fourth = fx.run_due("2026-10-13T09:00:00.000Z").await.created[0]
        .task_id
        .clone();
    assert_eq!(fx.task(&fourth).await["blockedBy"], json!([]));
    assert_eq!(
        fx.s.must_get(&s.id).await.unwrap().last_task_id,
        Some(fourth)
    );
}

// Ported from schedules.test.ts "after downtime creates one catch-up task and schedules the next future run (dated by the latest missed run, not replayed)"
#[tokio::test]
async fn catch_up_after_downtime() {
    let fx = fx().await;
    fx.create(json!({"name": "d", "cron": "0 9 * * *", "title": "Daily"}))
        .await;
    let r = fx.run_due("2026-10-14T12:00:00.000Z").await;
    assert_eq!(r.created.len(), 1);
    assert_eq!(
        fx.task(&r.created[0].task_id).await["title"],
        "Daily 2026-10-14"
    );
    assert_eq!(
        r.created[0].schedule.next_run_at.as_deref(),
        Some("2026-10-15T09:00:00.000Z")
    );
    assert!(
        fx.run_due("2026-10-14T12:01:00.000Z")
            .await
            .created
            .is_empty()
    );
}

// Ported from schedules.test.ts "skips disabled schedules and runs every due one, oldest first"
#[tokio::test]
async fn skips_disabled_and_runs_oldest_first() {
    let fx = fx().await;
    fx.create(json!({"name": "b", "cron": "0 9 * * *", "title": "B"}))
        .await;
    fx.create(json!({"name": "a", "cron": "0 8 * * *", "title": "A"}))
        .await;
    fx.create(json!({"name": "off", "cron": "0 7 * * *", "title": "Off", "enabled": false}))
        .await;
    assert_eq!(
        names(&fx.run_due("2026-10-10T10:00:00.000Z").await),
        ["a", "b"]
    );
}

// Ported from schedules.test.ts "runNow creates a task dated now (also while disabled) and keeps nextRunAt"
#[tokio::test]
async fn run_now_dated_now_keeps_next_run() {
    let fx = fx().await;
    let s = fx
        .create(json!({"name": "w", "cron": "@weekly", "title": "Weekly", "enabled": false}))
        .await;
    let r1 = fx.s.run_now(&s.id, &fx.actor()).await.unwrap();
    let t1 = fx.task(&r1.task_id).await;
    assert_eq!(t1["title"], "Weekly 2026-10-09");
    let created = t1["activity"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["type"] == "task.created")
        .unwrap()
        .clone();
    assert_eq!(created["agentName"], "alice");
    assert_eq!(created["payload"]["scheduleId"], json!(s.id));
    assert_eq!(created["payload"]["scheduleRun"], "manual");
    assert_eq!(
        r1.schedule.last_run_at.as_deref(),
        Some("2026-10-09T10:00:00.000Z")
    );
    assert_eq!(
        r1.schedule.last_task_id.as_deref(),
        Some(r1.task_id.as_str())
    );
    assert_eq!(r1.schedule.next_run_at, None);
    let r2 = fx.s.run_now(&s.id, &none()).await.unwrap();
    assert_eq!(fx.task(&r2.task_id).await["blockedBy"], json!([r1.task_id]));
    assert!(matches!(
        fx.s.run_now("nope", &none()).await,
        Err(AwmError::NotFound(_))
    ));
    // run_now_by_name: the same by name, NotFound listing the names for an unknown one.
    let r3 = fx.s.run_now_by_name(&fx.pid, "W", &none()).await.unwrap();
    assert_eq!(r3.schedule.last_task_id, Some(r3.task_id));
    assert_eq!(
        fx.s.run_now_by_name(&fx.pid, "x", &none())
            .await
            .unwrap_err(),
        AwmError::NotFound("Schedule not found: x (available: w)".into())
    );
}

// Ported from schedules.test.ts "a failing schedule is reported and the others still run"
#[tokio::test]
async fn failing_schedule_reported_others_run() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let fx = fx().await;
    fx.create(json!({"name": "a", "cron": "0 8 * * *", "title": "A"}))
        .await;
    let b = fx
        .create(json!({"name": "b", "cron": "0 9 * * *", "title": "B"}))
        .await;
    fx.fail_tasks("B ").await;
    let r = fx.run_due("2026-10-10T10:00:00.000Z").await;
    assert_eq!(names(&r), ["a"]);
    assert_eq!(r.failed.len(), 1);
    assert_eq!(
        (r.failed[0].schedule_id.as_str(), r.failed[0].name.as_str()),
        (b.id.as_str(), "b")
    );
    // Rolled back: still due, with the failure recorded.
    let got = fx.s.must_get(&b.id).await.unwrap();
    assert_eq!(got.last_run_at, None);
    assert_eq!(got.next_run_at.as_deref(), Some("2026-10-10T09:00:00.000Z"));
    assert_eq!(got.consecutive_failures, 1);
    assert_eq!(got.last_error.as_deref(), Some("boom"));
    assert_eq!(
        got.last_failed_at.as_deref(),
        Some("2026-10-10T10:00:00.000Z")
    );
}

// Ported from schedules.test.ts "retries a failing schedule after a doubling backoff, resets on success, and disables it after 10 failures in a row"
#[tokio::test]
async fn retries_with_backoff_resets_and_disables() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let fx = fx().await;
    let s = fx
        .create(json!({"name": "b", "cron": "*/5 * * * *", "title": "B"}))
        .await;
    fx.fail_tasks("B ").await;
    let mut t = at("2026-10-10T10:00:00.000Z").timestamp_millis();
    macro_rules! tick {
        ($ms:expr) => {{
            t += $ms;
            fx.s.run_due(DateTime::from_timestamp_millis(t))
                .await
                .unwrap()
        }};
    }
    let quiet = |r: &RunDueResult| r.created.is_empty() && r.failed.is_empty();
    let f = tick!(0).failed;
    assert_eq!((f[0].failures, f[0].disabled), (1, false));
    // Backoff 1 min: nothing before it, the retry after it.
    assert!(quiet(&tick!(59_000)));
    assert_eq!(tick!(1_000).failed[0].failures, 2);
    // 2 min, then 4 min.
    assert!(quiet(&tick!(119_000)));
    assert_eq!(tick!(1_000).failed[0].failures, 3);
    assert_eq!(tick!(4 * 60_000).failed[0].failures, 4);
    // A success resets the count.
    fx.heal_tasks().await;
    assert_eq!(tick!(8 * 60_000).created.len(), 1);
    let got = fx.s.must_get(&s.id).await.unwrap();
    assert_eq!(
        (got.consecutive_failures, got.last_error, got.last_failed_at),
        (0, None, None)
    );

    fx.fail_tasks("B ").await;
    fx.clear();
    for i in 1..=10 {
        let last = tick!(60 * 60_000).failed.remove(0);
        assert_eq!((last.failures, last.disabled), (i, i == 10));
    }
    let got = fx.s.must_get(&s.id).await.unwrap();
    assert!(!got.enabled);
    assert_eq!(got.next_run_at, None);
    assert_eq!(got.consecutive_failures, 10);
    assert_eq!(got.last_error.as_deref(), Some("boom"));
    let act = fx
        .activity_of(ActivityType::ScheduleDisabled)
        .await
        .unwrap();
    assert_eq!((act.agent_id, act.task_id), (None, None));
    assert_eq!(
        Value::Object(act.payload),
        json!({"name": "b", "failures": 10, "error": "boom"})
    );
    assert!(fx.events().contains(&fx.changed()));
    assert!(quiet(&tick!(60 * 60_000)));

    // Re-enabling starts afresh.
    fx.heal_tasks().await;
    let re = fx.update(&s.id, json!({"enabled": true})).await.unwrap();
    assert!(re.enabled);
    assert_eq!((re.consecutive_failures, re.last_error), (0, None));
}

// Ported from schedules.test.ts "copies the schedule labels (live ones, by id) onto each task, together with the template labels"
#[tokio::test]
async fn copies_live_labels_with_template_labels() {
    let fx = fx().await;
    fx.label("l-chore", "chore").await;
    fx.label("l-bug", "bug").await;
    fx.label("l-tpl", "tpl").await;
    fx.template(json!({"name": "steps", "subtasks": ["x"], "labels": ["tpl"]}))
        .await;
    let s = fx
        .s
        .create(
            &fx.pid,
            ci(json!({"name": "d", "cron": "0 9 * * *", "title": "Daily", "template": "steps", "labels": ["CHORE", "bug"]})),
            &fx.actor(),
        )
        .await
        .unwrap();
    assert_eq!(s.labels, ["chore", "bug"]);
    let r = fx.run_due("2026-10-10T09:00:00.000Z").await;
    assert_eq!(
        labels_of(&fx.task(&r.created[0].task_id).await),
        ["bug", "chore", "tpl"]
    );
    // A rename shows through; a deleted label is skipped.
    fx.sql("UPDATE labels SET name = 'defect' WHERE id = 'l-bug'")
        .await;
    assert_eq!(
        fx.s.must_get(&s.id).await.unwrap().labels,
        ["chore", "defect"]
    );
    fx.sql("DELETE FROM labels WHERE id = 'l-bug'").await;
    assert_eq!(fx.s.must_get(&s.id).await.unwrap().labels, ["chore"]);
    let r2 = fx.s.run_now(&s.id, &none()).await.unwrap();
    assert_eq!(labels_of(&fx.task(&r2.task_id).await), ["chore", "tpl"]);
}

// --- labels and time zones

// Ported from schedules.test.ts "labels are set on create / update / upsert as a set; unknown names are NotFound; a no-op writes nothing"
#[tokio::test]
async fn labels_as_a_set() {
    let fx = fx().await;
    fx.label("l1", "chore").await;
    fx.label("l2", "ops").await;
    assert_eq!(
        fx.try_create(json!({"name": "x", "cron": "@daily", "title": "A", "labels": ["nope"]}))
            .await
            .unwrap_err(),
        AwmError::NotFound("Label not found: nope (available: chore, ops)".into())
    );
    let s = fx
        .create(json!({"name": "d", "cron": "@daily", "title": "A"}))
        .await;
    assert!(s.labels.is_empty());
    let u =
        fx.s.update(&s.id, ui(json!({"labels": ["ops", "chore"]})), &fx.actor())
            .await
            .unwrap();
    assert_eq!(u.labels, ["ops", "chore"]);
    let last = fx.activity(1).await.remove(0);
    assert_eq!(last.activity_type, ActivityType::ScheduleUpdated);
    assert_eq!(
        Value::Object(last.payload),
        json!({"name": "d", "changed": ["labels"]})
    );
    let before = fx.activity(50).await.len();
    fx.update(&s.id, json!({"labels": ["CHORE", "ops"]}))
        .await
        .unwrap();
    assert_eq!(fx.activity(50).await.len(), before);
    assert!(
        fx.upsert(json!({"name": "D", "labels": []}), &none())
            .await
            .unwrap()
            .0
            .labels
            .is_empty()
    );
    assert_eq!(
        fx.upsert(
            json!({"name": "new", "cron": "@daily", "title": "N", "labels": ["ops"]}),
            &none()
        )
        .await
        .unwrap()
        .0
        .labels,
        ["ops"]
    );
}

// Ported from schedules.test.ts "stores the canonical time zone name"
#[tokio::test]
async fn stores_canonical_time_zone() {
    let fx = fx().await;
    let s = fx
        .create(
            json!({"name": "d", "cron": "0 9 * * *", "title": "A", "timezone": "europe/warsaw"}),
        )
        .await;
    assert_eq!(s.timezone, "Europe/Warsaw");
    assert_eq!(
        fx.update(&s.id, json!({"timezone": "america/new_york"}))
            .await
            .unwrap()
            .timezone,
        "America/New_York"
    );
    // The same zone in another spelling is no change.
    let before = fx.activity(50).await.len();
    fx.update(&s.id, json!({"timezone": "AMERICA/NEW_YORK"}))
        .await
        .unwrap();
    assert_eq!(fx.activity(50).await.len(), before);
}

// Ported from schedules.test.ts "rejects schedule + template labels over the per-task max on create and on update (template or labels)"
#[tokio::test]
async fn rejects_label_union_over_max() {
    let fx = fx().await;
    let names: Vec<String> = (0..12).map(|i| format!("l{i}")).collect();
    for n in &names {
        fx.label(&format!("id-{n}"), n).await;
    }
    fx.template(json!({"name": "tpl", "subtasks": ["x"], "labels": names[0..5]}))
        .await;
    fx.template(json!({"name": "other", "subtasks": ["x"], "labels": names[8..12]}))
        .await;
    let msg = AwmError::Conflict("Too many labels (max 10) including the template's".into());
    // 6 own + 5 template = 11 distinct.
    let too_many = json!({"name": "x", "cron": "@daily", "title": "A", "template": "tpl", "labels": names[5..11]});
    assert_eq!(fx.try_create(too_many).await.unwrap_err(), msg);
    // Overlap is counted once: 10 own (incl. the template's 5) + the template's = 10 distinct.
    let s = fx
        .create(json!({"name": "ok", "cron": "@daily", "title": "A", "template": "tpl", "labels": names[0..10]}))
        .await;
    assert_eq!(s.labels.len(), 10);
    // Switching to a template whose labels push the union over the max.
    assert_eq!(
        fx.update(&s.id, json!({"template": "other"}))
            .await
            .unwrap_err(),
        msg
    );
    assert_eq!(
        fx.s.must_get(&s.id).await.unwrap().template.as_deref(),
        Some("tpl")
    );
    // Growing the own set.
    let t = fx
        .create(json!({"name": "t", "cron": "@daily", "title": "A", "template": "tpl"}))
        .await;
    assert_eq!(
        fx.update(&t.id, json!({"labels": names[5..11]}))
            .await
            .unwrap_err(),
        msg
    );
    assert_eq!(
        fx.update(&t.id, json!({"labels": names[5..10]}))
            .await
            .unwrap()
            .labels
            .len(),
        5
    );
    // Dropping the template makes room.
    assert_eq!(
        fx.update(&t.id, json!({"template": null, "labels": names[0..10]}))
            .await
            .unwrap()
            .labels
            .len(),
        10
    );
}

// Ported from schedules.test.ts "an edit to template, labels, milestone, cron or time zone resets the failure bookkeeping; other edits keep it"
#[tokio::test]
async fn edits_that_reset_failures() {
    let fx = fx().await;
    fx.label("l1", "ops").await;
    fx.template(json!({"name": "tpl", "subtasks": ["x"]})).await;
    fx.milestone("m1", "Q4").await;
    let s = fx
        .create(json!({"name": "b", "cron": "0 9 * * *", "title": "B"}))
        .await;
    let fail = format!(
        "UPDATE schedules SET consecutive_failures = 3, last_error = 'boom', last_failed_at = '2026-10-09T09:00:00.000Z' WHERE id = '{}'",
        s.id
    );
    fx.sql(&fail).await;
    let kept = fx
        .update(&s.id, json!({"title": "B2", "description": "d"}))
        .await
        .unwrap();
    assert_eq!(
        (kept.consecutive_failures, kept.last_error.as_deref()),
        (3, Some("boom"))
    );
    for patch in [
        json!({"template": "tpl"}),
        json!({"labels": ["ops"]}),
        json!({"milestone": "Q4"}),
        json!({"cron": "0 10 * * *"}),
        json!({"timezone": "Europe/Warsaw"}),
    ] {
        fx.sql(&fail).await;
        let got = fx.update(&s.id, patch.clone()).await.unwrap();
        assert_eq!(
            (got.consecutive_failures, got.last_error, got.last_failed_at),
            (0, None, None),
            "{patch}"
        );
    }
}

// --- cron-due helpers (instants from the Node `nextCronRun` / `latestRunUpTo`)

#[test]
fn next_cron_run_iso_matches_node() {
    let cases = [
        (
            "0 9 * * 1",
            "2026-10-09T10:00:00.000Z",
            "Europe/Warsaw",
            Some("2026-10-12T07:00:00.000Z"),
        ),
        // DST gap (02:30 does not exist on 2026-03-29 in Warsaw) and overlap (2026-10-25).
        (
            "30 2 * * *",
            "2026-03-28T12:00:00.000Z",
            "Europe/Warsaw",
            Some("2026-03-29T01:30:00.000Z"),
        ),
        (
            "30 2 * * *",
            "2026-10-24T12:00:00.000Z",
            "Europe/Warsaw",
            Some("2026-10-25T00:30:00.000Z"),
        ),
        (
            "0 1 * * *",
            "2026-10-31T12:00:00.000Z",
            "America/New_York",
            Some("2026-11-01T05:00:00.000Z"),
        ),
        (
            "0 9 * * *",
            "2026-03-07T20:00:00.000Z",
            "America/New_York",
            Some("2026-03-08T13:00:00.000Z"),
        ),
        (
            "0 0 29 2 *",
            "2026-10-09T10:00:00.000Z",
            "UTC",
            Some("2028-02-29T00:00:00.000Z"),
        ),
        (
            "0 12 * * *",
            "2026-10-09T10:00:00.000Z",
            "Asia/Kolkata",
            Some("2026-10-10T06:30:00.000Z"),
        ),
        (
            "@weekly",
            "2026-10-09T10:00:00.000Z",
            "Australia/Sydney",
            Some("2026-10-10T13:00:00.000Z"),
        ),
        (
            "*/15 * * * *",
            "2026-10-09T10:07:00.000Z",
            "Asia/Kathmandu",
            Some("2026-10-09T10:15:00.000Z"),
        ),
    ];
    for (cron, from, tz, want) in cases {
        assert_eq!(
            next_cron_run_iso(cron, at(from).timestamp_millis(), tz)
                .unwrap()
                .as_deref(),
            want,
            "{cron} {from} {tz}"
        );
    }
    assert_eq!(
        zoned_date(
            at("2026-10-09T22:30:00.000Z").timestamp_millis(),
            "Europe/Warsaw"
        )
        .as_deref(),
        Some("2026-10-10")
    );
    assert_eq!(
        zoned_date(
            at("2026-10-09T03:00:00.000Z").timestamp_millis(),
            "America/Los_Angeles"
        )
        .as_deref(),
        Some("2026-10-08")
    );
}

#[test]
fn latest_run_up_to_matches_node() {
    let ms = |s: &str| at(s).timestamp_millis();
    let iso = |m: i64| crate::services::cron_due::iso_ms(m);
    assert_eq!(
        iso(latest_run_up_to(
            "30 2 * * *",
            "Europe/Warsaw",
            "2026-03-28T01:30:00.000Z",
            ms("2026-03-30T12:00:00.000Z")
        )),
        "2026-03-30T00:30:00.000Z"
    );
    assert_eq!(
        iso(latest_run_up_to(
            "0 9 * * 1",
            "Europe/Warsaw",
            "2026-10-12T07:00:00.000Z",
            ms("2026-11-03T00:00:00.000Z")
        )),
        "2026-11-02T08:00:00.000Z"
    );
    // The walk stops after CATCH_UP_STEPS occurrences.
    assert_eq!(CATCH_UP_STEPS, 20_000);
    assert_eq!(
        iso(latest_run_up_to(
            "* * * * *",
            "UTC",
            "2026-01-01T00:00:00.000Z",
            ms("2026-12-01T00:00:00.000Z")
        )),
        "2026-01-14T21:20:00.000Z"
    );
}

#[test]
fn retry_delay_doubles_up_to_an_hour() {
    let d: Vec<i64> = [1, 2, 3, 4, 6, 7, 10, 100]
        .iter()
        .map(|n| schedule_retry_delay_ms(*n))
        .collect();
    assert_eq!(
        d,
        [
            60_000, 120_000, 240_000, 480_000, 1_920_000, 3_600_000, 3_600_000, 3_600_000
        ]
    );
}

// --- schedule cases of tasks.template-merge.test.ts

// Ported from tasks.template-merge.test.ts "a schedule run inherits the template's fields; the schedule's description still wins"
#[tokio::test]
async fn run_inherits_template_fields() {
    let fx = fx().await;
    let actor = fx.actor();
    fx.template(json!({"name": "bug", "subtasks": ["Reproduce", "Fix"], "taskDescription": "## Repro steps",
        "criteria": ["Regression test added", "Changelog updated"], "priority": "p1", "estimate": "M"}))
        .await;
    fx.s.create(
        &fx.pid,
        ci(json!({"name": "Weekly", "cron": "@daily", "title": "Triage", "template": "bug"})),
        &actor,
    )
    .await
    .unwrap();
    let run =
        fx.s.run_now_by_name(&fx.pid, "Weekly", &actor)
            .await
            .unwrap();
    let t = fx.task(&run.task_id).await;
    assert_eq!(
        (&t["description"], &t["priority"], &t["estimate"]),
        (&json!("## Repro steps"), &json!("p1"), &json!("M"))
    );
    let texts: Vec<&str> = t["criteria"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["text"].as_str().unwrap())
        .collect();
    assert_eq!(texts, ["Regression test added", "Changelog updated"]);
    fx.s.create(
        &fx.pid,
        ci(json!({"name": "Own", "cron": "@daily", "title": "Own", "description": "Schedule text", "template": "bug"})),
        &actor,
    )
    .await
    .unwrap();
    let own = fx.s.run_now_by_name(&fx.pid, "Own", &actor).await.unwrap();
    assert_eq!(fx.task(&own.task_id).await["description"], "Schedule text");
}

// Ported from tasks.template-merge.test.ts "a schedule on a template with a required param records the failure like other run errors"
#[tokio::test]
async fn required_template_param_fails_the_run() {
    let fx = fx().await;
    fx.template(json!({"name": "release", "subtasks": [{"title": "Tag {{version}} on {{ branch }}", "model": "opus"}, "Publish {{version}}"],
        "taskDescription": "Ship {{version}}", "criteria": ["Changelog lists {{version}}"],
        "params": [{"name": "version", "description": "Release version", "required": true}, {"name": "branch", "default": "main", "required": false}],
        "verification": ["{{version}} on the board", "Health ok"]}))
        .await;
    let s = fx
        .create(json!({"name": "rel", "cron": "0 8 * * *", "title": "R", "template": "release"}))
        .await;
    let r = fx.run_due("2026-10-10T10:00:00.000Z").await;
    assert!(r.created.is_empty());
    assert_eq!(r.failed.len(), 1);
    assert_eq!(r.failed[0].schedule_id, s.id);
    let got = fx.s.must_get(&s.id).await.unwrap();
    assert_eq!(got.consecutive_failures, 1);
    assert!(
        got.last_error
            .unwrap()
            .contains("missing required parameter(s): version")
    );
    // The claim was put back: still due at its original time.
    assert_eq!(got.next_run_at.as_deref(), Some("2026-10-10T08:00:00.000Z"));
}
