//! Ported from `checks.test.ts` ("checks service", "DoD auto-confirm from reported checks"); the REST case belongs to
//! the route ticket (its service-level part is covered by `list` / `list_flaky` here).

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::projects::UpdateOpts;
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    svc: Arc<ChecksService>,
    services: Arc<Services>,
    ctx: ServiceContext,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<ChecksService>(),
        services,
        ctx,
        events,
    }
}

fn input(v: Value) -> ReportCheckInput {
    serde_json::from_value(v).unwrap()
}

fn vitest_run(over: Value) -> ReportCheckInput {
    let mut v = json!({
        "kind": "test", "status": "failed",
        "command": "pnpm --filter @awm/server exec vitest related --run src/x.ts",
        "durationMs": 1234, "total": 10,
        "failures": [{"file": "src/a.test.ts", "name": "a > breaks", "message": "expected 1 to be 2"}],
        "retriedPass": [{"file": "src/b.test.ts", "name": "b > timing"}, {"file": "src/b.test.ts", "name": "b > timing"}],
    });
    v.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    input(v)
}

impl Fx {
    async fn setup(&self) -> (Agent, Project, TaskDetail) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        let t = self.task(&r.project.id, "T", json!([{"title": "S"}])).await;
        self.events.lock().unwrap().clear();
        (r.agent, r.project, t)
    }

    async fn task(&self, project_id: &str, title: &str, subtasks: Value) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(
                    json!({"projectId": project_id, "title": title, "subtasks": subtasks}),
                )
                .unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn count(&self, table: &str) -> i64 {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
            "SELECT COUNT(*) FROM {table}"
        )))
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }
}

// Ported from checks.test.ts "stores a reported vitest run with failures and retried passes, records the activity and
// emits task.changed"
#[tokio::test]
async fn stores_a_reported_run_records_the_activity_and_emits_task_changed() {
    let f = fx().await;
    let (agent, project, task) = f.setup().await;
    let sub = task.subtasks[0].id.clone();
    let actor = Actor::agent(&agent.id);
    let res = f
        .svc
        .report(&task.task.id, vitest_run(json!({"subtaskId": sub})), &actor)
        .await
        .unwrap();
    let c = &res.check;
    assert_eq!(c.task_id, task.task.id);
    assert_eq!(c.subtask_id.as_deref(), Some(sub.as_str()));
    assert_eq!(c.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(
        (enum_str!(c.kind), enum_str!(c.status)),
        ("test".into(), "failed".into())
    );
    assert_eq!((c.duration_ms, c.total), (Some(1234), Some(10)));
    assert_eq!(c.failures.len(), 1);
    assert_eq!(c.failures[0].name, "a > breaks");
    assert_eq!(c.retried_pass.len(), 2);
    // The duplicate retried pass counts once.
    let flaky: Vec<_> = res
        .flaky
        .iter()
        .map(|x| {
            (
                x.file.as_str(),
                x.name.as_str(),
                x.count,
                x.task_ids.clone(),
            )
        })
        .collect();
    assert_eq!(
        flaky,
        vec![("src/b.test.ts", "b > timing", 1, vec![task.task.id.clone()])]
    );
    let listed = f.svc.list(&task.task.id).await.unwrap();
    assert_eq!(
        listed.iter().map(|x| x.id.clone()).collect::<Vec<_>>(),
        vec![c.id.clone()]
    );
    // The stored row text: JSON.stringify of the input arrays.
    let (failures, retried): (String, String) =
        awm_db::query_as("SELECT failures, retried_pass FROM task_checks WHERE id = ?")
            .bind(&c.id)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(
        failures,
        r#"[{"file":"src/a.test.ts","name":"a > breaks","message":"expected 1 to be 2"}]"#
    );
    assert_eq!(
        retried,
        r#"[{"file":"src/b.test.ts","name":"b > timing"},{"file":"src/b.test.ts","name":"b > timing"}]"#
    );
    let acts = f
        .services
        .get::<ActivityService>()
        .list_for_task(&task.task.id, 10, None)
        .await
        .unwrap();
    let act = acts
        .iter()
        .find(|a| a.activity_type == ActivityType::TaskCheckReported)
        .unwrap();
    assert_eq!(act.subtask_id.as_deref(), Some(sub.as_str()));
    assert_eq!(
        serde_json::to_string(&act.payload).unwrap(),
        format!(
            r#"{{"checkId":"{}","kind":"test","status":"failed","failures":1,"retriedPass":2,"subtaskId":"{sub}"}}"#,
            c.id
        )
    );
    let mut want = ServerEvent::new(ServerEventType::TaskChanged, &project.id);
    want.task_id = Some(task.task.id.clone());
    want.status = Some(task.task.status);
    assert!(f.events.lock().unwrap().contains(&want));
}

// Ported from checks.test.ts "a retried pass increments the flaky_tests entry; taskIds are de-duplicated; list is by
// count"
#[tokio::test]
async fn a_retried_pass_increments_the_flaky_entry_and_task_ids_are_deduplicated() {
    let f = fx().await;
    let (agent, project, task) = f.setup().await;
    let actor = Actor::agent(&agent.id);
    let other = f.task(&project.id, "U", json!([])).await;
    let pass = |passes: Value| {
        input(
            json!({"kind": "test", "status": "passed", "command": "vitest", "retriedPass": passes}),
        )
    };
    let (t, o) = (task.task.id.clone(), other.task.id.clone());
    let one = json!([{"file": "f.ts", "name": "x"}]);
    f.svc.report(&t, pass(one.clone()), &actor).await.unwrap();
    f.svc.report(&t, pass(one), &actor).await.unwrap();
    let res = f
        .svc
        .report(
            &o,
            pass(json!([{"file": "f.ts", "name": "x"}, {"file": "g.ts", "name": "y"}])),
            &actor,
        )
        .await
        .unwrap();
    let x = res.flaky.iter().find(|x| x.name == "x").unwrap();
    assert_eq!(x.count, 3);
    assert_eq!(x.task_ids, vec![t.clone(), o.clone()]);
    assert!(x.first_seen <= x.last_seen);
    let by_count: Vec<_> = f
        .svc
        .list_flaky(&project.id, None)
        .await
        .unwrap()
        .into_iter()
        .map(|x| (x.name, x.count))
        .collect();
    assert_eq!(by_count, vec![("x".to_string(), 3), ("y".to_string(), 1)]);
    assert_eq!(
        f.svc.list_flaky(&project.id, Some(1)).await.unwrap().len(),
        1
    );
    // limit is clamped to at least 1
    assert_eq!(
        f.svc.list_flaky(&project.id, Some(0)).await.unwrap().len(),
        1
    );
    assert_eq!(f.svc.list(&t).await.unwrap().len(), 2);
    let err = f.svc.list_flaky("nope", None).await.unwrap_err();
    assert!(matches!(err, AwmError::NotFound(..)));
}

// Ported from checks.test.ts "rejects a subtask of another task, an unknown task and a deleted task without writing
// anything"
#[tokio::test]
async fn rejects_a_foreign_subtask_an_unknown_and_a_deleted_task_without_writing() {
    let f = fx().await;
    let (agent, project, task) = f.setup().await;
    let actor = Actor::agent(&agent.id);
    let other = f.task(&project.id, "U", json!([{"title": "S2"}])).await;
    let i = |extra: Value| {
        let mut v = json!({"kind": "lint", "status": "passed", "command": "pnpm lint",
            "retriedPass": [{"file": "f", "name": "n"}]});
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        input(v)
    };
    let id = task.task.id.clone();
    let foreign = f
        .svc
        .report(&id, i(json!({"subtaskId": other.subtasks[0].id})), &actor)
        .await
        .unwrap_err();
    assert!(matches!(foreign, AwmError::NotFound(..)));
    assert!(matches!(
        f.svc
            .report("nope", i(json!({})), &actor)
            .await
            .unwrap_err(),
        AwmError::NotFound(..)
    ));
    f.services
        .get::<TasksService>()
        .delete(&id, &actor)
        .await
        .unwrap();
    let gone = f.svc.report(&id, i(json!({})), &actor).await.unwrap_err();
    assert_eq!(
        gone.to_string(),
        format!("Task not found: {id} (deleted; restore_task to undo)")
    );
    assert!(matches!(
        f.svc.list(&id).await.unwrap_err(),
        AwmError::NotFound(..)
    ));
    assert_eq!(f.count("task_checks").await, 0);
    assert!(
        f.svc
            .list_flaky(&project.id, None)
            .await
            .unwrap()
            .is_empty()
    );
}

// A check from an unknown agent id is stored without an agent (`agents.get` is null).
#[tokio::test]
async fn an_unknown_actor_agent_is_stored_as_null() {
    let f = fx().await;
    let (_, _, task) = f.setup().await;
    let res = f
        .svc
        .report(
            &task.task.id,
            input(json!({"kind": "check", "status": "passed", "command": "x"})),
            &Actor::agent("ghost"),
        )
        .await
        .unwrap();
    assert_eq!(res.check.agent_id, None);
}

async fn dod_setup(f: &Fx) -> (Agent, Project, TaskDetail, String, String) {
    let (agent, project, task) = f.setup().await;
    let p = f
        .services
        .get::<ProjectsService>()
        .update(
            &project.id,
            serde_json::from_value(
                json!({"definitionOfDone": ["Typecheck and related tests green", "Docs updated"]}),
            )
            .unwrap(),
            &Actor::default(),
            UpdateOpts::default(),
        )
        .await
        .unwrap();
    let (green, docs) = (
        p.definition_of_done[0].id.clone(),
        p.definition_of_done[1].id.clone(),
    );
    (agent, p, task, green, docs)
}

async fn report_kind(f: &Fx, task: &str, kind: &str, status: &str, actor: &Actor) {
    f.svc
        .report(
            task,
            input(json!({"kind": kind, "status": status, "command": kind})),
            actor,
        )
        .await
        .unwrap();
}

async fn done(f: &Fx, task: &str, v: Value, actor: &Actor) -> Value {
    let d = f
        .services
        .get::<TasksService>()
        .update(task, serde_json::from_value(v).unwrap(), actor)
        .await
        .unwrap();
    serde_json::to_value(d).unwrap()
}

fn confirmed_ids(detail: &Value) -> Vec<String> {
    let mut v: Vec<String> = detail["dodCheck"]["items"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|i| i["confirmed"] == json!(true))
                .map(|i| i["id"].as_str().unwrap().to_string())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

async fn status_changed_payload(f: &Fx, task: &str) -> Map<String, Value> {
    f.services
        .get::<ActivityService>()
        .list_for_task(task, 20, None)
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.activity_type == ActivityType::TaskStatusChanged)
        .unwrap()
        .payload
}

// Ported from checks.test.ts "confirms the tests-green item when the newest test and typecheck checks passed"
#[tokio::test]
async fn confirms_the_tests_green_item_when_the_newest_checks_passed() {
    let f = fx().await;
    let (agent, _, task, green, docs) = dod_setup(&f).await;
    let actor = Actor::agent(&agent.id);
    let id = task.task.id.clone();
    report_kind(&f, &id, "test", "failed", &actor).await;
    report_kind(&f, &id, "test", "passed", &actor).await;
    report_kind(&f, &id, "typecheck", "passed", &actor).await;
    let detail = done(
        &f,
        &id,
        json!({"status": "done", "dodConfirmed": [docs]}),
        &actor,
    )
    .await;
    let mut want = vec![green.clone(), docs.clone()];
    want.sort();
    assert_eq!(confirmed_ids(&detail), want);
    assert_eq!(
        status_changed_payload(&f, &id).await["dodAutoConfirmed"],
        json!([green])
    );
}

// Ported from checks.test.ts "never confirms when a check is missing or the newest one failed"
#[tokio::test]
async fn never_confirms_when_a_check_is_missing_or_the_newest_one_failed() {
    let f = fx().await;
    let (agent, project, _, green, _) = dod_setup(&f).await;
    let actor = Actor::agent(&agent.id);
    let missing = f
        .task(&project.id, "missing typecheck", json!([]))
        .await
        .task
        .id;
    report_kind(&f, &missing, "test", "passed", &actor).await;
    let d = done(&f, &missing, json!({"status": "done"}), &actor).await;
    assert!(confirmed_ids(&d).is_empty());

    let failed = f.task(&project.id, "failed test", json!([])).await.task.id;
    report_kind(&f, &failed, "test", "passed", &actor).await;
    report_kind(&f, &failed, "typecheck", "passed", &actor).await;
    report_kind(&f, &failed, "test", "failed", &actor).await;
    let d = done(&f, &failed, json!({"status": "done"}), &actor).await;
    assert!(!confirmed_ids(&d).contains(&green));
    assert!(
        !status_changed_payload(&f, &failed)
            .await
            .contains_key("dodAutoConfirmed")
    );
}

#[tokio::test]
async fn auto_confirmable_dod_ids_needs_a_matching_item_and_both_checks() {
    let f = fx().await;
    let (agent, _, task) = f.setup().await;
    let actor = Actor::agent(&agent.id);
    let id = task.task.id.clone();
    let items = vec![
        (
            "a".to_string(),
            "Typecheck and related tests green".to_string(),
        ),
        ("b".to_string(), "Docs".to_string()),
    ];
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert!(
        auto_confirmable_dod_ids(&mut c, &id, &items)
            .await
            .unwrap()
            .is_empty()
    );
    drop(c);
    report_kind(&f, &id, "test", "passed", &actor).await;
    report_kind(&f, &id, "typecheck", "passed", &actor).await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert_eq!(
        auto_confirmable_dod_ids(&mut c, &id, &items).await.unwrap(),
        vec!["a".to_string()]
    );
    assert!(
        auto_confirmable_dod_ids(&mut c, &id, &items[1..])
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        latest_check_status(&mut c, &id, "lint").await.unwrap(),
        None
    );
    assert!(is_tests_green_item("Tests and TYPECHECK are green"));
    assert!(!is_tests_green_item("Typecheck\nand tests green"));
}
