//! Ported from `labels.test.ts` (`labels service`, `task labels`, `reserved label name`). The cases that need the
//! template service (`template labels`) or the task list / page filters (`label filter`) belong to those ports.

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::tasks::TasksService;
use awm_db::Db;
use awm_shared::model_a::{Agent, Project, validate_new_label_name};
use awm_shared::model_b::TaskDetail;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<LabelsService>,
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
        svc: services.get::<LabelsService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn lbl(name: &str, color: Option<&str>) -> CreateLabelInput {
    serde_json::from_value(match color {
        Some(c) => json!({"name": name, "color": c}),
        None => json!({"name": name}),
    })
    .unwrap()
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

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn events(&self) -> Vec<ServerEvent> {
        self.events.lock().unwrap().clone()
    }

    fn has(&self, t: ServerEventType, project: &str) -> bool {
        self.events()
            .contains(&ServerEvent::new(t, project.to_string()))
    }

    async fn create(&self, project: &str, name: &str) -> Label {
        self.svc
            .create(project, lbl(name, None), &ui())
            .await
            .unwrap()
    }

    async fn task(&self, v: Value, actor: &Actor) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(v).unwrap(),
                actor,
                Default::default(),
            )
            .await
            .unwrap()
    }

    async fn try_task(&self, v: Value) -> Result<TaskDetail, AwmError> {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                Default::default(),
            )
            .await
    }

    async fn get(&self, id: &str) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .must_get(id, Default::default())
            .await
            .unwrap()
    }

    /// `[type, payload]` of the project's `label.*` rows, newest first.
    async fn label_activity(&self, project: &str) -> Vec<(String, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_project(project, 50, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                (
                    serde_json::to_value(a.activity_type)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                    Value::Object(a.payload),
                )
            })
            .filter(|(t, _)| t.starts_with("label."))
            .collect()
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

fn names(l: &[TaskLabelRefLike]) -> Vec<String> {
    l.iter().map(|x| x.0.clone()).collect()
}
type TaskLabelRefLike = (String, String);
fn task_labels(d: &TaskDetail) -> Vec<TaskLabelRefLike> {
    d.task
        .labels
        .iter()
        .map(|l| (l.name.clone(), l.id.clone()))
        .collect()
}

// Ported from labels.test.ts "creates labels with the first unused colour, unique case-insensitively, listed by name with live task counts"
#[tokio::test]
async fn creates_labels_with_the_first_unused_colour_unique_and_listed_with_live_task_counts() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let bug = f
        .svc
        .create(&project.id, lbl("bug", None), &actor)
        .await
        .unwrap();
    let docs = f
        .svc
        .create(&project.id, lbl("Docs", Some("blue")), &ui())
        .await
        .unwrap();
    let api = f.create(&project.id, "api").await;
    assert_eq!(
        [bug.color, docs.color, api.color],
        [LabelColor::Gray, LabelColor::Blue, LabelColor::Red]
    );
    let err = f
        .svc
        .create(&project.id, lbl("BUG", None), &ui())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("Label name already exists: BUG".into())
    );

    let t = f
        .task(
            json!({"projectId": project.id, "title": "T", "labels": ["BUG", "api"]}),
            &ui(),
        )
        .await;
    let trashed = f
        .task(
            json!({"projectId": project.id, "title": "U", "labels": ["bug"]}),
            &ui(),
        )
        .await;
    f.services
        .get::<TasksService>()
        .delete(&trashed.task.id, &ui())
        .await
        .unwrap();
    let listed: Vec<(String, i64)> = f
        .svc
        .list(&project.id)
        .await
        .unwrap()
        .into_iter()
        .map(|l| (l.name, l.task_count))
        .collect();
    assert_eq!(
        listed,
        vec![("api".into(), 1), ("bug".into(), 1), ("Docs".into(), 0)]
    );
    assert_eq!(names(&task_labels(&t)), vec!["api", "bug"]);
    assert_eq!(
        f.label_activity(&project.id).await[0],
        (
            "label.created".to_string(),
            json!({"name": "api", "color": "red"})
        )
    );
    assert!(f.label_activity(&project.id).await.contains(&(
        "label.created".to_string(),
        json!({"name": "bug", "color": "gray"})
    )));
    assert!(f.has(ServerEventType::LabelChanged, &project.id));
    // an agent actor is recorded on the row, the UI is not
    let rows = f
        .services
        .get::<ActivityService>()
        .list_for_project(&project.id, 50, None)
        .await
        .unwrap();
    let created_by = |n: &str| {
        rows.iter()
            .find(|a| a.activity_type == ActivityType::LabelCreated && a.payload["name"] == n)
            .unwrap()
            .agent_id
            .clone()
    };
    assert_eq!(created_by("bug"), Some(agent.id.clone()));
    assert_eq!(created_by("Docs"), None);
    assert!(matches!(
        f.svc.list("nope").await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from labels.test.ts "firstUnusedColor walks the palette and falls back to gray"
#[test]
fn first_unused_color_walks_the_palette_and_falls_back_to_gray() {
    assert_eq!(first_unused_color([]), LabelColor::Gray);
    assert_eq!(
        first_unused_color([LabelColor::Gray, LabelColor::Red]),
        LabelColor::Orange
    );
    let all: Vec<LabelColor> = LABEL_COLORS
        .iter()
        .map(|c| parse_color(c).unwrap())
        .collect();
    assert_eq!(first_unused_color(all), LabelColor::Gray);
}

// Ported from labels.test.ts "caps a project at 50 labels"
#[tokio::test]
async fn caps_a_project_at_the_label_maximum() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    for i in 0..MAX_LABELS_PER_PROJECT {
        f.create(&project.id, &format!("l{i}")).await;
    }
    let err = f
        .svc
        .create(&project.id, lbl("one more", None), &ui())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict(format!(
            "Too many labels in the project (max {MAX_LABELS_PER_PROJECT})"
        ))
    );
    let set: SetLabelInput =
        serde_json::from_value(json!({"projectId": project.id, "name": "one more"})).unwrap();
    assert!(matches!(
        f.svc.upsert_by_name(set, &ui()).await,
        Err(AwmError::Conflict(_))
    ));
}

// Ported from labels.test.ts "update diffs name/colour, emits task.changed only when tasks carry the label; no-op writes nothing"
#[tokio::test]
async fn update_diffs_and_emits_task_changed_only_when_tasks_carry_the_label() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let bug = f.create(&project.id, "bug").await;
    f.create(&project.id, "docs").await;
    f.clear();
    let same = f
        .svc
        .update(
            &bug.id,
            serde_json::from_value(json!({"name": "bug", "color": "gray"})).unwrap(),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(same, bug);
    assert!(f.events().is_empty());
    f.svc
        .update(
            &bug.id,
            serde_json::from_value(json!({"color": "red"})).unwrap(),
            &actor,
        )
        .await
        .unwrap();
    assert!(!f.has(ServerEventType::TaskChanged, &project.id));
    f.task(
        json!({"projectId": project.id, "title": "T", "labels": ["bug"]}),
        &ui(),
    )
    .await;
    f.clear();
    let renamed = f
        .svc
        .update(
            &bug.id,
            serde_json::from_value(json!({"name": "Defect"})).unwrap(),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(
        (renamed.name.as_str(), renamed.color),
        ("Defect", LabelColor::Red)
    );
    assert!(f.has(ServerEventType::LabelChanged, &project.id));
    assert!(f.has(ServerEventType::TaskChanged, &project.id));
    let acts = f.label_activity(&project.id).await;
    assert_eq!(
        acts[..2],
        [
            (
                "label.updated".to_string(),
                json!({"name": "Defect", "changed": ["name"]})
            ),
            (
                "label.updated".to_string(),
                json!({"name": "bug", "changed": ["color"]})
            ),
        ]
    );
    let err = f
        .svc
        .update(
            &bug.id,
            serde_json::from_value(json!({"name": "DOCS"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("Label name already exists: DOCS".into())
    );
    assert!(matches!(
        f.svc
            .update(
                "nope",
                serde_json::from_value(json!({"name": "x"})).unwrap(),
                &ui()
            )
            .await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from labels.test.ts "upsertByName keeps the colour when omitted; delete detaches tasks and counts them"
#[tokio::test]
async fn upsert_by_name_keeps_the_colour_and_delete_detaches_tasks() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let set = |v: Value| serde_json::from_value::<SetLabelInput>(v).unwrap();
    let (created, was_created) = f
        .svc
        .upsert_by_name(
            set(json!({"projectId": project.id, "name": "bug", "color": "pink"})),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(
        (created.name.as_str(), created.color, was_created),
        ("bug", LabelColor::Pink, true)
    );
    let (again, was_created) = f
        .svc
        .upsert_by_name(set(json!({"projectId": project.id, "name": "BUG"})), &actor)
        .await
        .unwrap();
    assert_eq!(
        (again.name.as_str(), again.color, was_created),
        ("bug", LabelColor::Pink, false)
    );
    let t = f
        .task(
            json!({"projectId": project.id, "title": "T", "labels": ["bug"]}),
            &ui(),
        )
        .await;
    let gone = f
        .task(
            json!({"projectId": project.id, "title": "U", "labels": ["bug"]}),
            &ui(),
        )
        .await;
    f.services
        .get::<TasksService>()
        .delete(&gone.task.id, &ui())
        .await
        .unwrap();
    f.clear();
    assert_eq!(
        f.svc
            .delete_by_name(&project.id, "Bug", &actor)
            .await
            .unwrap()
            .name,
        "bug"
    );
    // Undo data (time travel): the label id and every task that lost it, the trashed one included.
    let (kind, p) = f.label_activity(&project.id).await.remove(0);
    assert_eq!(kind, "label.deleted");
    assert_eq!(p["name"], "bug");
    assert_eq!(p["detachedTasks"], 1);
    assert_eq!(p["labelId"], json!(created.id));
    let mut ids: Vec<String> = p["taskIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    ids.sort();
    let mut want = vec![t.task.id.clone(), gone.task.id.clone()];
    want.sort();
    assert_eq!(ids, want);
    assert!(f.has(ServerEventType::LabelChanged, &project.id));
    assert!(f.has(ServerEventType::TaskChanged, &project.id));
    assert!(f.get(&t.task.id).await.task.labels.is_empty());
    assert_eq!(f.count("task_labels").await, 0);
    let err = f
        .svc
        .delete_by_name(&project.id, "bug", &ui())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Label not found: bug (none defined)");
}

// Ported from labels.test.ts "a trashed task keeps its labels and gets them back on restore"
#[tokio::test]
async fn a_trashed_task_keeps_its_labels_and_gets_them_back_on_restore() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    f.create(&project.id, "bug").await;
    let t = f
        .task(
            json!({"projectId": project.id, "title": "T", "labels": ["bug"]}),
            &ui(),
        )
        .await;
    let tasks = f.services.get::<TasksService>();
    tasks.delete(&t.task.id, &ui()).await.unwrap();
    assert_eq!(f.count("task_labels").await, 1);
    let restored = tasks.restore(&t.task.id, &ui()).await.unwrap();
    assert_eq!(names(&task_labels(&restored)), vec!["bug"]);
}

// Ported from labels.test.ts "create takes names (case-insensitive, deduped) or ids; names win; task.created lists the names"
#[tokio::test]
async fn task_create_takes_names_or_ids_and_names_win() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let bug = f.create(&project.id, "bug").await;
    let ui_l = f.create(&project.id, "UI").await;
    let a = f
        .task(
            json!({"projectId": project.id, "title": "A", "labels": ["ui", "BUG", "bug"], "labelIds": [ui_l.id]}),
            &actor,
        )
        .await;
    assert_eq!(
        a.task
            .labels
            .iter()
            .map(|l| (l.id.clone(), l.name.clone(), l.color))
            .collect::<Vec<_>>(),
        vec![
            (bug.id.clone(), "bug".into(), bug.color),
            (ui_l.id.clone(), "UI".into(), ui_l.color)
        ]
    );
    let created = a
        .activity
        .iter()
        .find(|x| x.activity_type == ActivityType::TaskCreated)
        .unwrap();
    assert_eq!(created.payload["labels"], json!(["UI", "bug"]));
    let b = f
        .task(
            json!({"projectId": project.id, "title": "B", "labelIds": [ui_l.id]}),
            &ui(),
        )
        .await;
    assert_eq!(names(&task_labels(&b)), vec!["UI"]);
    let c = f
        .task(json!({"projectId": project.id, "title": "C"}), &ui())
        .await;
    assert!(c.task.labels.is_empty());
    let created = c
        .activity
        .iter()
        .find(|x| x.activity_type == ActivityType::TaskCreated)
        .unwrap();
    assert!(!created.payload.contains_key("labels"));
}

// Ported from labels.test.ts "unknown name / id / other project fail before anything is written"
#[tokio::test]
async fn unknown_name_id_or_other_project_fail_before_anything_is_written() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let (_, other) = f.register("bob", "other").await;
    let foreign = f.create(&other.id, "foreign").await;
    let create = |extra: Value| {
        let mut v = json!({"projectId": project.id, "title": "X"});
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        v
    };
    let m = |r: Result<TaskDetail, AwmError>| r.unwrap_err().message().to_string();
    assert_eq!(
        m(f.try_task(create(json!({"labels": ["nope"]}))).await),
        "Label not found: nope (none defined)"
    );
    f.create(&project.id, "bug").await;
    f.create(&project.id, "api").await;
    assert_eq!(
        m(f.try_task(create(json!({"labels": ["bug", "nope"]}))).await),
        "Label not found: nope (available: api, bug)"
    );
    assert_eq!(
        m(f.try_task(create(json!({"labelIds": ["nope"]}))).await),
        "Label not found: nope"
    );
    assert_eq!(
        f.try_task(create(json!({"labelIds": [foreign.id]})))
            .await
            .unwrap_err(),
        AwmError::Conflict("Label foreign belongs to another project".into())
    );
    assert_eq!(f.count("tasks").await, 0);
}

// Ported from labels.test.ts "update replaces the set, [] clears, an equal set is a no-op; the diff goes into task.updated"
#[tokio::test]
async fn task_update_replaces_the_label_set_and_records_the_diff() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let bug = f.create(&project.id, "bug").await;
    let ui_l = f.create(&project.id, "UI").await;
    let api = f.create(&project.id, "api").await;
    let t = f
        .task(
            json!({"projectId": project.id, "title": "T", "labels": ["bug", "ui"]}),
            &ui(),
        )
        .await;
    let tasks = f.services.get::<TasksService>();
    let upd = |v: Value| serde_json::from_value(v).unwrap();
    let backdate = || async {
        awm_db::query("UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
            .bind(&t.task.id)
            .execute(f.ctx.db.pool())
            .await
            .unwrap();
    };
    backdate().await;
    let updated = tasks
        .update(
            &t.task.id,
            upd(json!({"labels": ["API", "bug"], "title": "T2"})),
            &actor,
        )
        .await
        .unwrap();
    // the set is returned by name
    assert_eq!(names(&task_labels(&updated)), vec!["api", "bug"]);
    assert!(updated.task.updated_at.as_str() > "2000-01-01T00:00:00.000Z");
    let mut before = vec![bug.id.clone(), ui_l.id.clone()];
    before.sort();
    let row = updated
        .activity
        .iter()
        .find(|x| x.activity_type == ActivityType::TaskUpdated)
        .unwrap();
    assert_eq!(
        Value::Object(row.payload.clone()),
        json!({
            "changed": ["title", "labels"],
            "labels": {"added": ["api"], "removed": ["UI"]},
            "before": {"title": "T", "labels": before}
        })
    );
    backdate().await;
    f.clear();
    let same = tasks
        .update(
            &t.task.id,
            upd(json!({"labelIds": [bug.id, api.id]})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(same.task.updated_at, "2000-01-01T00:00:00.000Z");
    assert!(f.events().is_empty());
    let cleared = tasks
        .update(&t.task.id, upd(json!({"labels": []})), &ui())
        .await
        .unwrap();
    assert!(cleared.task.labels.is_empty());
    let row = cleared
        .activity
        .iter()
        .find(|x| x.activity_type == ActivityType::TaskUpdated)
        .unwrap();
    let mut before = vec![api.id.clone(), bug.id.clone()];
    before.sort();
    assert_eq!(
        Value::Object(row.payload.clone()),
        json!({"changed": ["labels"], "labels": {"added": [], "removed": ["api", "bug"]}, "before": {"labels": before}})
    );
    let err = tasks
        .update(&t.task.id, upd(json!({"labels": ["nope"]})), &ui())
        .await
        .unwrap_err();
    assert_eq!(
        err.message(),
        "Label not found: nope (available: api, bug, UI)"
    );
    let last = tasks
        .update(&t.task.id, upd(json!({"labelIds": [ui_l.id]})), &ui())
        .await
        .unwrap();
    assert_eq!(names(&task_labels(&last)), vec!["UI"]);
}

// Ported from labels.test.ts "createMany applies labels per item"
#[tokio::test]
async fn create_many_applies_labels_per_item() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    f.create(&project.id, "bug").await;
    let r = f
        .services
        .get::<TasksService>()
        .create_many(
            serde_json::from_value(json!({"projectId": project.id, "tasks": [{"title": "A", "labels": ["bug"]}, {"title": "B"}]}))
                .unwrap(),
            &ui(),
            None,
        )
        .await
        .unwrap();
    let mut got = Vec::new();
    for t in &r.tasks {
        got.push(names(&task_labels(&f.get(&t.id).await)));
    }
    assert_eq!(got, vec![vec!["bug".to_string()], Vec::<String>::new()]);
}

// Ported from labels.test.ts "rejects none (any case) on create, rename and set_label input"
#[test]
fn rejects_the_reserved_name_none() {
    assert!(validate_new_label_name("None").is_err());
    assert!(validate_new_label_name(" none ").is_err());
    assert!(validate_new_label_name("nonexistent").is_ok());
}

// Not in labels.test.ts: resolve_names / resolve_ids as the other services call them.
#[tokio::test]
async fn resolve_names_and_ids_dedupe_in_input_order() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let (_, other) = f.register("bob", "other").await;
    let bug = f.create(&project.id, "bug").await;
    let ui_l = f.create(&project.id, "UI").await;
    let foreign = f.create(&other.id, "foreign").await;
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let got = f
        .svc
        .resolve_names(&project.id, &s(&["ui", "BUG", "bug"]))
        .await
        .unwrap();
    assert_eq!(
        got.iter().map(|l| l.id.clone()).collect::<Vec<_>>(),
        vec![ui_l.id.clone(), bug.id.clone()]
    );
    let got = f
        .svc
        .resolve_ids(
            &project.id,
            &[bug.id.clone(), bug.id.clone(), ui_l.id.clone()],
        )
        .await
        .unwrap();
    assert_eq!(got.len(), 2);
    assert!(
        f.svc
            .resolve_ids(&project.id, &[])
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        f.svc
            .resolve_ids(&project.id, std::slice::from_ref(&foreign.id))
            .await
            .unwrap_err(),
        AwmError::Conflict("Label foreign belongs to another project".into())
    );
}
