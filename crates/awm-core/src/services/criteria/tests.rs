//! Ported cases of `criteria.test.ts` ("criteria service"). Left out (other services / layers): the REST block (route
//! ticket), the `requireCriteria` gate (tasks / projects service), `criteriaCounts` of the list (tasks list), and
//! create / createMany / clone with criteria (tasks service; their tests live in `tasks/tests.rs`).

use super::*;
use crate::events::EventBus;
use crate::services::activity::ActivityService;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::tasks::{CreateOpts, GetTaskOptions};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<CriteriaService>,
    tasks: Arc<TasksService>,
    services: Arc<Services>,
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
        svc: services.get::<CriteriaService>(),
        tasks: services.get::<TasksService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn add_in(texts: &[&str]) -> AddCriteriaInput {
    AddCriteriaInput {
        texts: texts.iter().map(|t| t.to_string()).collect(),
    }
}

fn mv(before: Option<&str>) -> MoveCriterionInput {
    serde_json::from_value(json!({"beforeId": before})).unwrap()
}

fn done(v: bool) -> UpdateCriterionInput {
    UpdateCriterionInput {
        text: None,
        done: Some(v),
    }
}

fn text(t: &str) -> UpdateCriterionInput {
    UpdateCriterionInput {
        text: Some(t.into()),
        done: None,
    }
}

impl Fx {
    /// `setup()`: an agent, a project and a task `T` (events cleared).
    async fn setup(&self) -> (Agent, Project, TaskDetail, Actor) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        let t = self.create(&r.project.id, "T").await;
        self.events.lock().unwrap().clear();
        let actor = Actor::agent(&r.agent.id);
        (r.agent, r.project, t, actor)
    }

    async fn create(&self, project_id: &str, title: &str) -> TaskDetail {
        self.tasks
            .create(
                serde_json::from_value(json!({"projectId": project_id, "title": title})).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn status_done(&self, id: &str, actor: &Actor) {
        self.tasks
            .update(
                id,
                serde_json::from_value(json!({"status": "done"})).unwrap(),
                actor,
            )
            .await
            .unwrap();
    }

    async fn detail(&self, id: &str) -> TaskDetail {
        self.tasks
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }

    /// `criterionActivity`: `[type, payload]` of the criterion rows, oldest first.
    async fn activity(&self, task_id: &str) -> Vec<(String, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 50, None)
            .await
            .unwrap()
            .into_iter()
            .rev()
            .map(|a| {
                (
                    serde_json::to_value(a.activity_type)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                    Value::Object(a.payload.into_iter().collect()),
                )
            })
            .filter(|(t, _)| t.starts_with("criterion."))
            .collect()
    }

    async fn activity_count(&self, task_id: &str) -> usize {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 50, None)
            .await
            .unwrap()
            .len()
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn task_updated_at(&self, id: &str) -> String {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
            "SELECT updated_at FROM tasks WHERE id = '{id}'"
        )))
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn order(&self, task_id: &str) -> String {
        self.svc
            .list_of(task_id)
            .await
            .unwrap()
            .iter()
            .map(|c| c.text.as_str())
            .collect()
    }

    fn task_changed(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::TaskChanged)
            .cloned()
            .collect()
    }
}

fn task_event(project: &str, task: &str, status: awm_shared::model_a::Status) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project);
    e.task_id = Some(task.into());
    e.status = Some(status);
    e
}

const OLD: &str = "2000-01-01T00:00:00.000Z";

// Ported from criteria.test.ts "adds unticked criteria in order, records one row each, bumps the task and emits task.changed"
#[tokio::test]
async fn adds_unticked_in_order_records_rows_bumps_and_emits() {
    let f = fx().await;
    let (_, p, t, actor) = f.setup().await;
    f.sql(&format!(
        "UPDATE tasks SET updated_at = '{OLD}' WHERE id = '{}'",
        t.task.id
    ))
    .await;
    let created = f
        .svc
        .add(
            &t.task.id,
            add_in(&["Export works", "Docs updated"]),
            &actor,
        )
        .await
        .unwrap();
    let got: Vec<_> = created
        .iter()
        .map(|c| (c.text.as_str(), c.done, c.position))
        .collect();
    assert_eq!(
        got,
        [("Export works", false, 1), ("Docs updated", false, 2)]
    );
    let more = f
        .svc
        .add(&t.task.id, add_in(&["Third"]), &actor)
        .await
        .unwrap();
    assert_eq!(more[0].position, 3);
    let d = f.detail(&t.task.id).await;
    let texts: Vec<_> = d.criteria.iter().map(|c| c.text.as_str()).collect();
    assert_eq!(texts, ["Export works", "Docs updated", "Third"]);
    assert_ne!(f.task_updated_at(&t.task.id).await, OLD);
    assert!(f.events.lock().unwrap().contains(&task_event(
        &p.id,
        &t.task.id,
        awm_shared::model_a::Status::Todo
    )));
    assert_eq!(
        f.activity(&t.task.id).await,
        vec![
            (
                "criterion.added".to_string(),
                json!({"criterionId": created[0].id, "text": "Export works"})
            ),
            (
                "criterion.added".to_string(),
                json!({"criterionId": created[1].id, "text": "Docs updated"})
            ),
            (
                "criterion.added".to_string(),
                json!({"criterionId": more[0].id, "text": "Third"})
            ),
        ]
    );
    // stored payload text keeps the key order
    let raw: String = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE type = 'criterion.added' ORDER BY rowid LIMIT 1",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        raw,
        format!(
            r#"{{"criterionId":"{}","text":"Export works"}}"#,
            created[0].id
        )
    );
}

// Ported from criteria.test.ts "rejects more than MAX_CRITERIA_PER_TASK without writing anything; 404 for a deleted or unknown task"
#[tokio::test]
async fn rejects_over_the_max_without_writing_and_404s() {
    let f = fx().await;
    let (_, _, t, actor) = f.setup().await;
    let many: Vec<String> = (0..MAX_CRITERIA_PER_TASK - 1)
        .map(|i| format!("c{i}"))
        .collect();
    f.svc
        .add(&t.task.id, AddCriteriaInput { texts: many }, &actor)
        .await
        .unwrap();
    let r = f.svc.add(&t.task.id, add_in(&["a", "b"]), &actor).await;
    assert_eq!(
        r.unwrap_err().to_string(),
        "Too many acceptance criteria: max 50 per task (the task has 49)"
    );
    assert_eq!(
        f.svc.list_of(&t.task.id).await.unwrap().len(),
        MAX_CRITERIA_PER_TASK - 1
    );
    assert!(matches!(
        f.svc.add("nope", add_in(&["a"]), &actor).await,
        Err(AwmError::NotFound(_))
    ));
    f.tasks.delete(&t.task.id, &actor).await.unwrap();
    assert!(matches!(
        f.svc.add(&t.task.id, add_in(&["a"]), &actor).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from criteria.test.ts "ticks, unticks and edits; an unchanged value records nothing; never changes the task status"
#[tokio::test]
async fn ticks_unticks_edits_and_unchanged_records_nothing() {
    let f = fx().await;
    let (_, p, t, actor) = f.setup().await;
    f.status_done(&t.task.id, &actor).await;
    let c = f
        .svc
        .add(&t.task.id, add_in(&["Works"]), &actor)
        .await
        .unwrap()
        .remove(0);
    f.events.lock().unwrap().clear();
    let same = f.svc.update(&c.id, done(false), &actor).await.unwrap();
    assert!(!same.done);
    assert!(f.events.lock().unwrap().is_empty());
    let ticked = f.svc.update(&c.id, done(true), &actor).await.unwrap();
    assert!(ticked.done);
    f.svc
        .update(&c.id, text("Works offline"), &actor)
        .await
        .unwrap();
    assert_eq!(
        f.detail(&t.task.id).await.task.status,
        awm_shared::model_a::Status::Done
    );
    assert!(f.events.lock().unwrap().contains(&task_event(
        &p.id,
        &t.task.id,
        awm_shared::model_a::Status::Done
    )));
    assert_eq!(
        f.activity(&t.task.id).await[1..],
        [
            (
                "criterion.updated".to_string(),
                json!({"criterionId": c.id, "text": "Works", "changed": ["done"], "done": true,
                    "before": {"done": false}})
            ),
            (
                "criterion.updated".to_string(),
                json!({"criterionId": c.id, "text": "Works offline", "changed": ["text"], "done": true,
                    "before": {"text": "Works"}})
            ),
        ]
    );
    // payload key order as stored
    let raw: String = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE type = 'criterion.updated' ORDER BY rowid LIMIT 1",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        raw,
        format!(
            r#"{{"criterionId":"{}","text":"Works","changed":["done"],"done":true,"before":{{"done":false}}}}"#,
            c.id
        )
    );
    assert!(matches!(
        f.svc.update("nope", done(true), &actor).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from criteria.test.ts "moves in front of a sibling (front / middle / end), stale beforeId = end, records position activity"
#[tokio::test]
async fn moves_in_front_of_a_sibling_and_records_position_activity() {
    let f = fx().await;
    let (_, _, t, actor) = f.setup().await;
    let cs = f
        .svc
        .add(&t.task.id, add_in(&["A", "B", "C", "D"]), &actor)
        .await
        .unwrap();
    let (a, b, c, d) = (&cs[0], &cs[1], &cs[2], &cs[3]);
    f.sql(&format!(
        "UPDATE tasks SET updated_at = '{OLD}' WHERE id = '{}'",
        t.task.id
    ))
    .await;
    f.events.lock().unwrap().clear();
    assert_eq!(
        f.svc
            .move_to(&d.id, mv(Some(&a.id)), &actor)
            .await
            .unwrap()
            .text,
        "D"
    );
    assert_eq!(f.order(&t.task.id).await, "DABC");
    let positions: Vec<_> = f
        .svc
        .list_of(&t.task.id)
        .await
        .unwrap()
        .iter()
        .map(|x| x.position)
        .collect();
    assert_eq!(positions, [1, 2, 3, 4]);
    assert!(f.task_updated_at(&t.task.id).await.as_str() > OLD);
    assert_eq!(f.task_changed().len(), 1);
    f.svc.move_to(&d.id, mv(Some(&c.id)), &actor).await.unwrap();
    assert_eq!(f.order(&t.task.id).await, "ABDC");
    f.svc.move_to(&a.id, mv(None), &actor).await.unwrap();
    assert_eq!(f.order(&t.task.id).await, "BDCA");
    f.svc
        .move_to(&b.id, mv(Some("nope")), &actor)
        .await
        .unwrap();
    assert_eq!(f.order(&t.task.id).await, "DCAB");
    f.svc
        .move_to(&d.id, MoveCriterionInput::default(), &actor)
        .await
        .unwrap();
    assert_eq!(f.order(&t.task.id).await, "CABD");
    let last = f.activity(&t.task.id).await.pop().unwrap();
    assert_eq!(
        last,
        (
            "criterion.updated".to_string(),
            json!({"criterionId": d.id, "text": "D", "changed": ["position"], "from": 1, "to": 4})
        )
    );
}

// Ported from criteria.test.ts "a no-op move writes, records and emits nothing; stale beforeId from another task = end"
#[tokio::test]
async fn a_noop_move_writes_nothing_and_a_foreign_before_id_means_end() {
    let f = fx().await;
    let (_, p, t, actor) = f.setup().await;
    let other = f.create(&p.id, "O").await;
    let ab = f
        .svc
        .add(&t.task.id, add_in(&["A", "B"]), &actor)
        .await
        .unwrap();
    let (a, b) = (&ab[0], &ab[1]);
    let o = f
        .svc
        .add(&other.task.id, add_in(&["O"]), &actor)
        .await
        .unwrap()
        .remove(0);
    let before = f.task_updated_at(&t.task.id).await;
    let count = f.activity_count(&t.task.id).await;
    f.events.lock().unwrap().clear();
    assert_eq!(
        f.svc.move_to(&b.id, mv(None), &actor).await.unwrap().id,
        b.id
    );
    assert_eq!(
        f.svc
            .move_to(&a.id, mv(Some(&b.id)), &actor)
            .await
            .unwrap()
            .id,
        a.id
    );
    assert_eq!(f.activity_count(&t.task.id).await, count);
    assert_eq!(f.task_updated_at(&t.task.id).await, before);
    assert!(f.events.lock().unwrap().is_empty());
    f.svc.move_to(&a.id, mv(Some(&o.id)), &actor).await.unwrap();
    assert_eq!(f.order(&t.task.id).await, "BA");
}

// Ported from criteria.test.ts "moves on a done task; a deleted task or unknown criterion is NotFound"
#[tokio::test]
async fn moves_on_a_done_task_and_deleted_or_unknown_is_not_found() {
    let f = fx().await;
    let (_, _, t, actor) = f.setup().await;
    let ab = f
        .svc
        .add(&t.task.id, add_in(&["A", "B"]), &actor)
        .await
        .unwrap();
    f.status_done(&t.task.id, &actor).await;
    f.svc
        .move_to(&ab[1].id, mv(Some(&ab[0].id)), &actor)
        .await
        .unwrap();
    assert_eq!(
        f.detail(&t.task.id).await.task.status,
        awm_shared::model_a::Status::Done
    );
    assert!(matches!(
        f.svc
            .move_to("nope", MoveCriterionInput::default(), &actor)
            .await,
        Err(AwmError::NotFound(_))
    ));
    f.tasks.delete(&t.task.id, &actor).await.unwrap();
    let e = f
        .svc
        .move_to(&ab[0].id, MoveCriterionInput::default(), &actor)
        .await
        .unwrap_err();
    assert_eq!(
        e.to_string(),
        format!(
            "Task not found: {} ({})",
            t.task.id,
            crate::errors::DELETED_TASK_HINT
        )
    );
}

// Ported from criteria.test.ts "removes for good with the text in the activity row"
#[tokio::test]
async fn removes_for_good_with_the_text_in_the_activity_row() {
    let f = fx().await;
    let (_, _, t, actor) = f.setup().await;
    let c = f
        .svc
        .add(&t.task.id, add_in(&["Gone"]), &actor)
        .await
        .unwrap()
        .remove(0);
    f.svc.remove(&c.id, &actor).await.unwrap();
    assert!(f.svc.list_of(&t.task.id).await.unwrap().is_empty());
    assert_eq!(
        f.activity(&t.task.id).await.pop().unwrap(),
        (
            "criterion.removed".to_string(),
            json!({"criterionId": c.id, "text": "Gone", "done": false})
        )
    );
    assert!(matches!(
        f.svc.remove(&c.id, &actor).await,
        Err(AwmError::NotFound(_))
    ));
}
