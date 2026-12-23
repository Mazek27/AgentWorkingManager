//! Ported lifecycle cases: delete / restore / bulk delete (services.test.ts, task-parent.test.ts, bulk.test.ts,
//! relations.test.ts "clone copies no relations"), clone (bulk.test.ts, task-parent.test.ts), archive done, add_links
//! and add_note (services.test.ts). Steps that need other services (update, subtasks.update, questions.ask,
//! counters.reserve) are replaced by raw SQL.

use super::*;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, crate::events::EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<TasksService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn changed(project: &str, task: &str, status: Status) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project);
    e.task_id = Some(task.into());
    e.status = Some(status);
    e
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

    async fn create(&self, v: Value) -> TaskDetail {
        self.svc
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                super::super::CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    /// The ids of a chain `L1 > L2 > ...` of `n` tasks.
    async fn chain(&self, project: &str, n: usize) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        for i in 1..=n {
            let mut v = json!({"projectId": project, "title": format!("L{i}")});
            if let Some(p) = ids.last() {
                v["parentId"] = json!(p);
            }
            ids.push(self.create(v).await.task.id);
        }
        ids
    }

    async fn detail(&self, id: &str) -> Value {
        serde_json::to_value(self.svc.must_get(id, Default::default()).await.unwrap()).unwrap()
    }

    async fn sql(&self, q: &str) {
        awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn scalar<T>(&self, q: &str) -> T
    where
        T: for<'r> awm_db::sqlx::Decode<'r, awm_db::sqlx::Sqlite>
            + awm_db::sqlx::Type<awm_db::sqlx::Sqlite>
            + Send
            + Unpin,
    {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn deleted_at(&self, id: &str) -> Option<String> {
        self.scalar(&format!("SELECT deleted_at FROM tasks WHERE id = '{id}'"))
            .await
    }

    /// Payloads of the task's activity rows of `kind`, newest first.
    async fn payloads(&self, task_id: &str, kind: &str) -> Vec<Value> {
        use crate::services::activity::ActivityService;
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 50, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| enum_str!(&a.activity_type) == kind)
            .map(|a| serde_json::to_value(a.payload).unwrap())
            .collect()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn events(&self) -> Vec<ServerEvent> {
        self.events.lock().unwrap().clone()
    }

    fn changed_ids(&self) -> Vec<String> {
        self.events()
            .into_iter()
            .filter(|e| e.r#type == ServerEventType::TaskChanged)
            .filter_map(|e| e.task_id)
            .collect()
    }
}

fn not_found(r: Result<impl std::fmt::Debug, AwmError>) -> String {
    match r.unwrap_err() {
        AwmError::NotFound(m) => m,
        e => panic!("expected NotFound, got {e:?}"),
    }
}

fn conflict(r: Result<impl std::fmt::Debug, AwmError>) -> String {
    match r.unwrap_err() {
        AwmError::Conflict(m) => m,
        e => panic!("expected Conflict, got {e:?}"),
    }
}

// --- delete / restore

// Ported from services.test.ts "delete moves the task to the trash (subtasks stay) and records task.deleted" and
// "throws NotFoundError for unknown ids" (delete)
#[tokio::test]
async fn delete_moves_to_trash_keeps_subtasks_and_records_activity() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": p.id, "title": "Doomed", "subtasks": ["a", "b"]}))
        .await;
    f.svc.delete(&t.task.id, &ui()).await.unwrap();
    assert!(
        f.svc
            .get(&t.task.id, Default::default())
            .await
            .unwrap()
            .is_none()
    );
    assert!(f.deleted_at(&t.task.id).await.is_some());
    assert_eq!(
        f.scalar::<i64>("SELECT count(*) FROM subtasks WHERE deleted_at IS NULL")
            .await,
        2
    );
    assert_eq!(
        f.payloads(&t.task.id, "task.deleted").await,
        [json!({"title": "Doomed"})]
    );
    assert!(not_found(f.svc.delete("nope", &ui()).await).contains("Task not found: nope"));
    // Deleting twice: the trashed task answers NotFound with the restore hint.
    assert!(
        not_found(f.svc.delete(&t.task.id, &ui()).await).contains("deleted; restore_task to undo")
    );
}

// Ported from task-parent.test.ts "trashes all live descendants with one stamp and restores them with the task"
#[tokio::test]
async fn delete_cascades_with_one_stamp_and_restore_brings_them_back() {
    let f = fx().await;
    let (agent, p) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let ids = f.chain(&p.id, 3).await;
    let (a, b, c) = (&ids[0], &ids[1], &ids[2]);
    let b2 = f
        .create(json!({"projectId": p.id, "title": "b2", "parentId": a}))
        .await
        .task
        .id;
    f.clear();
    f.svc.delete(a, &actor).await.unwrap();
    let stamp = f.deleted_at(a).await;
    assert!(stamp.is_some());
    for id in [b, c, &b2] {
        assert_eq!(f.deleted_at(id).await, stamp);
    }
    assert_eq!(
        f.payloads(a, "task.deleted").await,
        [json!({"title": "L1"})]
    );
    assert_eq!(
        f.payloads(b, "task.deleted").await,
        [json!({"title": "L2", "cascadeFrom": a})]
    );
    assert_eq!(
        f.payloads(c, "task.deleted").await,
        [json!({"title": "L3", "cascadeFrom": a})]
    );
    let changed_now = f.changed_ids();
    for id in [a, b, c, &b2] {
        assert!(changed_now.contains(id), "task.changed for {id}");
    }

    f.clear();
    f.svc.restore(a, &actor).await.unwrap();
    for id in [a, b, c, &b2] {
        assert_eq!(f.deleted_at(id).await, None);
    }
    assert_eq!(
        f.payloads(c, "task.restored").await,
        [json!({"title": "L3", "cascadeFrom": a})]
    );
    assert_eq!(
        f.payloads(a, "task.restored").await,
        [json!({"title": "L1"})]
    );
    let changed_now = f.changed_ids();
    for id in [a, b, c, &b2] {
        assert!(changed_now.contains(id), "task.changed for {id}");
    }
    let d = f.detail(c).await;
    let anc: Vec<&str> = d["ancestors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(anc, [a.as_str(), b.as_str()]);
}

// Ported from task-parent.test.ts "restore leaves a descendant trashed on its own before (and its subtree) in the trash"
#[tokio::test]
async fn restore_leaves_a_separately_trashed_subtree_in_the_trash() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let ids = f.chain(&p.id, 3).await;
    let (a, b, c) = (&ids[0], &ids[1], &ids[2]);
    let b2 = f
        .create(json!({"projectId": p.id, "title": "b2", "parentId": a}))
        .await
        .task
        .id;
    f.svc.delete(b, &ui()).await.unwrap(); // b and c, on their own
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE id IN ('{b}', '{c}')"
    ))
    .await;
    f.svc.delete(a, &ui()).await.unwrap(); // a and b2 (b is already in the trash)
    assert_eq!(f.payloads(b, "task.deleted").await.len(), 1);
    f.svc.restore(a, &ui()).await.unwrap();
    assert_eq!(f.deleted_at(a).await, None);
    assert_eq!(f.deleted_at(&b2).await, None);
    assert!(f.deleted_at(b).await.is_some());
    assert!(f.deleted_at(c).await.is_some());
    // Restoring b brings its own cascade (c) back.
    f.svc.restore(b, &ui()).await.unwrap();
    assert_eq!(f.deleted_at(c).await, None);
    assert_eq!(
        f.detail(a).await["childCounts"],
        json!({"total": 2, "done": 0})
    );
}

// Ported from task-parent.test.ts "shows no parent while the parent is in the trash, and the parent again after its restore"
#[tokio::test]
async fn restored_child_shows_no_parent_until_the_parent_returns() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let epic = f.create(json!({"projectId": p.id, "title": "Epic"})).await;
    let child = f
        .create(json!({"projectId": p.id, "title": "Child", "parentId": epic.task.id}))
        .await;
    f.svc.delete(&epic.task.id, &ui()).await.unwrap();
    f.svc.restore(&child.task.id, &ui()).await.unwrap();
    assert_eq!(f.detail(&child.task.id).await["parentId"], Value::Null);
    assert_eq!(f.detail(&child.task.id).await["ancestors"], json!([]));
    assert_eq!(
        f.scalar::<String>(&format!(
            "SELECT parent_id FROM tasks WHERE id = '{}'",
            child.task.id
        ))
        .await,
        epic.task.id
    );
    f.svc.restore(&epic.task.id, &ui()).await.unwrap();
    assert_eq!(
        f.detail(&child.task.id).await["parentId"],
        json!(epic.task.id)
    );
}

// Ported from task-parent.test.ts "emits task.changed for the parent on ... trash and restore"
#[tokio::test]
async fn delete_and_restore_emit_task_changed_for_the_parent() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let other = f.create(json!({"projectId": p.id, "title": "Other"})).await;
    let child = f
        .create(json!({"projectId": p.id, "title": "Child", "parentId": other.task.id}))
        .await;
    f.clear();
    f.svc.delete(&child.task.id, &ui()).await.unwrap();
    assert!(f.changed_ids().contains(&other.task.id));
    f.clear();
    f.svc.restore(&child.task.id, &ui()).await.unwrap();
    assert!(f.changed_ids().contains(&other.task.id));
}

#[tokio::test]
async fn restore_errors() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let t = f.create(json!({"projectId": p.id, "title": "T"})).await;
    assert_eq!(
        conflict(f.svc.restore(&t.task.id, &ui()).await),
        "Task is not deleted"
    );
    assert_eq!(
        not_found(f.svc.restore("nope", &ui()).await),
        "Task not found: nope"
    );
}

// Ported from services.test.ts "deleting a prerequisite hides its edge ...; restoring brings it back" (events) and
// "deleting the task keeps its questions (hidden) and emits question.changed for open ones"; the reservations are
// released as counters / path_reservations do
#[tokio::test]
async fn delete_wakes_dependents_questions_and_releases_reservations() {
    let f = fx().await;
    let (agent, p) = f.register("alice", "demo").await;
    let a = f.create(json!({"projectId": p.id, "title": "A"})).await;
    let c = f
        .create(json!({"projectId": p.id, "title": "C", "blockedBy": [a.task.id]}))
        .await;
    let ts = "2026-01-01T00:00:00.000Z";
    f.sql(&format!(
        "INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) \
         VALUES ('q1', '{}', '{}', 'why?', 'open', '{ts}', '{ts}')",
        p.id, a.task.id
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO number_reservations (id, project_id, counter, value, task_id, agent_id, status, created_at) \
         VALUES ('r1', '{}', 'migration', '0042', '{}', '{}', 'active', '{ts}')",
        p.id, a.task.id, agent.id
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO task_path_reservations (id, task_id, project_id, pattern, created_at) VALUES \
         ('pr1', '{0}', '{1}', 'src/a.ts', '{ts}'), ('pr2', '{0}', '{1}', 'src/**', '{ts}')",
        a.task.id, p.id
    ))
    .await;
    f.clear();
    f.svc.delete(&a.task.id, &ui()).await.unwrap();
    assert!(f.changed_ids().contains(&c.task.id));
    let mut q = ServerEvent::new(ServerEventType::QuestionChanged, p.id.clone());
    q.task_id = Some(a.task.id.clone());
    q.question_id = Some("q1".into());
    assert!(f.events().contains(&q));
    assert!(
        f.events()
            .iter()
            .any(|e| e.r#type == ServerEventType::ReservationChanged)
    );
    assert_eq!(
        f.scalar::<String>("SELECT status FROM number_reservations WHERE id = 'r1'")
            .await,
        "released"
    );
    assert_eq!(
        f.payloads(&a.task.id, "reservation.released").await,
        [
            json!({"counter": "migration", "value": "0042", "reservationId": "r1", "reason": "task_deleted"})
        ]
    );
    assert_eq!(
        f.scalar::<i64>("SELECT count(*) FROM task_path_reservations")
            .await,
        0
    );
    assert_eq!(
        f.payloads(&a.task.id, "task.paths_released").await,
        [json!({"patterns": ["src/a.ts", "src/**"], "reason": "task_deleted"})]
    );
    // The question stays; restoring wakes it again.
    assert_eq!(
        f.scalar::<String>("SELECT status FROM questions WHERE id = 'q1'")
            .await,
        "open"
    );
    f.clear();
    f.svc.restore(&a.task.id, &ui()).await.unwrap();
    assert!(f.events().contains(&q));
    assert!(f.changed_ids().contains(&c.task.id));
}

// --- bulk delete

// Ported from bulk.test.ts "moves every task to the trash in one transaction"
#[tokio::test]
async fn bulk_delete_is_all_or_nothing() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let a = f
        .create(json!({"projectId": p.id, "title": "A"}))
        .await
        .task
        .id;
    let b = f
        .create(json!({"projectId": p.id, "title": "B"}))
        .await
        .task
        .id;
    let input = |ids: Vec<&str>| BulkDeleteTasksInput {
        ids: ids.into_iter().map(String::from).collect(),
    };
    assert!(
        not_found(
            f.svc
                .bulk_delete(&p.id, &input(vec![&a, "nope"]), &ui())
                .await
        )
        .contains("nope")
    );
    assert_eq!(f.deleted_at(&a).await, None);
    let r = f
        .svc
        .bulk_delete(&p.id, &input(vec![&a, &b]), &ui())
        .await
        .unwrap();
    assert_eq!(r.changed, [a.clone(), b.clone()]);
    assert!(f.deleted_at(&a).await.is_some() && f.deleted_at(&b).await.is_some());
}

// Ported from task-parent.test.ts "bulk delete skips a target already trashed by an earlier target", and the
// other-project / duplicate id rules of `bulkTargets`
#[tokio::test]
async fn bulk_delete_skips_cascaded_targets_and_checks_the_project() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let ids = f.chain(&p.id, 3).await;
    let lone = f
        .create(json!({"projectId": p.id, "title": "lone"}))
        .await
        .task
        .id;
    let r = f
        .svc
        .bulk_delete(
            &p.id,
            &BulkDeleteTasksInput {
                ids: vec![ids[0].clone(), ids[2].clone(), lone.clone(), lone.clone()],
            },
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(r.changed, [ids[0].clone(), ids[2].clone(), lone.clone()]);
    for id in ids.iter().chain([&lone]) {
        assert!(f.deleted_at(id).await.is_some());
    }
    assert_eq!(
        f.payloads(&ids[2], "task.deleted").await,
        [json!({"title": "L3", "cascadeFrom": ids[0]})]
    );

    let (_, other) = f.register("bob", "other").await;
    let x = f
        .create(json!({"projectId": other.id, "title": "X"}))
        .await
        .task
        .id;
    let m = conflict(
        f.svc
            .bulk_delete(
                &p.id,
                &BulkDeleteTasksInput {
                    ids: vec![x.clone()],
                },
                &ui(),
            )
            .await,
    );
    assert_eq!(m, format!("Task #{x} belongs to another project"));
}

// --- clone

// Ported from bulk.test.ts "copies the task as a todo task with its subtasks, labels, milestone and dependencies, not
// its state" (the source's notes / summary / subtask status come from raw SQL; update and subtasks are not ported)
#[tokio::test]
async fn clone_copies_content_not_state() {
    let f = fx().await;
    let (agent, p) = f.register("alice", "demo").await;
    f.sql(&format!(
        "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('l1', '{}', 'bug', 'red', 't', 't')",
        p.id
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('m1', '{}', 'v1', 't', 't')",
        p.id
    ))
    .await;
    let dep = f.create(json!({"projectId": p.id, "title": "Dep"})).await;
    let src = f
        .create(json!({
            "projectId": p.id, "title": "Src", "description": "desc", "priority": "p1", "estimate": "M",
            "dueDate": "2026-10-20", "labels": ["bug"], "milestoneId": "m1", "blockedBy": [dep.task.id],
            "subtasks": ["one", {"title": "two", "estimate": "S", "model": "opus"}],
            "criteria": ["done when green"], "agentId": agent.id,
        }))
        .await;
    f.sql(&format!(
        "UPDATE tasks SET notes = 'secret', summary = '{{}}' WHERE id = '{}'",
        src.task.id
    ))
    .await;
    f.sql(&format!(
        "UPDATE subtasks SET status = 'done' WHERE task_id = '{}' AND title = 'one'",
        src.task.id
    ))
    .await;
    let copy = f
        .svc
        .clone_task(&src.task.id, &clone_in(json!({})), &Actor::agent(&agent.id))
        .await
        .unwrap();
    let d = serde_json::to_value(&copy).unwrap();
    assert_ne!(copy.task.id, src.task.id);
    for (k, v) in [
        ("title", json!("Copy: Src")),
        ("description", json!("desc")),
        ("status", json!("todo")),
        ("priority", json!("p1")),
        ("estimate", json!("M")),
        ("dueDate", Value::Null),
        ("milestoneId", json!("m1")),
        ("assignedAgentId", Value::Null),
        ("notes", Value::Null),
        ("summary", Value::Null),
        ("blockedBy", json!([dep.task.id])),
    ] {
        assert_eq!(d[k], v, "{k}");
    }
    assert_eq!(d["labels"][0]["name"], json!("bug"));
    let subs: Vec<(String, String, Value, Value)> = d["subtasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["title"].as_str().unwrap().into(),
                s["status"].as_str().unwrap().into(),
                s["estimate"].clone(),
                s["model"].clone(),
            )
        })
        .collect();
    assert_eq!(
        subs,
        [
            ("one".into(), "todo".into(), Value::Null, Value::Null),
            ("two".into(), "todo".into(), json!("S"), json!("opus"))
        ]
    );
    let crit = f
        .scalar::<String>(&format!(
            "SELECT group_concat(text || ':' || done) FROM task_criteria WHERE task_id = '{}'",
            copy.task.id
        ))
        .await;
    assert_eq!(crit, "done when green:0");
    assert_eq!(
        f.payloads(&copy.task.id, "task.created").await[0]["clonedFrom"],
        json!(src.task.id)
    );
    let agent_of_created: String = f
        .scalar(&format!(
            "SELECT agent_id FROM activity WHERE task_id = '{}' AND type = 'task.created'",
            copy.task.id
        ))
        .await;
    assert_eq!(agent_of_created, agent.id);
    assert!(f.changed_ids().contains(&copy.task.id));
}

// Ported from bulk.test.ts "takes a title and a milestone override (null = none)" and "does not copy the sprint"
#[tokio::test]
async fn clone_overrides_title_and_milestone_and_skips_the_sprint() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    f.sql(&format!(
        "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('m1', '{}', 'v1', 't', 't')",
        p.id
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) \
         VALUES ('sp1', '{}', 'S1', '2026-10-01', '2026-10-14', 'active', 't', 't')",
        p.id
    ))
    .await;
    let src = f
        .create(json!({"projectId": p.id, "title": "Src", "milestoneId": "m1", "sprintId": "sp1"}))
        .await;
    let c = f
        .svc
        .clone_task(
            &src.task.id,
            &clone_in(json!({"title": "New", "milestone": null})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(c.task.title, "New");
    assert_eq!(c.task.milestone_id, None);
    assert_eq!(c.task.sprint_id, None);
    let by_name = f
        .svc
        .clone_task(&src.task.id, &clone_in(json!({"milestone": "v1"})), &ui())
        .await
        .unwrap();
    assert_eq!(by_name.task.milestone_id.as_deref(), Some("m1"));
    assert!(
        not_found(f.svc.clone_task("nope", &clone_in(json!({})), &ui()).await)
            .contains("Task not found: nope")
    );
}

// Ported from task-parent.test.ts "clone copies the parent (a sibling) but not the children"
#[tokio::test]
async fn clone_is_a_sibling_without_children() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let epic = f.create(json!({"projectId": p.id, "title": "Epic"})).await;
    let child = f
        .create(json!({"projectId": p.id, "title": "Child", "parentId": epic.task.id}))
        .await;
    f.create(json!({"projectId": p.id, "title": "Grand", "parentId": child.task.id}))
        .await;
    let copy = f
        .svc
        .clone_task(&child.task.id, &clone_in(json!({})), &ui())
        .await
        .unwrap();
    assert_eq!(copy.task.parent_id.as_deref(), Some(epic.task.id.as_str()));
    assert!(copy.children.is_empty());
    let created = &f.payloads(&copy.task.id, "task.created").await[0];
    assert_eq!(created["parentId"], json!(epic.task.id));
    assert_eq!(created["clonedFrom"], json!(child.task.id));
    let top = f
        .svc
        .clone_task(&epic.task.id, &clone_in(json!({})), &ui())
        .await
        .unwrap();
    assert_eq!(top.task.parent_id, None);
}

// Ported from relations.test.ts "clone copies no relations"
#[tokio::test]
async fn clone_copies_no_relations() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let a = f.create(json!({"projectId": p.id, "title": "A"})).await;
    let b = f.create(json!({"projectId": p.id, "title": "B"})).await;
    f.sql(&format!(
        "INSERT INTO task_relations (task_id, related_task_id, kind, created_at) VALUES ('{}', '{}', 'relates', 't')",
        a.task.id, b.task.id
    ))
    .await;
    let copy = f
        .svc
        .clone_task(&a.task.id, &clone_in(json!({})), &ui())
        .await
        .unwrap();
    assert!(copy.relations.is_empty());
}

// --- archive

#[tokio::test]
async fn archive_done_archives_old_done_tasks_in_one_event_per_project() {
    let f = fx().await;
    let (_, p) = f.register("alice", "demo").await;
    let done = f
        .create(json!({"projectId": p.id, "title": "old done"}))
        .await
        .task
        .id;
    let fresh = f
        .create(json!({"projectId": p.id, "title": "fresh done"}))
        .await
        .task
        .id;
    let todo = f
        .create(json!({"projectId": p.id, "title": "todo"}))
        .await
        .task
        .id;
    f.sql(&format!(
        "UPDATE tasks SET status = 'done', updated_at = '2020-01-01T00:00:00.000Z' WHERE id = '{done}'"
    ))
    .await;
    f.sql(&format!(
        "UPDATE tasks SET status = 'done' WHERE id = '{fresh}'"
    ))
    .await;
    f.clear();
    let opts = ArchiveDoneOptions {
        project_id: Some(p.id.clone()),
        older_than_days: 7.0,
        auto: true,
    };
    assert_eq!(f.svc.archive_done(&opts, &ui()).await.unwrap(), 1);
    let archived =
        |id: &str| format!("SELECT archived_at IS NOT NULL FROM tasks WHERE id = '{id}'");
    assert!(f.scalar::<bool>(&archived(&done)).await);
    assert!(!f.scalar::<bool>(&archived(&fresh)).await);
    assert!(!f.scalar::<bool>(&archived(&todo)).await);
    assert_eq!(
        f.payloads(&done, "task.archived").await,
        [json!({"auto": true, "olderThanDays": 7})]
    );
    let ev = f.events();
    let kinds: Vec<_> = ev.iter().map(|e| e.r#type).collect();
    assert_eq!(
        kinds,
        [ServerEventType::TaskChanged, ServerEventType::ActivityAdded]
    );
    assert!(
        ev.iter()
            .all(|e| e.task_id.is_none() && e.project_id == p.id)
    );
    // 0 days: every done task; nothing left afterwards; an unknown project is NotFound.
    assert_eq!(
        f.svc
            .archive_done(
                &ArchiveDoneOptions {
                    older_than_days: 0.0,
                    ..opts.clone()
                },
                &ui()
            )
            .await
            .unwrap(),
        1
    );
    assert_eq!(f.svc.archive_done(&opts, &ui()).await.unwrap(), 0);
    let bad = ArchiveDoneOptions {
        project_id: Some("nope".into()),
        ..opts
    };
    assert!(not_found(f.svc.archive_done(&bad, &ui()).await).contains("Project not found"));
}

// --- links

async fn link_fx() -> (Fx, Agent, Project, TaskDetail) {
    let f = fx().await;
    let (agent, p) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": p.id, "title": "T", "subtasks": ["s1", "s2"]}))
        .await;
    f.clear();
    (f, agent, p, t)
}

fn clone_in(v: Value) -> CloneTaskInput {
    serde_json::from_value(v).unwrap()
}

fn links(v: Value) -> AddLinksInput {
    serde_json::from_value(v).unwrap()
}

// Ported from services.test.ts "add appends de-duplicated files and commits to a task and records links.changed"
#[tokio::test]
async fn add_links_appends_and_records_links_changed() {
    let (f, agent, p, t) = link_fx().await;
    let actor = Actor::agent(&agent.id);
    let opts = AddLinksOptions::default();
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"files": ["a.ts", "b.ts", "a.ts"], "commits": ["abc1234"]})),
            &actor,
            &opts,
        )
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&r).unwrap(),
        json!({"taskId": t.task.id, "subtaskId": null, "files": ["a.ts", "b.ts"], "commits": ["abc1234"],
               "prs": [], "added": {"files": ["a.ts", "b.ts"], "commits": ["abc1234"]}})
    );
    let again = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"files": ["b.ts", "c.ts"]})),
            &actor,
            &opts,
        )
        .await
        .unwrap();
    assert_eq!(again.files, ["a.ts", "b.ts", "c.ts"]);
    assert_eq!(
        serde_json::to_value(&again.added).unwrap(),
        json!({"files": ["c.ts"], "commits": []})
    );
    let d = f.detail(&t.task.id).await;
    assert_eq!(d["files"], json!(["a.ts", "b.ts", "c.ts"]));
    assert_eq!(d["commits"], json!(["abc1234"]));
    assert_eq!(d["status"], json!("todo"));
    assert_eq!(
        f.payloads(&t.task.id, "links.changed").await[0],
        json!({"subtaskId": null, "added": {"files": ["c.ts"], "commits": []},
               "removed": {"files": [], "commits": []},
               "before": {"files": ["a.ts", "b.ts"], "commits": ["abc1234"]}})
    );
    let agent_id: String = f
        .scalar(&format!(
            "SELECT agent_id FROM activity WHERE task_id = '{}' AND type = 'links.changed' ORDER BY rowid DESC",
            t.task.id
        ))
        .await;
    assert_eq!(agent_id, agent.id);
    assert!(
        f.events()
            .contains(&changed(&p.id, &t.task.id, Status::Todo))
    );
}

// Ported from services.test.ts "add on a subtask updates the subtask, bumps the task and emits subtask.changed + task.changed"
#[tokio::test]
async fn add_links_on_a_subtask() {
    let (f, _, p, t) = link_fx().await;
    let sub = &t.subtasks[0].id;
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"subtaskId": sub, "files": ["x.ts"], "commits": ["DEADBEEF"]})),
            &ui(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r.subtask_id.as_deref(), Some(sub.as_str()));
    assert_eq!(
        (r.files, r.commits),
        (vec!["x.ts".to_string()], vec!["deadbeef".to_string()])
    );
    let d = f.detail(&t.task.id).await;
    assert_eq!(d["files"], json!([]));
    let s = d["subtasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == json!(sub))
        .unwrap();
    assert_eq!(s["files"], json!(["x.ts"]));
    assert_eq!(s["commits"], json!(["deadbeef"]));
    assert_eq!(s["status"], json!("todo"));
    assert_eq!(
        f.payloads(&t.task.id, "links.changed").await[0]["subtaskId"],
        json!(sub)
    );
    let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, p.id.clone());
    e.task_id = Some(t.task.id.clone());
    e.subtask_id = Some(sub.clone());
    assert!(f.events().contains(&e));
    assert!(f.changed_ids().contains(&t.task.id));
}

// Ported from services.test.ts "lowercases commits and keeps the longer of prefix-matching SHAs"
#[tokio::test]
async fn add_links_keeps_the_longer_of_prefix_matching_shas() {
    let (f, _, _, t) = link_fx().await;
    let add = |c: Vec<String>| {
        let (svc, id) = (f.svc.clone(), t.task.id.clone());
        let input = links(json!({"commits": c}));
        async move {
            svc.add_links(&id, &input, &ui(), &AddLinksOptions::default())
                .await
                .unwrap()
        }
    };
    let full = "abcdef0123456789abcdef0123456789abcdef01";
    assert_eq!(add(vec!["abcdef0".into()]).await.commits, ["abcdef0"]);
    let r = add(vec![full.to_uppercase(), "1234567".into()]).await;
    assert_eq!(r.commits, [full, "1234567"]);
    assert_eq!(r.added.commits, [full, "1234567"]);
    let short = add(vec!["ABCDEF01".into()]).await;
    assert_eq!(short.commits, [full, "1234567"]);
    assert!(short.added.commits.is_empty());
}

// Ported from services.test.ts "a no-op add (all duplicates) records no activity and emits no events"
#[tokio::test]
async fn add_links_noop_records_nothing() {
    let (f, _, _, t) = link_fx().await;
    let o = AddLinksOptions::default();
    f.svc
        .add_links(
            &t.task.id,
            &links(json!({"files": ["a.ts"], "commits": ["abc1234"]})),
            &ui(),
            &o,
        )
        .await
        .unwrap();
    f.clear();
    let n = f.scalar::<i64>("SELECT count(*) FROM activity").await;
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"files": ["./a.ts"], "commits": ["ABC1234"]})),
            &ui(),
            &o,
        )
        .await
        .unwrap();
    assert!(r.added.files.is_empty() && r.added.commits.is_empty());
    assert_eq!(f.scalar::<i64>("SELECT count(*) FROM activity").await, n);
    assert!(f.events().is_empty());
}

// Ported from services.test.ts "normalises paths: ... absolute paths under rootPath become relative"
#[tokio::test]
async fn add_links_normalises_paths_under_the_root() {
    let (f, _, p, t) = link_fx().await;
    f.sql(&format!(
        "UPDATE projects SET root_path = 'C:\\Users\\me\\repo\\' WHERE id = '{}'",
        p.id
    ))
    .await;
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"files": [".\\src\\a.ts", "c:/users/ME/repo/src/b.ts", "C:\\Users\\me\\repo\\docs\\", "src//c.ts", "./src/a.ts"]})),
            &ui(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r.files, ["src/a.ts", "src/b.ts", "docs", "src/c.ts"]);
}

// Ported from services.test.ts "throws NotFoundError for an unknown task and for a subtask of another task" + the
// per-entity caps and the prs / subtaskId rules
#[tokio::test]
async fn add_links_errors() {
    let (f, _, p, t) = link_fx().await;
    let o = AddLinksOptions::default();
    assert!(
        not_found(
            f.svc
                .add_links("nope", &links(json!({"files": ["a"]})), &ui(), &o)
                .await
        )
        .contains("Task not found: nope")
    );
    let other = f
        .create(json!({"projectId": p.id, "title": "O", "subtasks": ["x"]}))
        .await;
    let foreign = &other.subtasks[0].id;
    assert_eq!(
        not_found(
            f.svc
                .add_links(
                    &t.task.id,
                    &links(json!({"subtaskId": foreign, "files": ["a"]})),
                    &ui(),
                    &o
                )
                .await
        ),
        format!("Subtask not found: {foreign}")
    );
    let msg = match f
        .svc
        .add_links(
            &t.task.id,
            &links(
                json!({"subtaskId": t.subtasks[0].id, "prs": ["https://github.com/a/b/pull/1"]}),
            ),
            &ui(),
            &o,
        )
        .await
        .unwrap_err()
    {
        AwmError::InvalidInput(m) => m,
        e => panic!("{e:?}"),
    };
    assert_eq!(msg, "prs are task-level: omit subtaskId");
    let many: Vec<String> = (0..=LINK_LIMITS.files_per_entity)
        .map(|i| format!("f{i}.ts"))
        .collect();
    assert_eq!(
        conflict(
            f.svc
                .add_links(&t.task.id, &links(json!({"files": many})), &ui(), &o)
                .await
        ),
        format!(
            "Too many files linked (max {})",
            LINK_LIMITS.files_per_entity
        )
    );
}

// Covers the PR source rows: the plugin source (REST) parses repo / number from the URL, a non-github URL stays manual
#[tokio::test]
async fn add_links_records_pr_sources() {
    let (f, _, _, t) = link_fx().await;
    let url = "https://github.com/acme/app/pull/12/files";
    let src = json!({"source": "plugin", "matchedKey": "AWM-1", "matchedIn": "branch"});
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"prs": [url], "prSource": src})),
            &ui(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r.prs, [url]);
    assert_eq!(
        f.payloads(&t.task.id, "pr.linked").await,
        [
            json!({"url": url, "repo": "acme/app", "number": 12, "title": null, "source": "plugin",
                "matchedKey": "AWM-1", "matchedIn": "branch"})
        ]
    );
    assert_eq!(
        f.scalar::<String>(
            "SELECT source || ':' || matched_key || ':' || matched_in FROM task_pr_sources"
        )
        .await,
        "plugin:AWM-1:branch"
    );
    // A prSource with two PRs is refused; a non-github URL stays a manual (source-less) link.
    let two = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"prs": ["https://x/1", "https://x/2"], "prSource": src})),
            &ui(),
            &AddLinksOptions::default(),
        )
        .await;
    assert!(matches!(two, Err(AwmError::InvalidInput(_))));
    f.svc
        .add_links(
            &t.task.id,
            &links(json!({"prs": ["https://example.com/pr/1"], "prSource": src})),
            &ui(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        f.scalar::<i64>("SELECT count(*) FROM task_pr_sources")
            .await,
        1
    );
}

// Covers `notePrChanges`: a removed PR gets a `removed_at` manual row, an added one a live manual row
#[tokio::test]
async fn note_pr_changes_marks_removed_and_manual() {
    let (f, _, _, t) = link_fx().await;
    let id = t.task.id.clone();
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    TasksService::note_pr_changes(&mut c, &id, &[], &["https://x/old".into()], "T1")
        .await
        .unwrap();
    drop(c);
    assert_eq!(
        f.scalar::<String>(
            "SELECT source || ':' || removed_at FROM task_pr_sources WHERE url = 'https://x/old'"
        )
        .await,
        "manual:T1"
    );
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    TasksService::note_pr_changes(&mut c, &id, &["https://x/old".into()], &[], "T2")
        .await
        .unwrap();
    drop(c);
    assert_eq!(
        f.scalar::<Option<String>>(
            "SELECT removed_at FROM task_pr_sources WHERE url = 'https://x/old'"
        )
        .await,
        None
    );
}

// Covers `upsertCommitMeta` precedence through `add_links`: plugin wins over manual, manual never overwrites
#[tokio::test]
async fn add_links_stores_commit_meta_by_precedence() {
    let (f, _, _, t) = link_fx().await;
    let add = |source, subject: &str| {
        let (svc, id) = (f.svc.clone(), t.task.id.clone());
        let input = links(
            json!({"commits": ["abc1234"], "commitMeta": [{"sha": "ABC1234", "subject": subject, "committedAt": "2026-01-01T02:00:00+02:00"}]}),
        );
        async move {
            svc.add_links(
                &id,
                &input,
                &ui(),
                &AddLinksOptions {
                    commit_meta_source: Some(source),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        }
    };
    add(CommitMetaSource::Manual, "first").await;
    assert_eq!(
        f.scalar::<String>(
            "SELECT subject || '|' || source || '|' || committed_at FROM commit_meta"
        )
        .await,
        "first|manual|2026-01-01T00:00:00.000Z"
    );
    add(CommitMetaSource::Plugin, "second").await;
    add(CommitMetaSource::Manual, "third").await;
    assert_eq!(
        f.scalar::<String>("SELECT subject || '|' || source FROM commit_meta")
            .await,
        "second|plugin"
    );
}

// Overlap warnings of the new files go through the overlap service the caller passes (http overlap-warnings.test.ts)
#[tokio::test]
async fn add_links_tx_returns_overlap_warnings() {
    let (f, agent, p, t) = link_fx().await;
    let other = f.create(json!({"projectId": p.id, "title": "O"})).await;
    f.sql(&format!(
        "UPDATE tasks SET status = 'in_progress', assigned_agent_id = '{}', files = '[\"shared.ts\"]' WHERE id = '{}'",
        agent.id, other.task.id
    ))
    .await;
    let overlap = f.services.get::<crate::services::overlap::OverlapService>();
    let (this, id, actor) = (f.svc.clone(), t.task.id.clone(), Actor::agent(&agent.id));
    let r = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                this.add_links_tx(
                    tx,
                    &id,
                    &links(json!({"files": ["shared.ts"]})),
                    &actor,
                    &AddLinksOptions::default(),
                    Some(&overlap),
                )
                .await
            })
        })
        .await
        .unwrap();
    assert_eq!(r.warnings.as_ref().map(Vec::len), Some(1));
}

// The public `add_links` passes the overlap service itself (AWM-815).
#[tokio::test]
async fn add_links_returns_overlap_warnings() {
    let (f, agent, p, t) = link_fx().await;
    let other = f.create(json!({"projectId": p.id, "title": "O"})).await;
    f.sql(&format!(
        "UPDATE tasks SET status = 'in_progress', assigned_agent_id = '{}', files = '[\"shared.ts\"]' WHERE id = '{}'",
        agent.id, other.task.id
    ))
    .await;
    let r = f
        .svc
        .add_links(
            &t.task.id,
            &links(json!({"files": ["shared.ts"]})),
            &Actor::agent(&agent.id),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r.warnings.as_ref().map(Vec::len), Some(1));
}

// --- notes

// Ported from services.test.ts "addNote writes note entries (task and subtask) and leaves the notes scratchpad alone"
#[tokio::test]
async fn add_note_writes_entries_for_task_and_subtask() {
    let (f, agent, p, t) = link_fx().await;
    let note = |text: &str, sub: Option<&str>| AddNoteInput {
        text: text.into(),
        subtask_id: sub.map(String::from),
    };
    f.svc
        .add_note(&t.task.id, &note("first", None), &ui(), None)
        .await
        .unwrap();
    let d = f
        .svc
        .add_note(
            &t.task.id,
            &note("second", None),
            &Actor::agent(&agent.id),
            None,
        )
        .await
        .unwrap();
    let d = serde_json::to_value(&d).unwrap();
    assert_eq!(d["notes"], Value::Null);
    // The detail's `noteEntries` come with the note_entries wiring of the read step (empty until then): read the rows.
    let rows: String = f
        .scalar(&format!(
            "SELECT group_concat(body || '|' || COALESCE(agent_name, '') || '|' || COALESCE(subtask_id, ''), ';') \
             FROM (SELECT * FROM note_entries WHERE task_id = '{}' ORDER BY rowid)",
            t.task.id
        ))
        .await;
    assert_eq!(rows, "first||;second|alice|");
    let entry_id: String = f
        .scalar("SELECT id FROM note_entries WHERE body = 'second'")
        .await;
    assert_eq!(
        f.payloads(&t.task.id, "note.added").await[0],
        json!({"text": "second", "subtaskId": null, "entryId": entry_id})
    );

    f.clear();
    let sub = &t.subtasks[0].id;
    let d2 = f
        .svc
        .add_note(&t.task.id, &note("on sub", Some(sub)), &ui(), None)
        .await
        .unwrap();
    let d2 = serde_json::to_value(&d2).unwrap();
    assert_eq!(d2["subtasks"][0]["notes"], Value::Null);
    let last: String = f
        .scalar("SELECT body || '|' || subtask_id || '|' || COALESCE(agent_id, 'null') FROM note_entries WHERE body = 'on sub'")
        .await;
    assert_eq!(last, format!("on sub|{sub}|null"));
    let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, p.id.clone());
    e.task_id = Some(t.task.id.clone());
    e.subtask_id = Some(sub.clone());
    assert!(f.events().contains(&e));
    assert!(f.changed_ids().contains(&t.task.id));
}

// Ported from services.test.ts "throws NotFoundError for unknown ids" (addNote) and the subtask rules of
// note-entries.add; a replayed note dates the entry and the activity row
#[tokio::test]
async fn add_note_errors_and_replayed_time() {
    let (f, _, _, t) = link_fx().await;
    let note = |sub: Option<&str>| AddNoteInput {
        text: "x".into(),
        subtask_id: sub.map(String::from),
    };
    assert!(
        not_found(f.svc.add_note("nope", &note(None), &ui(), None).await)
            .contains("Task not found: nope")
    );
    assert!(
        not_found(
            f.svc
                .add_note(&t.task.id, &note(Some("nope")), &ui(), None)
                .await
        )
        .contains("Subtask not found: nope")
    );
    let sid = &t.subtasks[0].id;
    f.sql(&format!(
        "UPDATE subtasks SET deleted_at = 't' WHERE id = '{sid}'"
    ))
    .await;
    assert!(
        not_found(
            f.svc
                .add_note(&t.task.id, &note(Some(sid)), &ui(), None)
                .await
        )
        .contains("deleted; restore_task with subtaskId to undo")
    );
    let at = "2026-01-02T03:04:05.000Z";
    let e = f
        .svc
        .add_note_entry(&t.task.id, &note(None), &ui(), Some(at))
        .await
        .unwrap();
    assert_eq!(e.created_at, at);
    assert_eq!(
        f.scalar::<String>("SELECT created_at FROM activity WHERE type = 'note.added'")
            .await,
        at
    );
}
