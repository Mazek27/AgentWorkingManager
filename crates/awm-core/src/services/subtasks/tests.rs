//! Ported cases of `services.test.ts` (`subtasks`, `subtask model`, `subtask effort`, `subtasks.sync`, `subtasks.move`,
//! soft delete / restore, not-ready gate, links replace) and the replay cases of `http/app.test.ts`
//! ("x-awm-original-timestamp (hook outbox replay)"). Steps that need a service that is not ported yet (trash listing,
//! note versions listing, `tasks.addLinks` is ported) are replaced by raw SQL or left out (named in the comment).

use super::*;
use crate::events::EventBus;
use crate::services::activity::ActivityService;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::tasks::CreateOpts;
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<SubtasksService>,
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
        svc: services.get::<SubtasksService>(),
        tasks: services.get::<TasksService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn opts() -> SubtaskOpts {
    SubtaskOpts::default()
}

fn at(ms_ago: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::milliseconds(ms_ago))
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn upd(v: Value) -> UpdateSubtaskInput {
    serde_json::from_value(v).unwrap()
}

fn sync_in(v: Value) -> SyncSubtasksInput {
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn register(&self, name: &str) -> (Agent, Project) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent, r.project)
    }

    async fn create(&self, v: Value, actor: &Actor) -> TaskDetail {
        self.tasks
            .create(
                serde_json::from_value(v).unwrap(),
                actor,
                CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn get(&self, id: &str) -> TaskDetail {
        self.tasks
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }

    async fn project_task(&self, subtasks: Value) -> (Project, TaskDetail) {
        let (_, p) = self.register("alice").await;
        let t = self
            .create(
                json!({"projectId": p.id, "title": "T", "subtasks": subtasks}),
                &ui(),
            )
            .await;
        (p, t)
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn types(&self) -> Vec<ServerEventType> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.r#type)
            .collect()
    }

    fn has_event(&self, e: &ServerEvent) -> bool {
        self.events.lock().unwrap().contains(e)
    }

    async fn activity(&self, task_id: &str) -> Vec<awm_shared::model_a::Activity> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 100, None)
            .await
            .unwrap()
    }

    async fn status_rows(&self, task_id: &str) -> usize {
        self.activity(task_id)
            .await
            .into_iter()
            .filter(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.status_changed")
            .count()
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn scalar(&self, q: &str) -> String {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(q))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn last_seen(&self, id: &str) -> String {
        self.scalar(&format!(
            "SELECT last_seen_at FROM agents WHERE id = '{id}'"
        ))
        .await
    }
}

fn sub_event(project: &str, task: &str, sub: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, project);
    e.task_id = Some(task.into());
    e.subtask_id = Some(sub.into());
    e
}

fn task_event(project: &str, task: &str, status: Status) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project);
    e.task_id = Some(task.into());
    e.status = Some(status);
    e
}

fn titles(d: &TaskDetail) -> Vec<(&str, SubtaskStatus, i64)> {
    d.subtasks
        .iter()
        .map(|s| (s.title.as_str(), s.status, s.position))
        .collect()
}

fn kinds(d: &TaskDetail) -> Vec<String> {
    d.activity
        .iter()
        .map(|a| {
            serde_json::to_value(a.activity_type)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect()
}

// --- subtasks

// Ported from services.test.ts "subtasks status change promotes a todo parent to in_progress"
#[tokio::test]
async fn status_change_promotes_a_todo_parent_to_in_progress() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["a", "b"]}),
            &ui(),
        )
        .await;
    f.clear();
    let sub = f
        .svc
        .update(
            &t.subtasks[0].id,
            upd(json!({"status": "done"})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(sub.status, SubtaskStatus::Done);
    let d = f.get(&t.task.id).await;
    assert_eq!(d.task.status, Status::InProgress);
    assert_eq!(
        serde_json::to_value(d.task.subtask_counts).unwrap()["done"],
        1
    );
    assert!(kinds(&d).contains(&"subtask.status_changed".to_string()));
    let promo = d
        .activity
        .iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "task.status_changed")
        .unwrap();
    assert_eq!(
        Value::Object(promo.payload.clone()),
        json!({"from": "todo", "to": "in_progress"})
    );
    let types = f.types();
    assert!(
        types.contains(&ServerEventType::SubtaskChanged)
            && types.contains(&ServerEventType::TaskChanged)
    );
    // all done does NOT auto-complete the task
    f.svc
        .update(
            &t.subtasks[1].id,
            upd(json!({"status": "done"})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(f.get(&t.task.id).await.task.status, Status::InProgress);
}

// Ported from services.test.ts "subtasks add appends at the end; delete removes and records activity"
#[tokio::test]
async fn add_appends_at_the_end_and_delete_records_activity() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a"])).await;
    let added = f
        .svc
        .add(
            &t.task.id,
            serde_json::from_value(json!({"titles": ["b", "c"]})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(
        added
            .iter()
            .map(|s| (s.title.as_str(), s.position))
            .collect::<Vec<_>>(),
        vec![("b", 2), ("c", 3)]
    );
    f.svc.delete(&added[0].id, &ui()).await.unwrap();
    assert!(
        f.svc
            .get(&added[0].id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at
            .is_some()
    );
    let d = f.get(&t.task.id).await;
    assert_eq!(
        d.subtasks
            .iter()
            .map(|s| s.title.as_str())
            .collect::<Vec<_>>(),
        ["a", "c"]
    );
    assert_eq!(kinds(&d)[0], "subtask.deleted");
    assert_eq!(
        Value::Object(d.activity[0].payload.clone()),
        json!({"title": "b"})
    );
    assert!(matches!(
        f.svc.delete(&added[0].id, &ui()).await,
        Err(AwmError::NotFound(_))
    ));
}

// --- model

// Ported from services.test.ts "subtask model round-trips on create / add / sync, update sets and clears it, activity
// carries it" (the `UpdateSubtaskInput.parse({model: 'gpt'})` check is a schema test of awm-shared)
#[tokio::test]
async fn model_round_trips_on_create_add_update_and_sync() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let actor = Actor::agent(&agent.id);
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["a", {"title": "b", "model": "haiku"}]}),
            &actor,
        )
        .await;
    let models: Vec<_> = t.subtasks.iter().map(|s| s.model).collect();
    assert_eq!(
        models,
        vec![None, Some(awm_shared::model_a::SubtaskModel::Haiku)]
    );
    let c = f
        .svc
        .add(
            &t.task.id,
            serde_json::from_value(json!({"titles": [{"title": "c", "model": "opus"}]})).unwrap(),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(c[0].model, Some(awm_shared::model_a::SubtaskModel::Opus));
    let created: Vec<Value> = f
        .activity(&t.task.id)
        .await
        .into_iter()
        .filter(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.created")
        .map(|a| Value::Object(a.payload))
        .collect();
    assert!(created.contains(&json!({"title": "c", "status": "todo", "model": "opus"})));

    let sub = f
        .svc
        .update(
            &t.subtasks[0].id,
            upd(json!({"model": "sonnet"})),
            &actor,
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(sub.model, Some(awm_shared::model_a::SubtaskModel::Sonnet));
    let first = &f.activity(&t.task.id).await[0];
    assert_eq!(
        Value::Object(first.payload.clone()),
        json!({"changed": ["model"], "before": {"model": null}})
    );
    assert_eq!(
        f.svc
            .update(&sub.id, upd(json!({"model": null})), &ui(), opts())
            .await
            .unwrap()
            .model,
        None
    );

    let synced = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [
                {"title": "a", "status": "todo", "model": "haiku"},
                {"title": "d", "status": "todo", "model": "opus"},
            ]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    let model_of = |title: &str| {
        synced
            .subtasks
            .iter()
            .find(|s| s.title == title)
            .unwrap()
            .model
    };
    assert_eq!(
        model_of("a"),
        Some(awm_shared::model_a::SubtaskModel::Haiku)
    );
    assert_eq!(model_of("d"), Some(awm_shared::model_a::SubtaskModel::Opus));
}

// --- effort

// Ported from services.test.ts "subtask effort stores the effort stamped with measuredAt + agent, records
// subtask.updated, never changes a status"
#[tokio::test]
async fn effort_is_stamped_recorded_and_never_changes_a_status() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["a", "b"]}),
            &ui(),
        )
        .await;
    let sub_id = t.subtasks[0].id.clone();
    f.clear();
    let sub = f
        .svc
        .update(
            &sub_id,
            upd(json!({"effort": {"seconds": 90, "inputTokens": 1200, "outputTokens": 300}})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    let e = sub.effort.clone().unwrap();
    assert_eq!(
        (e.input.seconds, e.input.input_tokens, e.input.output_tokens),
        (90, Some(1200), Some(300))
    );
    assert_eq!(e.agent_id.as_deref(), Some(agent.id.as_str()));
    assert!(e.measured_at.ends_with('Z'));
    assert_eq!(sub.status, SubtaskStatus::Todo);
    let d = f.get(&t.task.id).await;
    // A todo parent is not promoted: an effort write is no status change.
    assert_eq!(d.task.status, Status::Todo);
    assert!(!kinds(&d).contains(&"subtask.status_changed".to_string()));
    let first = &d.activity[0];
    assert_eq!(first.subtask_id.as_deref(), Some(sub_id.as_str()));
    assert_eq!(first.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(
        Value::Object(first.payload.clone()),
        json!({"changed": ["effort"], "effort": {
            "seconds": 90, "inputTokens": 1200, "outputTokens": 300,
            "measuredAt": e.measured_at, "agentId": agent.id}})
    );
    assert!(f.types().contains(&ServerEventType::SubtaskChanged));
    // Without an actor the agent is null.
    let anon = f
        .svc
        .update(
            &sub_id,
            upd(json!({"effort": {"seconds": 5}})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(anon.effort.unwrap().agent_id, None);
}

// Ported from services.test.ts "subtask effort null clears (activity with effort null); clearing an unmeasured
// subtask writes nothing"
#[tokio::test]
async fn effort_null_clears_and_clearing_unmeasured_writes_nothing() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a"])).await;
    let sub_id = t.subtasks[0].id.clone();
    let before = f.activity(&t.task.id).await.len();
    f.clear();
    assert!(
        f.svc
            .update(&sub_id, upd(json!({"effort": null})), &ui(), opts())
            .await
            .unwrap()
            .effort
            .is_none()
    );
    assert_eq!(f.activity(&t.task.id).await.len(), before);
    assert!(f.events.lock().unwrap().is_empty());

    f.svc
        .update(
            &sub_id,
            upd(json!({"effort": {"seconds": 10}})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    let cleared = f
        .svc
        .update(&sub_id, upd(json!({"effort": null})), &ui(), opts())
        .await
        .unwrap();
    assert!(cleared.effort.is_none());
    assert_eq!(
        Value::Object(f.activity(&t.task.id).await[0].payload.clone()),
        json!({"changed": ["effort"], "effort": null})
    );
}

// Ported from services.test.ts "subtask effort effort and a status change in one PATCH: both rows, the parent
// promoted by the status only"
#[tokio::test]
async fn effort_and_status_in_one_update_write_both_rows() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["a"]}),
            &ui(),
        )
        .await;
    f.svc
        .update(
            &t.subtasks[0].id,
            upd(json!({"status": "done", "effort": {"seconds": 3}})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    let d = f.get(&t.task.id).await;
    assert_eq!(d.task.status, Status::InProgress);
    let k = kinds(&d);
    for want in [
        "subtask.status_changed",
        "subtask.updated",
        "task.status_changed",
    ] {
        assert!(k.contains(&want.to_string()), "{want} in {k:?}");
    }
}

// Ported from services.test.ts "subtask effort TaskDetail.effort sums the live subtasks (null when none is measured)"
#[tokio::test]
async fn task_detail_effort_sums_the_live_subtasks() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a", "b", "c", "d"])).await;
    assert!(f.get(&t.task.id).await.effort.is_none());
    let ids: Vec<_> = t.subtasks.iter().map(|s| s.id.clone()).collect();
    for (id, e) in ids.iter().zip([
        json!({"seconds": 60, "inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 1000}),
        json!({"seconds": 30, "outputTokens": 5}),
        json!({"seconds": 15}),
        json!({"seconds": 999, "inputTokens": 999}),
    ]) {
        f.svc
            .update(id, upd(json!({"effort": e})), &ui(), opts())
            .await
            .unwrap();
    }
    f.svc.delete(&ids[3], &ui()).await.unwrap();
    let eff = f.get(&t.task.id).await.effort.unwrap();
    assert_eq!(
        (
            eff.seconds,
            eff.input_tokens,
            eff.output_tokens,
            eff.cache_read_tokens,
            eff.measured,
            eff.with_tokens
        ),
        (105, 100, 15, 1000, 3, 2)
    );
}

// --- sync

async fn sync_setup(f: &Fx, status: &str) -> (Agent, TaskDetail) {
    let (agent, p) = f.register("alice").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "status": status, "subtasks": ["a", "b", "c"]}),
            &ui(),
        )
        .await;
    f.clear();
    (agent, t)
}

// Ported from services.test.ts "subtasks.sync matches by trimmed, case-sensitive title and updates only changed statuses"
#[tokio::test]
async fn sync_matches_by_trimmed_case_sensitive_title() {
    let f = fx().await;
    let (agent, t) = sync_setup(&f, "in_progress").await;
    let before = f.activity(&t.task.id).await.len();
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [
                {"title": "  a ", "status": "done"},
                {"title": "b", "status": "todo"},
                {"title": "C", "status": "todo"},
            ]})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(
        titles(&d),
        vec![
            ("a", SubtaskStatus::Done, 1),
            ("b", SubtaskStatus::Todo, 2),
            ("c", SubtaskStatus::Todo, 3),
            ("C", SubtaskStatus::Todo, 4),
        ]
    );
    let mut fresh: Vec<_> = kinds(&d)[..d.activity.len() - before].to_vec();
    fresh.sort();
    assert_eq!(fresh, ["subtask.created", "subtask.status_changed"]);
    let sc = d
        .activity
        .iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.status_changed")
        .unwrap();
    assert_eq!(sc.subtask_id.as_deref(), Some(t.subtasks[0].id.as_str()));
    assert_eq!(sc.agent_name.as_deref(), Some("alice"));
    assert_eq!(
        Value::Object(sc.payload.clone()),
        json!({"from": "todo", "to": "done"})
    );
    let subs: Vec<_> = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.r#type == ServerEventType::SubtaskChanged)
        .cloned()
        .collect();
    assert_eq!(subs.len(), 2);
    assert!(
        subs.iter()
            .any(|e| e.subtask_id.as_deref() == Some(t.subtasks[0].id.as_str()))
    );
    assert_eq!(
        f.types()
            .iter()
            .filter(|t| **t == ServerEventType::TaskChanged)
            .count(),
        1
    );
}

// Ported from services.test.ts "subtasks.sync creates unmatched items at the end in item order, with their status;
// duplicates match once"
#[tokio::test]
async fn sync_creates_unmatched_items_in_order_and_duplicates_match_once() {
    let f = fx().await;
    let (_, t) = sync_setup(&f, "in_progress").await;
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [
                {"title": "x", "status": "in_progress"},
                {"title": "a", "status": "todo"},
                {"title": "a", "status": "blocked"},
                {"title": "y", "status": "todo"},
            ]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(
        titles(&d),
        vec![
            ("a", SubtaskStatus::Todo, 1),
            ("b", SubtaskStatus::Todo, 2),
            ("c", SubtaskStatus::Todo, 3),
            ("x", SubtaskStatus::InProgress, 4),
            ("a", SubtaskStatus::Blocked, 5),
            ("y", SubtaskStatus::Todo, 6),
        ]
    );
}

// Ported from services.test.ts "subtasks.sync prune deletes subtasks not in items; without prune they are kept"
#[tokio::test]
async fn sync_prune_deletes_unmatched_subtasks() {
    let f = fx().await;
    let (_, t) = sync_setup(&f, "in_progress").await;
    let kept = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "b", "status": "todo"}]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(
        kept.subtasks
            .iter()
            .map(|s| s.title.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c"]
    );
    let pruned = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "b", "status": "done"}], "prune": true})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(titles(&pruned), vec![("b", SubtaskStatus::Done, 2)]);
    let mut deleted: Vec<String> = pruned
        .activity
        .iter()
        .filter(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.deleted")
        .map(|a| a.payload["title"].as_str().unwrap().to_string())
        .collect();
    deleted.sort();
    assert_eq!(deleted, ["a", "c"]);
    assert_eq!(
        f.types()
            .iter()
            .filter(|t| **t == ServerEventType::SubtaskChanged)
            .count(),
        3
    );
}

// Ported from services.test.ts "subtasks.sync a no-op sync writes no activity and emits no events"
#[tokio::test]
async fn sync_noop_writes_nothing_and_emits_nothing() {
    let f = fx().await;
    let (agent, t) = sync_setup(&f, "in_progress").await;
    let before = f.activity(&t.task.id).await.len();
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "a", "status": "todo"}, {"title": "b", "status": "todo"}]})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(d.activity.len(), before);
    assert!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .all(|e| e.r#type == ServerEventType::AgentChanged)
    );
    assert_eq!(
        f.svc
            .sync(&t.task.id, sync_in(json!({"items": []})), &ui(), opts())
            .await
            .unwrap()
            .activity
            .len(),
        before
    );
}

// Ported from services.test.ts "subtasks.sync promotes a todo parent to in_progress once; creating todo items alone
// does not"
#[tokio::test]
async fn sync_promotes_a_todo_parent_once() {
    let f = fx().await;
    let (_, t) = sync_setup(&f, "todo").await;
    let only_new = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "d", "status": "todo"}]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(only_new.task.status, Status::Todo);
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "a", "status": "done"}, {"title": "b", "status": "in_progress"}]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(d.task.status, Status::InProgress);
    let promos: Vec<_> = d
        .activity
        .iter()
        .filter(|a| serde_json::to_value(a.activity_type).unwrap() == "task.status_changed")
        .collect();
    assert_eq!(promos.len(), 1);
    assert_eq!(
        Value::Object(promos[0].payload.clone()),
        json!({"from": "todo", "to": "in_progress"})
    );
}

// Ported from services.test.ts "subtasks.sync a new non-todo item also promotes a todo parent"
#[tokio::test]
async fn sync_new_non_todo_item_promotes_a_todo_parent() {
    let f = fx().await;
    let (_, t) = sync_setup(&f, "todo").await;
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "z", "status": "in_progress"}]})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(d.task.status, Status::InProgress);
}

// Ported from services.test.ts "subtasks.sync throws NotFoundError for an unknown task without emitting"
#[tokio::test]
async fn sync_unknown_task_is_not_found_without_events() {
    let f = fx().await;
    let r = f
        .svc
        .sync(
            "nope",
            sync_in(json!({"items": [{"title": "a", "status": "done"}]})),
            &ui(),
            opts(),
        )
        .await;
    assert!(matches!(r, Err(AwmError::NotFound(_))));
    assert!(f.events.lock().unwrap().is_empty());
}

// Ported from services.test.ts "sync prune soft-deletes; trashed subtasks are never matched or resurrected" (the
// trash listing is left out: the trashed rows are read by SQL)
#[tokio::test]
async fn sync_never_matches_or_resurrects_a_trashed_subtask() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a", "b"])).await;
    f.svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "a", "status": "todo"}], "prune": true})),
            &ui(),
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(f.get(&t.task.id).await.subtasks.len(), 1);
    assert_eq!(f.scalar(&format!("SELECT CAST(COUNT(*) AS TEXT) FROM subtasks WHERE task_id = '{}' AND deleted_at IS NOT NULL", t.task.id)).await, "1");
    let d = f
        .svc
        .sync(&t.task.id, sync_in(json!({"items": [{"title": "a", "status": "todo"}, {"title": "b", "status": "done"}]})), &ui(), opts())
        .await
        .unwrap();
    assert_eq!(
        titles(&d),
        vec![("a", SubtaskStatus::Todo, 1), ("b", SubtaskStatus::Done, 3)]
    );
    assert_eq!(f.scalar(&format!("SELECT CAST(COUNT(*) AS TEXT) FROM subtasks WHERE task_id = '{}' AND deleted_at IS NOT NULL", t.task.id)).await, "1");
}

// --- not-ready gate

// Ported from services.test.ts "subtask status change / sync by an agent on a not-ready todo task throws
// ConflictError and rolls back"
#[tokio::test]
async fn agent_status_change_or_sync_on_a_not_ready_task_conflicts_and_rolls_back() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let actor = Actor::agent(&agent.id);
    let a = f
        .create(json!({"projectId": p.id, "title": "A"}), &ui())
        .await;
    let c = f
        .create(
            json!({"projectId": p.id, "title": "C", "subtasks": ["s1"], "blockedBy": [a.task.id]}),
            &ui(),
        )
        .await;
    let s1 = c.subtasks[0].id.clone();
    f.clear();
    assert!(matches!(
        f.svc
            .update(&s1, upd(json!({"status": "in_progress"})), &actor, opts())
            .await,
        Err(AwmError::Conflict(_))
    ));
    let items = sync_in(
        json!({"items": [{"title": "s1", "status": "done"}, {"title": "new", "status": "todo"}]}),
    );
    assert!(matches!(
        f.svc.sync(&c.task.id, items, &actor, opts()).await,
        Err(AwmError::Conflict(_))
    ));
    let after = f.get(&c.task.id).await;
    assert_eq!(after.task.status, Status::Todo);
    assert_eq!(titles(&after), vec![("s1", SubtaskStatus::Todo, 1)]);
    assert!(f.events.lock().unwrap().is_empty());
    // Non-status edits and the UI are not gated.
    assert_eq!(
        f.svc
            .update(&s1, upd(json!({"title": "renamed"})), &actor, opts())
            .await
            .unwrap()
            .title,
        "renamed"
    );
    f.svc
        .update(&s1, upd(json!({"status": "in_progress"})), &ui(), opts())
        .await
        .unwrap();
    assert_eq!(f.get(&c.task.id).await.task.status, Status::InProgress);
}

// --- links

// Ported from services.test.ts "subtasks.update with commits replaces the lists and does not promote a todo parent"
#[tokio::test]
async fn update_commits_replaces_the_list_and_does_not_promote() {
    let f = fx().await;
    let (agent, p) = f.register("alice").await;
    let actor = Actor::agent(&agent.id);
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["s"]}),
            &ui(),
        )
        .await;
    let sub = t.subtasks[0].clone();
    f.tasks
        .add_links(
            &t.task.id,
            &serde_json::from_value(
                json!({"subtaskId": sub.id, "commits": ["abc1234", "def5678"]}),
            )
            .unwrap(),
            &actor,
            &Default::default(),
        )
        .await
        .unwrap();
    f.clear();
    let updated = f
        .svc
        .update(
            &sub.id,
            upd(json!({"commits": ["def5678"]})),
            &actor,
            opts(),
        )
        .await
        .unwrap();
    assert_eq!(
        (updated.commits, updated.files, updated.status),
        (vec!["def5678".to_string()], vec![], SubtaskStatus::Todo)
    );
    assert_eq!(f.get(&t.task.id).await.task.status, Status::Todo);
    let link = f
        .activity(&t.task.id)
        .await
        .into_iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "links.changed")
        .unwrap();
    assert_eq!(
        Value::Object(link.payload.clone()),
        json!({
            "subtaskId": sub.id,
            "added": {"files": [], "commits": []},
            "removed": {"files": [], "commits": ["abc1234"]},
            "before": {"files": [], "commits": ["abc1234", "def5678"]},
        })
    );
    assert!(f.has_event(&sub_event(&p.id, &t.task.id, &sub.id)));
    assert!(f.has_event(&task_event(&p.id, &t.task.id, Status::Todo)));
}

// --- move

async fn move_setup(f: &Fx) -> (Project, TaskDetail) {
    let (_, p) = f.register("alice").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "t", "subtasks": ["s1", "s2", "s3"]}),
            &ui(),
        )
        .await;
    (p, t)
}

fn order(d: &TaskDetail) -> Vec<&str> {
    d.subtasks.iter().map(|s| s.title.as_str()).collect()
}

fn before(id: &str) -> MoveSubtaskInput {
    serde_json::from_value(json!({"beforeId": id})).unwrap()
}

// Ported from services.test.ts "subtasks.move reorders within the task, renumbers, records subtask.updated and emits
// subtask.changed"
#[tokio::test]
async fn move_reorders_renumbers_and_records() {
    let f = fx().await;
    let (p, t) = move_setup(&f).await;
    let subs = &t.subtasks;
    f.clear();
    let moved = f
        .svc
        .move_to(&subs[2].id, before(&subs[0].id), &ui())
        .await
        .unwrap();
    assert_eq!(
        (moved.id.as_str(), moved.position),
        (subs[2].id.as_str(), 1)
    );
    let d = f.get(&t.task.id).await;
    assert_eq!(order(&d), ["s3", "s1", "s2"]);
    assert_eq!(
        d.subtasks.iter().map(|s| s.position).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    let first = &f.activity(&t.task.id).await[0];
    assert_eq!(first.subtask_id.as_deref(), Some(subs[2].id.as_str()));
    let payload = Value::Object(first.payload.clone());
    assert_eq!(payload["changed"], json!(["position"]));
    assert_eq!(
        (payload["from"].clone(), payload["to"].clone()),
        (json!(3), json!(1))
    );
    assert_eq!(
        payload["positions"],
        json!({subs[2].id.clone(): 3, subs[0].id.clone(): 1, subs[1].id.clone(): 2})
    );
    assert!(f.has_event(&sub_event(&p.id, &t.task.id, &subs[2].id)));
}

// Ported from services.test.ts "subtasks.move does not promote a todo parent or change any status"
#[tokio::test]
async fn move_does_not_promote_or_change_a_status() {
    let f = fx().await;
    let (_, t) = move_setup(&f).await;
    f.svc
        .move_to(
            &t.subtasks[0].id,
            MoveSubtaskInput { before_id: None },
            &ui(),
        )
        .await
        .unwrap();
    let d = f.get(&t.task.id).await;
    assert_eq!(d.task.status, Status::Todo);
    assert!(d.subtasks.iter().all(|s| s.status == SubtaskStatus::Todo));
}

// Ported from services.test.ts "subtasks.move no-op writes nothing and emits nothing"
#[tokio::test]
async fn move_noop_writes_nothing() {
    let f = fx().await;
    let (_, t) = move_setup(&f).await;
    let n = f.activity(&t.task.id).await.len();
    f.clear();
    f.svc
        .move_to(
            &t.subtasks[2].id,
            MoveSubtaskInput {
                before_id: Some(None),
            },
            &ui(),
        )
        .await
        .unwrap();
    f.svc
        .move_to(&t.subtasks[0].id, before(&t.subtasks[1].id), &ui())
        .await
        .unwrap();
    assert!(f.events.lock().unwrap().is_empty());
    assert_eq!(f.activity(&t.task.id).await.len(), n);
}

// Ported from services.test.ts "subtasks.move NotFoundError for an unknown subtask; stale beforeId (unknown, self,
// other task) appends at end"
#[tokio::test]
async fn move_unknown_is_not_found_and_stale_before_id_appends() {
    let f = fx().await;
    let (p, t) = move_setup(&f).await;
    let other = f
        .create(
            json!({"projectId": p.id, "title": "o", "subtasks": ["x"]}),
            &ui(),
        )
        .await;
    let subs = &t.subtasks;
    assert!(matches!(
        f.svc
            .move_to("nope", MoveSubtaskInput { before_id: None }, &ui())
            .await,
        Err(AwmError::NotFound(_))
    ));
    f.svc
        .move_to(&subs[0].id, before("missing"), &ui())
        .await
        .unwrap();
    assert_eq!(order(&f.get(&t.task.id).await), ["s2", "s3", "s1"]);
    f.svc
        .move_to(&subs[1].id, before(&subs[1].id), &ui())
        .await
        .unwrap();
    assert_eq!(order(&f.get(&t.task.id).await), ["s3", "s1", "s2"]);
    f.svc
        .move_to(&subs[2].id, before(&other.subtasks[0].id), &ui())
        .await
        .unwrap();
    assert_eq!(order(&f.get(&t.task.id).await), ["s1", "s2", "s3"]);
    assert_eq!(order(&f.get(&other.task.id).await), ["x"]);
}

// Ported from services.test.ts "subtasks.move read order is deterministic with duplicate positions; a move
// normalises; add appends after"
#[tokio::test]
async fn move_normalises_duplicate_positions_and_add_appends_after() {
    let f = fx().await;
    let (_, t) = move_setup(&f).await;
    f.sql(&format!(
        "UPDATE subtasks SET position = 7 WHERE task_id = '{}'",
        t.task.id
    ))
    .await;
    let tied: Vec<String> = f
        .get(&t.task.id)
        .await
        .subtasks
        .iter()
        .map(|s| s.id.clone())
        .collect();
    let mut want: Vec<String> = t.subtasks.iter().map(|s| s.id.clone()).collect();
    want.sort();
    assert_eq!(tied, want);
    f.svc
        .move_to(&tied[0], MoveSubtaskInput { before_id: None }, &ui())
        .await
        .unwrap();
    let positions = |d: &TaskDetail| d.subtasks.iter().map(|s| s.position).collect::<Vec<_>>();
    assert_eq!(positions(&f.get(&t.task.id).await), [1, 2, 3]);
    f.svc
        .add(
            &t.task.id,
            serde_json::from_value(json!({"titles": ["s4"]})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    let d = f.get(&t.task.id).await;
    assert_eq!(order(&d).last(), Some(&"s4"));
    assert_eq!(positions(&d), [1, 2, 3, 4]);
}

// --- delete / restore

// Ported from services.test.ts "subtasks.delete soft-deletes: excluded from subtasksOf and subtaskCounts; emits
// subtask.changed + task.changed" (list / addNote assertions left out)
#[tokio::test]
async fn delete_soft_deletes_and_emits() {
    let f = fx().await;
    let (p, t) = f.project_task(json!(["a", "b"])).await;
    let a = t.subtasks[0].id.clone();
    f.clear();
    f.svc.delete(&a, &ui()).await.unwrap();
    let d = f.get(&t.task.id).await;
    assert_eq!(order(&d), ["b"]);
    assert_eq!(
        serde_json::to_value(d.task.subtask_counts).unwrap()["total"],
        1
    );
    assert!(f.has_event(&sub_event(&p.id, &t.task.id, &a)));
    assert!(f.has_event(&task_event(&p.id, &t.task.id, Status::Todo)));
    let err = f
        .svc
        .update(&a, upd(json!({"title": "x"})), &ui(), opts())
        .await
        .unwrap_err();
    assert_eq!(
        err.message(),
        format!("Subtask not found: {a} (deleted; restore_task with subtaskId to undo)")
    );
}

// Ported from services.test.ts "subtasks.restore records subtask.restored and does not promote the parent"
#[tokio::test]
async fn restore_records_and_does_not_promote() {
    let f = fx().await;
    let (p, t) = f.project_task(json!(["a", "b"])).await;
    let a = t.subtasks[0].id.clone();
    f.svc.delete(&a, &ui()).await.unwrap();
    f.clear();
    let sub = f.svc.restore(&a, &ui()).await.unwrap();
    assert_eq!(
        (sub.id.as_str(), sub.deleted_at.clone(), sub.position),
        (a.as_str(), None, 1)
    );
    let d = f.get(&t.task.id).await;
    assert_eq!(d.task.status, Status::Todo);
    assert_eq!(order(&d), ["a", "b"]);
    assert_eq!(kinds(&d)[0], "subtask.restored");
    assert_eq!(d.activity[0].subtask_id.as_deref(), Some(a.as_str()));
    assert_eq!(
        Value::Object(d.activity[0].payload.clone()),
        json!({"title": "a"})
    );
    assert!(f.has_event(&sub_event(&p.id, &t.task.id, &a)));
    assert!(f.has_event(&task_event(&p.id, &t.task.id, Status::Todo)));
}

// Ported from services.test.ts "subtasks.restore throws ConflictError when the parent is deleted or the subtask is
// not deleted"
#[tokio::test]
async fn restore_conflicts_when_parent_deleted_or_not_deleted() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a", "b"])).await;
    let (a, b) = (t.subtasks[0].id.clone(), t.subtasks[1].id.clone());
    assert_eq!(
        f.svc.restore(&b, &ui()).await.unwrap_err().message(),
        "Subtask is not deleted"
    );
    f.svc.delete(&a, &ui()).await.unwrap();
    f.tasks.delete(&t.task.id, &ui()).await.unwrap();
    assert_eq!(
        f.svc.restore(&a, &ui()).await.unwrap_err().message(),
        "Parent task is deleted; restore the task first"
    );
    assert!(matches!(
        f.svc.restore("nope", &ui()).await,
        Err(AwmError::NotFound(_))
    ));
}

// --- notes history

// Ported from services.test.ts "note versions" (task and subtask notes snapshot the replaced text; the version list is
// read by SQL until note_versions listing is wired to the HTTP layer) and "task.updated activity never carries notes
// text" for subtasks
#[tokio::test]
async fn update_notes_snapshots_the_replaced_text_and_references_it() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a"])).await;
    let id = t.subtasks[0].id.clone();
    f.svc
        .update(&id, upd(json!({"notes": "secret"})), &ui(), opts())
        .await
        .unwrap();
    f.svc
        .update(&id, upd(json!({"notes": "next"})), &ui(), opts())
        .await
        .unwrap();
    let version = f
        .scalar(&format!(
            "SELECT id FROM note_versions WHERE subtask_id = '{id}'"
        ))
        .await;
    assert_eq!(
        f.scalar(&format!(
            "SELECT body FROM note_versions WHERE id = '{version}'"
        ))
        .await,
        "secret"
    );
    let updated: Vec<Value> = f
        .activity(&t.task.id)
        .await
        .into_iter()
        .filter(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.updated")
        .map(|a| Value::Object(a.payload))
        .collect();
    assert_eq!(
        updated,
        vec![
            json!({"changed": ["notes"], "notesVersionId": version}),
            json!({"changed": ["notes"], "before": {"notes": null}}),
        ]
    );
    assert!(!serde_json::to_string(&updated).unwrap().contains("secret"));
    assert_eq!(
        f.scalar(&format!("SELECT notes FROM subtasks WHERE id = '{id}'"))
            .await,
        "next"
    );
}

// --- replay (http/app.test.ts "x-awm-original-timestamp (hook outbox replay)")

// Ported from app.test.ts "PATCH: a replayed status older than the live change is skipped (other fields apply); a
// newer one applies"
#[tokio::test]
async fn replayed_status_older_than_the_live_change_is_skipped() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["s1"])).await;
    let id = t.subtasks[0].id.clone();
    let queued = at(2000);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    f.svc
        .update(&id, upd(json!({"status": "done"})), &ui(), opts())
        .await
        .unwrap();
    let n = f.status_rows(&t.task.id).await;
    let stale = f
        .svc
        .update(
            &id,
            upd(json!({"status": "in_progress", "effort": {"seconds": 12}})),
            &ui(),
            SubtaskOpts { at: Some(queued) },
        )
        .await
        .unwrap();
    assert_eq!(stale.status, SubtaskStatus::Done);
    assert_eq!(stale.effort.unwrap().input.seconds, 12);
    assert_eq!(f.status_rows(&t.task.id).await, n);
    let newer = f
        .svc
        .update(
            &id,
            upd(json!({"status": "in_progress"})),
            &ui(),
            SubtaskOpts { at: Some(at(-30)) },
        )
        .await
        .unwrap();
    assert_eq!(newer.status, SubtaskStatus::InProgress);
    assert_eq!(f.status_rows(&t.task.id).await, n + 1);
}

// Ported from app.test.ts "a live write to another field after the queued status does not drop it; the status row is
// dated"
#[tokio::test]
async fn live_write_to_another_field_does_not_drop_a_queued_status() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["s1"])).await;
    let id = t.subtasks[0].id.clone();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let queued = at(0); // queued behind other writes, then live writes land first
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    f.svc
        .update(&id, upd(json!({"notes": "live scratchpad"})), &ui(), opts())
        .await
        .unwrap();
    f.svc
        .update(&id, upd(json!({"files": ["a.ts"]})), &ui(), opts())
        .await
        .unwrap();
    let r = f
        .svc
        .update(
            &id,
            upd(json!({"status": "in_progress"})),
            &ui(),
            SubtaskOpts {
                at: Some(queued.clone()),
            },
        )
        .await
        .unwrap();
    assert_eq!(r.status, SubtaskStatus::InProgress);
    let row = f
        .activity(&t.task.id)
        .await
        .into_iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.status_changed")
        .unwrap();
    assert_eq!(row.created_at, queued);
    assert!(row.payload["recordedAt"].as_str().unwrap() > queued.as_str());
    // A replayed status older than that applied one is still skipped.
    let older = f
        .svc
        .update(
            &id,
            upd(json!({"status": "blocked"})),
            &ui(),
            SubtaskOpts { at: Some(at(5000)) },
        )
        .await
        .unwrap();
    assert_eq!(older.status, SubtaskStatus::InProgress);
}

// Ported from app.test.ts "sync: the guard applies per subtask; writes of one outage replayed in order all apply"
#[tokio::test]
async fn replayed_sync_guards_per_subtask_and_dates_created_rows() {
    let f = fx().await;
    let (_, t) = f.project_task(json!(["a", "b"])).await;
    let (a, b) = (t.subtasks[0].id.clone(), t.subtasks[1].id.clone());
    let nap = || tokio::time::sleep(std::time::Duration::from_millis(20));
    nap().await;
    let t0 = at(0);
    nap().await;
    // Live after the outage started: a was finished.
    f.svc
        .update(&a, upd(json!({"status": "done"})), &ui(), opts())
        .await
        .unwrap();
    nap().await;
    let t1 = at(0);
    nap().await;
    let t2 = at(0);
    let d = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [
                {"title": "a", "status": "in_progress"},
                {"title": "b", "status": "in_progress"},
                {"title": "c", "status": "in_progress"},
            ]})),
            &ui(),
            SubtaskOpts {
                at: Some(t0.clone()),
            },
        )
        .await
        .unwrap();
    let status = |d: &TaskDetail| {
        d.subtasks
            .iter()
            .map(|s| (s.title.clone(), s.status))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        status(&d),
        vec![
            ("a".to_string(), SubtaskStatus::Done),
            ("b".to_string(), SubtaskStatus::InProgress),
            ("c".to_string(), SubtaskStatus::InProgress),
        ]
    );
    assert_eq!(d.subtasks[2].updated_at, t0); // created by the replay: dated by it
    f.svc
        .update(
            &b,
            upd(json!({"notes": "step report"})),
            &ui(),
            SubtaskOpts { at: Some(t1) },
        )
        .await
        .unwrap();
    let done = f
        .svc
        .update(
            &b,
            upd(json!({"status": "done"})),
            &ui(),
            SubtaskOpts {
                at: Some(t2.clone()),
            },
        )
        .await
        .unwrap();
    assert_eq!(done.status, SubtaskStatus::Done);
    let done_c = f
        .svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "c", "status": "done"}]})),
            &ui(),
            SubtaskOpts { at: Some(t2) },
        )
        .await
        .unwrap();
    assert!(
        done_c
            .subtasks
            .iter()
            .all(|s| s.status == SubtaskStatus::Done)
    );
}

// Ported from app.test.ts "a write carrying the header (valid or not) is attributed to the agent but does not refresh
// its lastSeenAt"
#[tokio::test]
async fn replayed_write_is_attributed_but_does_not_touch_the_agent() {
    let f = fx().await;
    let (agent, p) = f.register("replayer").await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "subtasks": ["s1"]}),
            &ui(),
        )
        .await;
    let id = t.subtasks[0].id.clone();
    let seen = f.last_seen(&agent.id).await;
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let replayed = Actor {
        agent_id: Some(agent.id.clone()),
        via_mcp: false,
        replayed: true,
    };
    f.svc
        .update(
            &id,
            upd(json!({"status": "done"})),
            &replayed,
            SubtaskOpts { at: Some(at(0)) },
        )
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    f.svc
        .sync(
            &t.task.id,
            sync_in(json!({"items": [{"title": "s1", "status": "in_progress"}]})),
            &replayed,
            SubtaskOpts { at: Some(at(0)) },
        )
        .await
        .unwrap();
    assert_eq!(f.last_seen(&agent.id).await, seen);
    let row = f
        .activity(&t.task.id)
        .await
        .into_iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "subtask.status_changed")
        .unwrap();
    assert_eq!(row.agent_id.as_deref(), Some(agent.id.as_str()));
    // Control: the same write without the flag is a heartbeat.
    f.svc
        .update(
            &id,
            upd(json!({"title": "live"})),
            &Actor::agent(&agent.id),
            opts(),
        )
        .await
        .unwrap();
    assert_ne!(f.last_seen(&agent.id).await, seen);
}
