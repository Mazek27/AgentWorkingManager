//! Ported create / read cases of `task-keys.test.ts`, `task-parent.test.ts`, `tasks.template-merge.test.ts` and
//! `services.test.ts` (`tasks`, `task dependencies`, `tasks.createMany`). Steps of a case that need a later step
//! (update, delete, restore, clone, list, page) are replaced by raw SQL or left out (named in the comment).

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::projects::UpdateOpts;
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_c::CreateTasksResult;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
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

    async fn project(&self, name: &str) -> Project {
        self.services
            .get::<ProjectsService>()
            .create(
                serde_json::from_value(json!({"name": name})).unwrap(),
                &ui(),
            )
            .await
            .unwrap()
    }

    async fn update_project(&self, id: &str, v: Value) {
        self.services
            .get::<ProjectsService>()
            .update(
                id,
                serde_json::from_value(v).unwrap(),
                &ui(),
                UpdateOpts::default(),
            )
            .await
            .unwrap();
    }

    async fn try_create(&self, v: Value, actor: &Actor) -> Result<TaskDetail, AwmError> {
        self.svc
            .create(
                serde_json::from_value(v).unwrap(),
                actor,
                CreateOpts::default(),
            )
            .await
    }

    async fn create(&self, v: Value, actor: &Actor) -> TaskDetail {
        self.try_create(v, actor).await.unwrap()
    }

    async fn try_many(&self, v: Value, actor: &Actor) -> Result<CreateTasksResult, AwmError> {
        self.svc
            .create_many(serde_json::from_value(v).unwrap(), actor, None)
            .await
    }

    async fn get(&self, id: &str) -> TaskDetail {
        self.svc
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }

    async fn sql(&self, q: &str) {
        awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn count(&self, table: &str) -> i64 {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
            "SELECT COUNT(*) FROM {table}"
        )))
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn raw_parent(&self, id: &str) -> Option<String> {
        awm_db::sqlx::query_scalar("SELECT parent_id FROM tasks WHERE id = ?")
            .bind(id)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    /// Payloads of the task's activity rows of `kind`, newest first.
    async fn payloads(&self, task_id: &str, kind: &str) -> Vec<Value> {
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

    /// The stored payload text of the task's `task.created` row (key order).
    async fn created_text(&self, task_id: &str) -> String {
        awm_db::sqlx::query_scalar(
            "SELECT payload FROM activity WHERE task_id = ? AND type = 'task.created'",
        )
        .bind(task_id)
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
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

    /// A template row (`templates.create` is not ported yet).
    async fn template(&self, project_id: &str, name: &str, v: Value) {
        let steps: Vec<Value> = v["steps"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|s| match s {
                Value::String(t) => json!({"title": t, "estimate": null, "model": null}),
                o => json!({"title": o["title"], "estimate": o.get("estimate").cloned().unwrap_or(Value::Null),
                            "model": o.get("model").cloned().unwrap_or(Value::Null)}),
            })
            .collect();
        let text = |k: &str| v.get(k).cloned().unwrap_or(json!([])).to_string();
        awm_db::sqlx::query(
            "INSERT INTO task_templates (id, project_id, name, created_at, updated_at, label_ids, task_description, \
             criteria, priority, estimate, steps, params, verification) VALUES (?, ?, ?, 't', 't', '[]', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(crate::util::new_id())
        .bind(project_id)
        .bind(name)
        .bind(v["taskDescription"].as_str())
        .bind(text("criteria"))
        .bind(v["priority"].as_str())
        .bind(v.get("estimate").map(Value::to_string))
        .bind(Value::Array(steps).to_string())
        .bind(text("params"))
        .bind(text("verification"))
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
    }

    async fn milestone(&self, project_id: &str, name: &str) -> String {
        let id = crate::util::new_id();
        self.sql(&format!(
            "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('{id}', '{project_id}', '{name}', 't', 't')"
        ))
        .await;
        id
    }

    async fn trash(&self, id: &str) {
        self.sql(&format!(
            "UPDATE tasks SET deleted_at = '{}' WHERE id = '{id}'",
            now()
        ))
        .await;
    }
}

fn msg(e: AwmError) -> String {
    e.message().to_string()
}

fn conflict(r: Result<impl std::fmt::Debug, AwmError>) -> String {
    match r.unwrap_err() {
        AwmError::Conflict(m) => m,
        e => panic!("expected Conflict, got {e:?}"),
    }
}

fn not_found(r: Result<impl std::fmt::Debug, AwmError>) -> String {
    match r.unwrap_err() {
        AwmError::NotFound(m) => m,
        e => panic!("expected NotFound, got {e:?}"),
    }
}

fn changed(project: &str, task: &str, status: Status) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project);
    e.task_id = Some(task.into());
    e.status = Some(status);
    e
}

// --- services.test.ts "tasks"

// Ported from services.test.ts "create with subtasks returns detail with counts, activity and events"
#[tokio::test]
async fn create_with_subtasks_returns_detail_counts_activity_events() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let t = f
        .create(
            json!({"projectId": project.id, "title": "Build", "subtasks": ["one", "two"], "agentId": agent.id}),
            &Actor::agent(&agent.id),
        )
        .await;
    assert_eq!(
        (t.task.title.as_str(), t.task.status),
        ("Build", Status::Todo)
    );
    assert_eq!(t.task.assigned_agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(t.task.position, 1);
    assert_eq!(t.task.assigned_agent.as_ref().unwrap().name, "alice");
    assert_eq!(
        serde_json::to_value(t.task.subtask_counts).unwrap(),
        json!({"total": 2, "todo": 2, "in_progress": 0, "done": 0, "blocked": 0})
    );
    let subs: Vec<(&str, i64)> = t
        .subtasks
        .iter()
        .map(|s| (s.title.as_str(), s.position))
        .collect();
    assert_eq!(subs, [("one", 1), ("two", 2)]);
    let mut types: Vec<String> = t
        .activity
        .iter()
        .map(|a| enum_str!(&a.activity_type))
        .collect();
    types.sort();
    assert_eq!(
        types,
        ["subtask.created", "subtask.created", "task.created"]
    );
    let created = t
        .activity
        .iter()
        .find(|a| enum_str!(&a.activity_type) == "task.created")
        .unwrap();
    assert_eq!(created.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(created.agent_name.as_deref(), Some("alice"));
    assert_eq!(created.payload["title"], json!("Build"));
    assert_eq!(created.payload["subtaskCount"], json!(2));
    let events = f.events();
    assert!(events.contains(&changed(&project.id, &t.task.id, Status::Todo)));
    let mut added = ServerEvent::new(ServerEventType::ActivityAdded, project.id.clone());
    added.task_id = Some(t.task.id.clone());
    let all_added: Vec<&ServerEvent> = events
        .iter()
        .filter(|e| e.r#type == ServerEventType::ActivityAdded)
        .collect();
    assert_eq!(all_added, [&added]);

    let second = f
        .create(json!({"projectId": project.id, "title": "Next"}), &ui())
        .await;
    assert_eq!(second.task.position, 2);
}

// Ported from services.test.ts "throws NotFoundError for unknown ids" (create / get; update, delete, addNote and
// subtasks belong to later steps)
#[tokio::test]
async fn unknown_ids_are_not_found_and_write_nothing() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    assert!(
        f.svc
            .get("nope", GetTaskOptions::default())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        not_found(
            f.try_create(json!({"projectId": "nope", "title": "x"}), &ui())
                .await
        ),
        "Project not found: nope"
    );
    assert_eq!(
        not_found(
            f.try_create(
                json!({"projectId": project.id, "title": "x", "agentId": "ghost"}),
                &ui()
            )
            .await
        ),
        "Agent not found: ghost"
    );
    assert_eq!(f.count("tasks").await, 0);
}

// Ported from task-keys.test.ts "numbers tasks per project, never reuses a number, ..." (create / createMany parts;
// delete, purge, clone and restore belong to later steps)
#[tokio::test]
async fn numbers_tasks_per_project() {
    let f = fx().await;
    let p = f.project("AgentWorkingManager").await;
    let q = f.project("Other").await;
    let a = f
        .create(json!({"projectId": p.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(json!({"projectId": p.id, "title": "B"}), &ui())
        .await;
    assert_eq!(
        (
            a.task.number,
            a.task.key.as_deref(),
            b.task.number,
            b.task.key.as_deref()
        ),
        (Some(1), Some("AWM-1"), Some(2), Some("AWM-2"))
    );
    let o = f
        .create(json!({"projectId": q.id, "title": "Q"}), &ui())
        .await;
    assert_eq!(o.task.key.as_deref(), Some("OTH-1"));
    assert_eq!(
        f.payloads(&a.task.id, "task.created").await[0]["key"],
        json!("AWM-1")
    );
    // A purged task's number is not reused.
    f.sql(&format!("DELETE FROM tasks WHERE id = '{}'", b.task.id))
        .await;
    let c = f
        .create(json!({"projectId": p.id, "title": "C"}), &ui())
        .await;
    assert_eq!(c.task.key.as_deref(), Some("AWM-3"));
    let bulk = f
        .try_many(
            json!({"projectId": p.id, "tasks": [{"title": "D", "key": "d"}, {"title": "E"}]}),
            &ui(),
        )
        .await
        .unwrap();
    let keys: Vec<(Option<&str>, Option<&str>)> = bulk
        .tasks
        .iter()
        .map(|t| {
            (
                t.key.as_deref(),
                t.task_key.as_ref().and_then(|k| k.as_deref()),
            )
        })
        .collect();
    assert_eq!(keys, [(Some("d"), Some("AWM-4")), (None, Some("AWM-5"))]);
}

// Ported from task-keys.test.ts "lifts a counter that fell behind (a task an older server inserted) ..."
#[tokio::test]
async fn lifts_a_counter_that_fell_behind() {
    let f = fx().await;
    let p = f.project("demo").await;
    f.create(json!({"projectId": p.id, "title": "A"}), &ui())
        .await;
    f.sql(&format!(
        "UPDATE tasks SET number = 7 WHERE project_id = '{}'",
        p.id
    ))
    .await;
    let b = f
        .create(json!({"projectId": p.id, "title": "B"}), &ui())
        .await;
    assert_eq!(b.task.number, Some(8));
}

// Ported from task-keys.test.ts "resolveRef: an id, a key in any case, a deleted task; anything else unchanged"
// (the delete is a raw `deleted_at`)
#[tokio::test]
async fn resolve_ref_ids_keys_and_deleted_tasks() {
    let f = fx().await;
    let p = f.project("AgentWorkingManager").await;
    let a = f
        .create(json!({"projectId": p.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(
            json!({"projectId": p.id, "title": "B", "blockedBy": [a.task.id]}),
            &ui(),
        )
        .await;
    assert_eq!(f.svc.resolve_ref(&a.task.id).await.unwrap(), a.task.id);
    assert_eq!(f.svc.resolve_ref("AWM-1").await.unwrap(), a.task.id);
    assert_eq!(f.svc.resolve_ref(" awm-2 ").await.unwrap(), b.task.id);
    assert_eq!(
        serde_json::to_value(&f.get(&b.task.id).await.blocked_by_tasks).unwrap(),
        json!([{"id": a.task.id, "key": "AWM-1", "title": "A", "status": "todo"}])
    );
    f.trash(&b.task.id).await;
    assert_eq!(f.svc.resolve_ref("AWM-2").await.unwrap(), b.task.id);
    assert!(f.svc.find_ref("AWM-2").await.unwrap().is_none());
    assert_eq!(
        f.svc.find_ref("awm-1").await.unwrap().unwrap().id,
        a.task.id
    );
    for r in ["AWM-99", "XYZ-1", "nope"] {
        assert_eq!(f.svc.resolve_ref(r).await.unwrap(), r);
    }
    f.update_project(&p.id, json!({"key": "NEW"})).await;
    assert_eq!(f.svc.resolve_ref("AWM-1").await.unwrap(), "AWM-1"); // no alias after a rename
    assert_eq!(f.svc.resolve_ref("new-1").await.unwrap(), a.task.id);
    assert_eq!(f.get(&a.task.id).await.task.key.as_deref(), Some("NEW-1"));
}

// Ported from task-keys.test.ts "parentId: create, update, bulk update, create_tasks and the parent filter accept a
// task key" (create and createMany parts)
#[tokio::test]
async fn parent_id_accepts_a_task_key() {
    let f = fx().await;
    let p = f.project("AgentWorkingManager").await;
    let epic = f
        .create(json!({"projectId": p.id, "title": "Epic"}), &ui())
        .await; // AWM-1
    f.create(json!({"projectId": p.id, "title": "Other epic"}), &ui())
        .await; // AWM-2
    let child = f
        .create(
            json!({"projectId": p.id, "title": "Child", "parentId": "awm-1"}),
            &ui(),
        )
        .await;
    assert_eq!(child.task.parent_id.as_deref(), Some(epic.task.id.as_str()));
    assert_eq!(
        f.payloads(&child.task.id, "task.created").await[0]["parentId"],
        json!(epic.task.id)
    );
    // A batch key wins over an equal task key; otherwise the key resolves.
    let bulk = f
        .try_many(
            json!({"projectId": p.id, "tasks": [
                {"title": "Batch epic", "key": "AWM-2"},
                {"title": "Under batch epic", "parentId": "AWM-2"},
                {"title": "Under AWM-1", "parentId": "awm-1"},
            ]}),
            &ui(),
        )
        .await
        .unwrap();
    let ids: Vec<&str> = bulk.tasks.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(f.get(ids[1]).await.task.parent_id.as_deref(), Some(ids[0]));
    assert_eq!(
        f.get(ids[2]).await.task.parent_id.as_deref(),
        Some(epic.task.id.as_str())
    );
}

// --- task-parent.test.ts

// Ported from task-parent.test.ts "creates a child under a parent, records parentId in task.created, ..." (create part)
#[tokio::test]
async fn creates_a_child_and_records_parent_id() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let epic = f
        .create(json!({"projectId": project.id, "title": "Epic"}), &ui())
        .await;
    let child = f
        .create(
            json!({"projectId": project.id, "title": "Child", "parentId": epic.task.id}),
            &Actor::agent(&agent.id),
        )
        .await;
    assert_eq!(child.task.parent_id.as_deref(), Some(epic.task.id.as_str()));
    let created = &f.payloads(&child.task.id, "task.created").await[0];
    assert_eq!(
        (&created["title"], &created["parentId"]),
        (&json!("Child"), &json!(epic.task.id))
    );
    let other = f
        .create(json!({"projectId": project.id, "title": "Other"}), &ui())
        .await;
    assert!(
        f.payloads(&other.task.id, "task.created").await[0]
            .get("parentId")
            .is_none()
    );
}

// Ported from task-parent.test.ts "refuses itself, another project, an unknown or trashed parent" (create parts)
#[tokio::test]
async fn refuses_another_project_unknown_or_trashed_parent() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let (_, other) = f.register("bob", "other").await;
    f.create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let foreign = f
        .create(json!({"projectId": other.id, "title": "F"}), &ui())
        .await;
    let trashed = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    f.trash(&trashed.task.id).await;
    assert_eq!(
        conflict(
            f.try_create(
                json!({"projectId": project.id, "title": "X", "parentId": foreign.task.id}),
                &ui()
            )
            .await
        ),
        format!("Task #{} belongs to another project", foreign.task.id)
    );
    assert_eq!(
        not_found(
            f.try_create(
                json!({"projectId": project.id, "title": "X", "parentId": "nope"}),
                &ui()
            )
            .await
        ),
        "Task not found: nope"
    );
    let m = not_found(
        f.try_create(
            json!({"projectId": project.id, "title": "Y", "parentId": trashed.task.id}),
            &ui(),
        )
        .await,
    );
    assert!(m.contains("restore"), "{m}");
    // Nothing was written by the failing creates.
    assert_eq!(f.count("tasks").await, 3);
    let own = TasksService::assert_parent(
        &mut f.ctx.db.pool().acquire().await.unwrap(),
        Some(&foreign.task.id),
        &other.id,
        &foreign.task.id,
    )
    .await;
    assert_eq!(
        conflict(own),
        format!("Task #{} cannot be its own parent", foreign.task.id)
    );
}

/// A chain of `n` tasks, each the child of the previous one; ids root first.
async fn chain(f: &Fx, project_id: &str, n: usize, prefix: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for i in 1..=n {
        let mut v = json!({"projectId": project_id, "title": format!("{prefix}{i}")});
        if let Some(last) = ids.last() {
            v["parentId"] = json!(last);
        }
        ids.push(f.create(v, &ui()).await.task.id);
    }
    ids
}

// Ported from task-parent.test.ts "refuses cycles with the path, walking trashed rows too" (the update is
// `assert_parent` on the stored rows)
#[tokio::test]
async fn refuses_parent_cycles_with_the_path() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let ids = chain(&f, &project.id, 3, "L").await;
    let (a, b, c) = (&ids[0], &ids[1], &ids[2]);
    let mut conn = f.ctx.db.pool().acquire().await.unwrap();
    let r = TasksService::assert_parent(&mut conn, Some(a), &project.id, b).await;
    assert_eq!(conflict(r), format!("Parent cycle: #{a} -> #{b} -> #{a}"));
    let r = TasksService::assert_parent(&mut conn, Some(a), &project.id, c).await;
    assert_eq!(
        conflict(r),
        format!("Parent cycle: #{a} -> #{c} -> #{b} -> #{a}")
    );
}

// Ported from task-parent.test.ts "nests at most 5 levels, counting the moved subtree" (create part and ancestors;
// the subtree move is `assert_parent`)
#[tokio::test]
async fn nests_at_most_max_depth_levels() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let ids = chain(&f, &project.id, MAX_TASK_DEPTH as usize, "L").await;
    let last = ids.last().unwrap();
    let anc: Vec<String> = f
        .get(last)
        .await
        .ancestors
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(anc, ids[..ids.len() - 1]);
    let message = format!("Tasks nest at most {MAX_TASK_DEPTH} levels");
    assert_eq!(
        conflict(
            f.try_create(
                json!({"projectId": project.id, "title": "deep", "parentId": last}),
                &ui()
            )
            .await
        ),
        message
    );
    let sub = chain(&f, &project.id, 2, "S").await;
    let mut conn = f.ctx.db.pool().acquire().await.unwrap();
    let r = TasksService::assert_parent(&mut conn, Some(&sub[0]), &project.id, &ids[3]).await;
    assert_eq!(conflict(r), message);
    TasksService::assert_parent(&mut conn, Some(&sub[0]), &project.id, &ids[2])
        .await
        .unwrap();
}

// Ported from task-parent.test.ts "counts live children (archived as done, trashed excluded) and lists ancestors /
// children" (archive and trash are raw SQL; the list part belongs to task_queries)
#[tokio::test]
async fn counts_live_children_and_lists_ancestors_children() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let pid = project.id.as_str();
    let epic = f
        .create(json!({"projectId": pid, "title": "Epic"}), &ui())
        .await
        .task
        .id;
    let c1 = f
        .create(
            json!({"projectId": pid, "title": "c1", "parentId": epic}),
            &ui(),
        )
        .await
        .task
        .id;
    f.create(
        json!({"projectId": pid, "title": "c2", "parentId": epic, "status": "done"}),
        &ui(),
    )
    .await;
    let c3 = f
        .create(
            json!({"projectId": pid, "title": "c3", "parentId": epic, "status": "done"}),
            &ui(),
        )
        .await
        .task
        .id;
    let c4 = f
        .create(
            json!({"projectId": pid, "title": "c4", "parentId": epic}),
            &ui(),
        )
        .await
        .task
        .id;
    let grand = f
        .create(
            json!({"projectId": pid, "title": "g", "parentId": c1}),
            &ui(),
        )
        .await
        .task
        .id;
    f.sql(&format!(
        "UPDATE tasks SET archived_at = 'x' WHERE id = '{c3}'"
    ))
    .await;
    f.trash(&c4).await;

    let detail = f.get(&epic).await;
    assert_eq!(
        (
            detail.task.child_counts.total,
            detail.task.child_counts.done
        ),
        (3, 2)
    );
    assert!(detail.ancestors.is_empty());
    let titles: Vec<&str> = detail.children.iter().map(|t| t.title.as_str()).collect();
    assert_eq!(titles, ["c1", "c2", "c3"]);
    let c1d = f.get(&c1).await;
    assert_eq!(
        (c1d.task.child_counts.total, c1d.task.child_counts.done),
        (1, 0)
    );
    assert_eq!(
        serde_json::to_value(&f.get(&grand).await.ancestors).unwrap(),
        json!([{"id": epic, "title": "Epic", "status": "todo"}, {"id": c1, "title": "c1", "status": "todo"}])
    );
    let open: Vec<String> = f
        .svc
        .open_children(&epic)
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(open, std::slice::from_ref(&c1));
    let index = f.svc.index(pid, false).await.unwrap();
    let find = |id: &str| {
        index
            .tasks
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .parent_id
            .clone()
    };
    assert_eq!(find(&grand), Some(c1));
    assert_eq!(find(&epic), None);
}

// Ported from task-parent.test.ts "shows no parent while the parent is in the trash, ..." (trash / restore are raw SQL)
#[tokio::test]
async fn shows_no_parent_while_the_parent_is_trashed() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let epic = f
        .create(json!({"projectId": project.id, "title": "Epic"}), &ui())
        .await
        .task
        .id;
    let child = f
        .create(
            json!({"projectId": project.id, "title": "Child", "parentId": epic}),
            &ui(),
        )
        .await
        .task
        .id;
    f.trash(&epic).await;
    let d = f.get(&child).await;
    assert_eq!(d.task.parent_id, None);
    assert!(d.ancestors.is_empty());
    let index = f.svc.index(&project.id, false).await.unwrap();
    assert_eq!(
        index
            .tasks
            .iter()
            .find(|t| t.id == child)
            .unwrap()
            .parent_id,
        None
    );
    assert_eq!(f.raw_parent(&child).await.as_deref(), Some(epic.as_str()));
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = NULL WHERE id = '{epic}'"
    ))
    .await;
    assert_eq!(
        f.get(&child).await.task.parent_id.as_deref(),
        Some(epic.as_str())
    );
    let kids: Vec<String> = f
        .get(&epic)
        .await
        .children
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(kids, [child]);
}

// Ported from task-parent.test.ts "emits task.changed for the parent on child create, ..." (create part)
#[tokio::test]
async fn emits_task_changed_for_the_parent_on_child_create() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let epic = f
        .create(json!({"projectId": project.id, "title": "Epic"}), &ui())
        .await
        .task
        .id;
    f.clear();
    f.create(
        json!({"projectId": project.id, "title": "Child", "parentId": epic}),
        &ui(),
    )
    .await;
    assert!(f.changed_ids().contains(&epic));
}

// Ported from task-parent.test.ts "createMany resolves parentId keys (earlier and later items) and rolls back a cyclic
// batch"
#[tokio::test]
async fn create_many_resolves_parent_keys_and_rolls_back_a_cycle() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let existing = f
        .create(json!({"projectId": project.id, "title": "Existing"}), &ui())
        .await
        .task
        .id;
    let res = f
        .try_many(
            json!({"projectId": project.id, "tasks": [
                {"key": "child", "title": "Child", "parentId": "epic"},
                {"key": "epic", "title": "Epic", "parentId": existing},
                {"title": "Second", "parentId": "epic"},
            ]}),
            &ui(),
        )
        .await
        .unwrap();
    let (child, epic, second) = (&res.tasks[0].id, &res.tasks[1].id, &res.tasks[2].id);
    assert_eq!(
        f.get(epic).await.task.parent_id.as_deref(),
        Some(existing.as_str())
    );
    let kids: Vec<String> = f
        .get(epic)
        .await
        .children
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(kids, [child.clone(), second.clone()]);
    let anc: Vec<String> = f
        .get(child)
        .await
        .ancestors
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(anc, [existing.clone(), epic.clone()]);
    assert!(
        f.payloads(child, "task.created").await[0]
            .get("parentId")
            .is_none()
    );

    let before = f.count("tasks").await;
    let r = f
        .try_many(
            json!({"projectId": project.id, "tasks": [
                {"key": "x", "title": "X", "parentId": "y"},
                {"key": "y", "title": "Y", "parentId": "x"},
            ]}),
            &ui(),
        )
        .await;
    assert!(conflict(r).starts_with("Parent cycle"));
    assert_eq!(f.count("tasks").await, before);
}

// --- services.test.ts "task dependencies"

// Ported from services.test.ts "create with blockedBy stores edges and returns blockedBy / isReady"
#[tokio::test]
async fn create_with_blocked_by_stores_edges() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await
        .task
        .id;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await
        .task
        .id;
    let c = f
        .create(
            json!({"projectId": project.id, "title": "C", "blockedBy": [b, a, b]}),
            &ui(),
        )
        .await;
    assert_eq!(c.task.blocked_by, [b.clone(), a.clone()]);
    assert!(!c.task.is_ready);
    let refs: Vec<(&str, &str)> = c
        .blocked_by_tasks
        .iter()
        .map(|t| (t.id.as_str(), t.title.as_str()))
        .collect();
    assert_eq!(refs, [(b.as_str(), "B"), (a.as_str(), "A")]);
    assert!(c.blocked_by_tasks.iter().all(|t| t.key.is_some()));
    assert_eq!(
        f.payloads(&c.task.id, "task.dependencies_changed").await,
        [json!({"added": [b, a], "removed": []})]
    );
    let ad = f.get(&a).await;
    assert!(ad.task.blocked_by.is_empty() && ad.task.is_ready);
    assert_eq!(
        ad.blocks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        [c.task.id.as_str()]
    );
}

// Ported from services.test.ts "rejects self, cross-project and unknown ids without writing" (create part)
#[tokio::test]
async fn create_rejects_unknown_and_foreign_prerequisites() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let other = f.project("other").await;
    let x = f
        .create(json!({"projectId": other.id, "title": "X"}), &ui())
        .await
        .task
        .id;
    f.clear();
    assert_eq!(
        not_found(
            f.try_create(
                json!({"projectId": project.id, "title": "Z", "blockedBy": ["nope"]}),
                &ui()
            )
            .await
        ),
        "Task not found: nope"
    );
    assert!(
        conflict(
            f.try_create(
                json!({"projectId": project.id, "title": "Z", "blockedBy": [x]}),
                &ui()
            )
            .await
        )
        .ends_with("belongs to another project")
    );
    assert_eq!(f.count("task_dependencies").await, 0);
    assert_eq!(f.count("tasks").await, 1);
    assert!(f.events().is_empty());
}

// --- services.test.ts "tasks.createMany (bulk create)"

// Ported from services.test.ts "an agent plans todo (and blocked) tasks waiting on an in_progress or todo task: only
// in_progress items are gated"
#[tokio::test]
async fn create_many_gates_only_in_progress_items() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let running = f
        .create(
            json!({"projectId": project.id, "title": "Running", "status": "in_progress"}),
            &ui(),
        )
        .await
        .task
        .id;
    let res = f
        .try_many(
            json!({"projectId": project.id, "agentId": agent.id, "tasks": [
                {"key": "a", "title": "After running", "blockedBy": [running]},
                {"title": "After a", "blockedBy": ["a"], "status": "blocked"},
            ]}),
            &actor,
        )
        .await
        .unwrap();
    let got: Vec<(&str, Status, bool)> = res
        .tasks
        .iter()
        .map(|t| (t.title.as_str(), t.status, t.is_ready))
        .collect();
    assert_eq!(
        got,
        [
            ("After running", Status::Todo, false),
            ("After a", Status::Blocked, false)
        ]
    );
    let single = f
        .create(
            json!({"projectId": project.id, "title": "Single", "blockedBy": [running], "agentId": agent.id}),
            &actor,
        )
        .await;
    assert_eq!(
        (single.task.status, single.task.is_ready),
        (Status::Todo, false)
    );
}

// Ported from services.test.ts "creates every task in input order at consecutive positions, with subtasks, template,
// milestone and activity"
#[tokio::test]
async fn create_many_in_order_with_subtasks_template_milestone() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.update_project(&project.id, json!({"definitionOfDone": []}))
        .await;
    f.create(json!({"projectId": project.id, "title": "Existing"}), &ui())
        .await;
    f.template(&project.id, "feature", json!({"steps": ["Write tests"]}))
        .await;
    f.milestone(&project.id, "v1").await;
    let res = f
        .try_many(
            json!({"projectId": project.id, "agentId": agent.id, "tasks": [
                {"title": "One", "subtasks": ["a", "b"], "template": "feature"},
                {"title": "Two", "description": "second", "milestone": "v1"},
                {"key": "three", "title": "Three", "status": "done"},
            ]}),
            &Actor::agent(&agent.id),
        )
        .await
        .unwrap();
    let got: Vec<(Option<&str>, &str, Status, i64, bool)> = res
        .tasks
        .iter()
        .map(|t| {
            (
                t.key.as_deref(),
                t.title.as_str(),
                t.status,
                t.position,
                t.is_ready,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (None, "One", Status::Todo, 2, true),
            (None, "Two", Status::Todo, 3, true),
            (Some("three"), "Three", Status::Done, 4, true)
        ]
    );
    assert!(
        serde_json::to_value(&res.tasks[0])
            .unwrap()
            .get("key")
            .is_none()
    );
    let one = f.get(&res.tasks[0].id).await;
    let titles: Vec<&str> = one.subtasks.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(titles, ["a", "b", "Write tests"]);
    assert_eq!(
        res.tasks[0].subtask_ids,
        one.subtasks
            .iter()
            .map(|s| s.id.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        one.task.assigned_agent_id.as_deref(),
        Some(agent.id.as_str())
    );
    let mut types: Vec<String> = one
        .activity
        .iter()
        .map(|a| enum_str!(&a.activity_type))
        .collect();
    types.sort();
    assert_eq!(
        types,
        [
            "subtask.created",
            "subtask.created",
            "subtask.created",
            "task.created"
        ]
    );
    let created = one
        .activity
        .iter()
        .find(|a| enum_str!(&a.activity_type) == "task.created")
        .unwrap();
    assert_eq!(created.agent_name.as_deref(), Some("alice"));
    assert_eq!(
        created
            .payload
            .iter()
            .filter(|(k, _)| ["title", "subtaskCount", "status", "template"].contains(&k.as_str()))
            .count(),
        4
    );
    assert_eq!(
        (
            &created.payload["subtaskCount"],
            &created.payload["status"],
            &created.payload["template"]
        ),
        (&json!(3), &json!("todo"), &json!("feature"))
    );
    let two = f.get(&res.tasks[1].id).await;
    assert_eq!(two.task.description.as_deref(), Some("second"));
    assert!(two.task.milestone_id.is_some());
    assert!(f.get(&res.tasks[2].id).await.task.dod_check.is_none());
}

// Ported from services.test.ts "emits one task.changed + one activity.added for the project, after commit"
#[tokio::test]
async fn create_many_emits_one_project_event_pair() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.try_many(
        json!({"projectId": project.id, "agentId": agent.id, "tasks": [
            {"key": "a", "title": "A", "subtasks": ["x", "y"]},
            {"key": "b", "title": "B", "blockedBy": ["a"]},
            {"title": "C", "blockedBy": ["a", "b"]},
        ]}),
        &Actor::agent(&agent.id),
    )
    .await
    .unwrap();
    let events: Vec<ServerEvent> = f
        .events()
        .into_iter()
        .filter(|e| e.r#type != ServerEventType::AgentChanged)
        .collect();
    assert_eq!(
        events,
        [
            ServerEvent::new(ServerEventType::TaskChanged, project.id.clone()),
            ServerEvent::new(ServerEventType::ActivityAdded, project.id.clone())
        ]
    );
    let n: i64 = awm_db::sqlx::query_scalar(
        "SELECT COUNT(*) FROM activity WHERE project_id = ? AND (type LIKE 'task.%' OR type LIKE 'subtask.%')",
    )
    .bind(&project.id)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(n, 7);
}

// Ported from services.test.ts "resolves blockedBy keys of earlier and later items and existing task ids"
#[tokio::test]
async fn create_many_resolves_blocked_by_keys() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let existing = f
        .create(json!({"projectId": project.id, "title": "Existing"}), &ui())
        .await
        .task
        .id;
    let res = f
        .try_many(
            json!({"projectId": project.id, "tasks": [
                {"key": "ui", "title": "UI", "blockedBy": ["api", existing]},
                {"key": "api", "title": "API", "blockedBy": ["schema"]},
                {"key": "schema", "title": "Schema"},
                {"title": "Docs", "blockedBy": ["ui"]},
            ]}),
            &ui(),
        )
        .await
        .unwrap();
    let t = &res.tasks;
    assert_eq!(
        (t[0].blocked_by.clone(), t[0].is_ready),
        (vec![t[1].id.clone(), existing.clone()], false)
    );
    assert_eq!(
        (t[1].blocked_by.clone(), t[1].is_ready),
        (vec![t[2].id.clone()], false)
    );
    assert_eq!((t[2].blocked_by.is_empty(), t[2].is_ready), (true, true));
    assert_eq!(
        (t[3].blocked_by.clone(), t[3].is_ready),
        (vec![t[0].id.clone()], false)
    );
    let blocks: Vec<String> = f
        .get(&t[2].id)
        .await
        .blocks
        .into_iter()
        .map(|x| x.id)
        .collect();
    assert_eq!(blocks, [t[1].id.clone()]);
    assert_eq!(
        f.payloads(&t[0].id, "task.dependencies_changed").await,
        [json!({"added": [t[1].id, existing], "removed": []})]
    );
}

// Ported from services.test.ts "rolls back the whole batch on any error, writing and emitting nothing"
#[tokio::test]
async fn create_many_rolls_back_on_any_error() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let other = f.project("other").await;
    let foreign = f
        .create(json!({"projectId": other.id, "title": "Foreign"}), &ui())
        .await
        .task
        .id;
    f.create(json!({"projectId": project.id, "title": "Existing"}), &ui())
        .await;
    let counts = async || {
        (
            f.count("tasks").await,
            f.count("subtasks").await,
            f.count("activity").await,
            f.count("task_dependencies").await,
        )
    };
    let before = counts().await;
    f.clear();
    let attempt = |tasks: Value, agent_id: Option<&str>| {
        let mut v = json!({"projectId": project.id, "tasks": tasks});
        let actor = match agent_id {
            Some(a) => {
                v["agentId"] = json!(a);
                Actor::agent(a)
            }
            None => ui(),
        };
        (v, actor)
    };
    let run = async |tasks: Value, agent_id: Option<&str>| {
        let (v, actor) = attempt(tasks, agent_id);
        f.try_many(v, &actor).await.map(|_| ())
    };
    not_found(
        run(
            json!([{"title": "A"}, {"title": "B", "blockedBy": ["missing"]}]),
            None,
        )
        .await,
    );
    assert!(
        conflict(
            run(
                json!([{"key": "a", "title": "A", "blockedBy": ["a"]}]),
                None
            )
            .await
        )
        .contains("cannot depend on itself")
    );
    assert!(
        conflict(
            run(
                json!([{"key": "a", "title": "A", "blockedBy": ["c"]}, {"key": "b", "title": "B", "blockedBy": ["a"]},
                       {"key": "c", "title": "C", "blockedBy": ["b"]}]),
                None
            )
            .await
        )
        .starts_with("Dependency cycle")
    );
    assert!(
        conflict(run(json!([{"title": "A", "blockedBy": [foreign]}]), None).await)
            .contains("belongs to another project")
    );
    not_found(
        run(
            json!([{"title": "A"}, {"title": "B", "template": "nope"}]),
            None,
        )
        .await,
    );
    not_found(
        run(
            json!([{"title": "A"}, {"title": "B", "milestone": "nope"}]),
            None,
        )
        .await,
    );
    conflict(
        run(
            json!([{"key": "a", "title": "A"}, {"key": "a", "title": "B"}]),
            None,
        )
        .await,
    );
    let m = conflict(
        run(
            json!([{"key": "a", "title": "A"}, {"title": "B", "status": "in_progress", "blockedBy": ["a"]}]),
            Some(&agent.id),
        )
        .await,
    );
    assert!(
        m.contains("is waiting on: ") && m.contains("; create it as todo"),
        "{m}"
    );
    not_found(
        f.try_many(
            json!({"projectId": "nope", "tasks": [{"title": "A"}]}),
            &ui(),
        )
        .await,
    );
    assert_eq!(counts().await, before);
    assert!(
        f.events()
            .iter()
            .all(|e| e.r#type == ServerEventType::AgentChanged)
    );
    // Positions continue after a rolled-back batch.
    let next = f
        .try_many(
            json!({"projectId": project.id, "tasks": [{"title": "Next"}]}),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(next.tasks[0].position, 2);
}

// --- tasks.template-merge.test.ts

async fn bug_setup(f: &Fx) -> (Project, Actor) {
    let (agent, project) = f.register("alice", "demo").await;
    f.template(
        &project.id,
        "bug",
        json!({"steps": ["Reproduce", "Fix"], "taskDescription": "## Repro steps",
               "criteria": ["Regression test added", "Changelog updated"], "priority": "p1", "estimate": "M"}),
    )
    .await;
    (project, Actor::agent(&agent.id))
}

fn texts(d: &TaskDetail) -> Vec<String> {
    d.criteria.iter().map(|c| c.text.clone()).collect()
}

// Ported from tasks.template-merge.test.ts "fills the fields the input leaves out"
#[tokio::test]
async fn template_fills_missing_fields() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "Crash", "template": "bug"}),
            &actor,
        )
        .await;
    assert_eq!(t.task.description.as_deref(), Some("## Repro steps"));
    assert_eq!(enum_str!(&t.task.priority), "p1");
    assert_eq!(serde_json::to_value(t.task.estimate).unwrap(), json!("M"));
    let subs: Vec<&str> = t.subtasks.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(subs, ["Reproduce", "Fix"]);
    let c = &f.payloads(&t.task.id, "task.created").await[0];
    assert_eq!(
        (
            &c["priority"],
            &c["estimate"],
            &c["template"],
            &c["criteriaCount"]
        ),
        (&json!("p1"), &json!("M"), &json!("bug"), &json!(2))
    );
    // Stored key order of the payload (JSON.stringify order of the Node object).
    let key = c["key"].as_str().unwrap();
    assert_eq!(
        f.created_text(&t.task.id).await,
        format!(
            r#"{{"title":"Crash","key":"{key}","subtaskCount":2,"criteriaCount":2,"status":"todo","priority":"p1","estimate":"M","template":"bug"}}"#
        )
    );
}

// Ported from tasks.template-merge.test.ts "the task's own values win (an empty description counts as given, no append)"
#[tokio::test]
async fn template_own_values_win() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let own = f
        .create(
            json!({"projectId": p.id, "title": "A", "template": "bug", "description": "Mine", "priority": "p3", "estimate": 30}),
            &actor,
        )
        .await;
    assert_eq!(own.task.description.as_deref(), Some("Mine"));
    assert_eq!(enum_str!(&own.task.priority), "p3");
    assert_eq!(serde_json::to_value(own.task.estimate).unwrap(), json!(30));
    let c = &f.payloads(&own.task.id, "task.created").await[0];
    assert_eq!((&c["priority"], &c["estimate"]), (&json!("p3"), &json!(30)));
    let empty = f
        .create(
            json!({"projectId": p.id, "title": "B", "template": "bug", "description": ""}),
            &actor,
        )
        .await;
    assert_eq!(empty.task.description.as_deref(), Some(""));
}

// Ported from tasks.template-merge.test.ts "template steps copy their estimate and model into the subtasks, after the
// explicit ones"
#[tokio::test]
async fn template_steps_copy_estimate_and_model() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    f.template(
        &p.id,
        "rich",
        json!({"steps": [{"title": "Design", "estimate": "S", "model": "opus"}, "Ship", {"title": "Test", "model": "haiku"}]}),
    )
    .await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "R", "template": "rich",
                   "subtasks": [{"title": "Own", "estimate": 15, "model": "sonnet"}]}),
            &actor,
        )
        .await;
    let got: Vec<Value> = t
        .subtasks
        .iter()
        .map(|s| json!({"title": s.title, "estimate": s.estimate, "model": s.model}))
        .collect();
    assert_eq!(
        got,
        [
            json!({"title": "Own", "estimate": 15, "model": "sonnet"}),
            json!({"title": "Design", "estimate": "S", "model": "opus"}),
            json!({"title": "Ship", "estimate": null, "model": null}),
            json!({"title": "Test", "estimate": null, "model": "haiku"}),
        ]
    );
}

// Ported from tasks.template-merge.test.ts "a template without the fields keeps the defaults"
#[tokio::test]
async fn template_without_fields_keeps_defaults() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    f.template(&p.id, "plain", json!({"steps": ["Do"]})).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "P", "template": "plain"}),
            &actor,
        )
        .await;
    assert_eq!(
        (
            t.task.description.as_deref(),
            enum_str!(&t.task.priority),
            t.task.estimate
        ),
        (None, "p2".into(), None)
    );
    assert!(t.criteria.is_empty());
    let c = &f.payloads(&t.task.id, "task.created").await[0];
    assert!(c.get("estimate").is_none() && c.get("criteriaCount").is_none());
}

// Ported from tasks.template-merge.test.ts "appends the template criteria after the explicit ones, unticked; ..."
#[tokio::test]
async fn template_criteria_append_after_explicit() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "C", "template": "bug", "criteria": ["Works on mobile"]}), &actor)
        .await;
    let got: Vec<(&str, bool, i64)> = t
        .criteria
        .iter()
        .map(|c| (c.text.as_str(), c.done, c.position))
        .collect();
    assert_eq!(
        got,
        [
            ("Works on mobile", false, 1),
            ("Regression test added", false, 2),
            ("Changelog updated", false, 3)
        ]
    );
    assert_eq!(
        f.payloads(&t.task.id, "task.created").await[0]["criteriaCount"],
        json!(3)
    );
}

// Ported from tasks.template-merge.test.ts "skips template criteria already given (trimmed, case-insensitive, first
// spelling kept); explicit duplicates stay"
#[tokio::test]
async fn template_criteria_skip_duplicates() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "D", "template": "bug", "criteria": ["REGRESSION TEST ADDED", "Same", "Same"]}),
            &actor,
        )
        .await;
    assert_eq!(
        texts(&t),
        ["REGRESSION TEST ADDED", "Same", "Same", "Changelog updated"]
    );
    f.template(
        &p.id,
        "dup",
        json!({"steps": [], "criteria": ["Docs", "docs"]}),
    )
    .await;
    let u = f
        .create(
            json!({"projectId": p.id, "title": "E", "template": "dup", "criteria": ["x"]}),
            &actor,
        )
        .await;
    assert_eq!(texts(&u), ["x", "Docs"]);
}

// Ported from tasks.template-merge.test.ts "rejects more than MAX_CRITERIA_PER_TASK including the template criteria,
// writing nothing"
#[tokio::test]
async fn template_criteria_cap() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let before = (f.count("tasks").await, f.count("task_criteria").await);
    let many: Vec<String> = (0..MAX_CRITERIA_PER_TASK - 1)
        .map(|i| format!("c{i}"))
        .collect();
    let r = f
        .try_create(
            json!({"projectId": p.id, "title": "F", "template": "bug", "criteria": many}),
            &actor,
        )
        .await;
    assert_eq!(
        conflict(r),
        format!(
            "Too many acceptance criteria (max {MAX_CRITERIA_PER_TASK}) including the template's"
        )
    );
    assert_eq!(
        (f.count("tasks").await, f.count("task_criteria").await),
        before
    );
    let mut ok_list: Vec<String> = many[1..].to_vec();
    ok_list.push("changelog updated".into());
    let ok = f
        .create(
            json!({"projectId": p.id, "title": "G", "template": "bug", "criteria": ok_list}),
            &actor,
        )
        .await;
    assert_eq!(ok.criteria.len(), MAX_CRITERIA_PER_TASK);
}

// Ported from tasks.template-merge.test.ts "the requireCriteria gate sees the template criteria"
#[tokio::test]
async fn template_criteria_gate() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    f.update_project(&p.id, json!({"requireCriteria": true}))
        .await;
    let before = f.count("tasks").await;
    let m = conflict(
        f.try_create(
            json!({"projectId": p.id, "title": "H", "template": "bug", "status": "done"}),
            &actor,
        )
        .await,
    );
    assert!(
        m.contains("requires acceptance criteria: 2/2 not ticked"),
        "{m}"
    );
    conflict(
        f.try_many(json!({"projectId": p.id, "tasks": [{"title": "I", "template": "bug", "status": "in_review"}]}), &actor)
            .await,
    );
    assert_eq!(f.count("tasks").await, before);
    let human = f
        .create(
            json!({"projectId": p.id, "title": "J", "template": "bug", "status": "done"}),
            &ui(),
        )
        .await;
    assert_eq!(human.task.status, Status::Done);
}

// Ported from tasks.template-merge.test.ts "bulk create merges every field per item; the cap rolls back the whole batch"
#[tokio::test]
async fn template_bulk_merge_and_cap() {
    let f = fx().await;
    let (p, actor) = bug_setup(&f).await;
    let res = f
        .try_many(
            json!({"projectId": p.id, "tasks": [
                {"title": "A", "template": "bug"},
                {"title": "B", "template": "bug", "description": "Own", "priority": "p0", "criteria": ["Own one"]},
            ]}),
            &actor,
        )
        .await
        .unwrap();
    let a = f.get(&res.tasks[0].id).await;
    let b = f.get(&res.tasks[1].id).await;
    assert_eq!(
        (a.task.description.as_deref(), enum_str!(&a.task.priority)),
        (Some("## Repro steps"), "p1".into())
    );
    assert_eq!(texts(&a), ["Regression test added", "Changelog updated"]);
    assert_eq!(
        (b.task.description.as_deref(), enum_str!(&b.task.priority)),
        (Some("Own"), "p0".into())
    );
    assert_eq!(serde_json::to_value(b.task.estimate).unwrap(), json!("M"));
    assert_eq!(
        texts(&b),
        ["Own one", "Regression test added", "Changelog updated"]
    );
    let before = (f.count("tasks").await, f.count("task_criteria").await);
    let many: Vec<String> = (0..MAX_CRITERIA_PER_TASK)
        .map(|i| format!("c{i}"))
        .collect();
    conflict(
        f.try_many(
            json!({"projectId": p.id, "tasks": [{"title": "ok"}, {"title": "over", "template": "bug", "criteria": many}]}),
            &actor,
        )
        .await,
    );
    assert_eq!(
        (f.count("tasks").await, f.count("task_criteria").await),
        before
    );
}

async fn release_setup(f: &Fx) -> (Project, Actor) {
    let ctx = bug_setup(f).await;
    f.template(
        &ctx.0.id,
        "release",
        json!({
            "steps": [{"title": "Tag {{version}} on {{ branch }}", "model": "opus"}, "Publish {{version}}"],
            "taskDescription": "Ship {{version}}",
            "criteria": ["Changelog lists {{version}}"],
            "params": [
                {"name": "version", "description": "Release version", "required": true},
                {"name": "branch", "default": "main", "required": false}
            ],
            "verification": ["{{version}} on the board", "Health ok"],
        }),
    )
    .await;
    ctx
}

// Ported from tasks.template-merge.test.ts "substitutes {{name}} in steps, description and criteria; verification
// steps come last"
#[tokio::test]
async fn template_params_substitute() {
    let f = fx().await;
    let (p, actor) = release_setup(&f).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "Release", "template": "release", "templateParams": {"version": "2.0"},
                   "subtasks": ["Own step"], "criteria": ["Own criterion"]}),
            &actor,
        )
        .await;
    assert_eq!(t.task.description.as_deref(), Some("Ship 2.0"));
    assert_eq!(texts(&t), ["Own criterion", "Changelog lists 2.0"]);
    let got: Vec<Value> = t
        .subtasks
        .iter()
        .map(|s| json!({"title": s.title, "estimate": s.estimate, "model": s.model}))
        .collect();
    assert_eq!(
        got,
        [
            json!({"title": "Own step", "estimate": null, "model": null}),
            json!({"title": "Tag 2.0 on main", "estimate": null, "model": "opus"}),
            json!({"title": "Publish 2.0", "estimate": null, "model": null}),
            json!({"title": "Verify: 2.0 on the board", "estimate": null, "model": null}),
            json!({"title": "Verify: Health ok", "estimate": null, "model": null}),
        ]
    );
    let c = &f.payloads(&t.task.id, "task.created").await[0];
    assert_eq!(
        (&c["subtaskCount"], &c["template"]),
        (&json!(5), &json!("release"))
    );
}

// Ported from tasks.template-merge.test.ts "a missing required param fails (listing the params) and writes nothing;
// create_tasks too"
#[tokio::test]
async fn template_missing_required_param() {
    let f = fx().await;
    let (p, actor) = release_setup(&f).await;
    let before = f.count("tasks").await;
    let r = f
        .try_create(
            json!({"projectId": p.id, "title": "R", "template": "release"}),
            &actor,
        )
        .await;
    assert_eq!(
        msg(r.unwrap_err()),
        "Template \"release\" is missing required parameter(s): version. Parameters: version (required) - Release version; branch (default \"main\")"
    );
    let r = f
        .try_many(
            json!({"projectId": p.id, "tasks": [
                {"title": "ok", "template": "release", "templateParams": {"version": "1"}},
                {"title": "bad", "template": "release"},
            ]}),
            &actor,
        )
        .await;
    assert!(matches!(r, Err(AwmError::InvalidInput(_))));
    assert_eq!(f.count("tasks").await, before);
    let bulk = f
        .try_many(
            json!({"projectId": p.id, "tasks": [{"title": "ok", "template": "release", "templateParams": {"version": "3"}}]}),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(bulk.tasks.len(), 1);
    assert_eq!(f.count("tasks").await, before + 1);
}

// Ported from tasks.template-merge.test.ts "templateParams without a template is an InvalidInputError"
#[tokio::test]
async fn template_params_need_a_template() {
    let f = fx().await;
    let (p, actor) = release_setup(&f).await;
    let r = f
        .try_create(
            json!({"projectId": p.id, "title": "X", "templateParams": {"version": "1"}}),
            &actor,
        )
        .await;
    assert_eq!(
        r.unwrap_err(),
        AwmError::InvalidInput("templateParams needs template".into())
    );
}

// --- pure helpers

#[test]
fn find_cycle_returns_the_path() {
    let edges: Edges = HashMap::from([
        ("b".to_string(), vec!["c".to_string()]),
        ("c".to_string(), vec!["a".to_string()]),
    ]);
    assert_eq!(
        find_cycle("a", &["b".into()], &edges),
        Some(vec!["a".into(), "b".into(), "c".into(), "a".into()])
    );
    assert_eq!(find_cycle("x", &["b".into()], &edges), None);
}

#[test]
fn review_and_criteria_gates() {
    let agent = Actor::agent("a");
    assert_eq!(
        assert_review_gate(false, Some(Status::InReview), &ui()).unwrap_err(),
        AwmError::Conflict(REVIEW_GATE_OFF_MESSAGE.into())
    );
    assert_eq!(
        assert_review_gate(true, Some(Status::Done), &agent).unwrap_err(),
        AwmError::Conflict(REVIEW_REQUIRED_MESSAGE.into())
    );
    assert!(assert_review_gate(true, Some(Status::Done), &ui()).is_ok());
    let crit: Vec<(String, bool)> = (0..7).map(|i| (format!("c{i}"), i == 0)).collect();
    let m = msg(assert_criteria_gate(true, Some(Status::Done), &agent, &crit).unwrap_err());
    assert!(m.starts_with("This project requires acceptance criteria: 6/7 not ticked: c1; c2; c3; c4; c5; and 1 more."), "{m}");
    assert!(assert_criteria_gate(true, Some(Status::Done), &ui(), &crit).is_ok());
}

// Custom field values on create (task-fields.test.ts "create with fields"): written, and `fields` in `task.created`.
#[tokio::test]
async fn create_with_field_values_writes_rows_and_payload() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.services
        .get::<crate::services::fields::FieldsService>()
        .create(
            &project.id,
            serde_json::from_value(json!({"name": "Points", "type": "number"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    let t = f
        .create(
            json!({"projectId": project.id, "title": "A", "fields": {"points": 5}}),
            &Actor::agent(&agent.id),
        )
        .await;
    let created = f.payloads(&t.task.id, "task.created").await;
    assert_eq!(created[0]["fields"], json!({"Points": 5}));
    let n: i64 =
        awm_db::sqlx::query_scalar("SELECT COUNT(*) FROM task_field_values WHERE task_id = ?")
            .bind(&t.task.id)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(n, 1);
}

// --- wait_for_change (get_task waitForChange)

const NO_POLL: std::time::Duration = std::time::Duration::from_secs(3600);
const WAIT: std::time::Duration = std::time::Duration::from_secs(45);

/// Two tasks (the first with subtasks a, b) and the newest `updatedAt` of both.
async fn wait_setup(f: &Fx) -> (Vec<String>, Vec<String>) {
    let p = f.project("wait").await;
    let mut ids = Vec::new();
    let mut subs = Vec::new();
    for v in [
        json!({"projectId": p.id, "title": "A", "subtasks": ["a", "b"]}),
        json!({"projectId": p.id, "title": "B"}),
    ] {
        let t = f
            .svc
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        subs.extend(t.subtasks.iter().map(|s| s.id.clone()));
        ids.push(t.task.id);
    }
    (ids, subs)
}

async fn newest(f: &Fx, ids: &[String]) -> String {
    let all = f.svc.statuses(ids).await.unwrap();
    all.into_iter().map(|t| t.updated_at).max().unwrap()
}

#[tokio::test]
async fn wait_for_change_wakes_on_each_kind_of_change() {
    use crate::services::subtasks::{SubtaskOpts, SubtasksService};
    let f = fx().await;
    let (ids, subs) = wait_setup(&f).await;
    let baseline = f.ctx.bus.listener_count();
    let subtasks = f.services.get::<SubtasksService>();
    let replayed = || SubtaskOpts { at: Some(now()) };
    for step in [
        "status", "summary", "add", "subtask", "replayed", "prune", "delete",
    ] {
        let at_past = replayed();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let since = newest(&f, &ids).await;
        // Writes of the same millisecond as `since` do not count as later.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let (svc, watched, s) = (f.svc.clone(), ids.clone(), since.clone());
        let wait = tokio::spawn(async move {
            svc.wait_for_change(&watched, &s, WAIT, std::future::pending(), NO_POLL)
                .await
        });
        while f.ctx.bus.listener_count() == baseline {
            tokio::task::yield_now().await;
        }
        let update = |id: usize, v: Value| {
            let (svc, id) = (f.svc.clone(), ids[id].clone());
            async move {
                svc.update(&id, serde_json::from_value(v).unwrap(), &ui())
                    .await
                    .unwrap()
            }
        };
        let sub_status = |v: Value, o: SubtaskOpts| {
            let (svc, id) = (subtasks.clone(), subs[0].clone());
            async move {
                svc.update(&id, serde_json::from_value(v).unwrap(), &ui(), o)
                    .await
                    .unwrap();
            }
        };
        let sync = |v: Value| {
            let (svc, id) = (subtasks.clone(), ids[0].clone());
            async move {
                svc.sync(
                    &id,
                    serde_json::from_value(v).unwrap(),
                    &ui(),
                    SubtaskOpts::default(),
                )
                .await
                .unwrap();
            }
        };
        match step {
            "status" => drop(update(1, json!({"status": "in_progress"})).await),
            "summary" => drop(update(1, json!({"summary": {"changed": "x"}})).await),
            "add" => sync(json!({"items": [{"title": "c", "status": "todo"}]})).await,
            "subtask" => sub_status(json!({"status": "in_progress"}), replayed()).await,
            "replayed" => sub_status(json!({"status": "done"}), at_past).await,
            "prune" => {
                sync(json!({"items": [{"title": "a", "status": "done"}], "prune": true})).await
            }
            _ => subtasks.delete(&subs[0], &ui()).await.unwrap(),
        }
        let (tasks, timed_out) = tokio::time::timeout(std::time::Duration::from_secs(1), wait)
            .await
            .unwrap_or_else(|_| panic!("{step}: no wake within a second"))
            .unwrap()
            .unwrap();
        assert!(!timed_out, "{step}");
        assert_eq!(tasks.len(), 2);
        assert!(tasks.iter().any(|t| t.updated_at > since), "{step}");
        // Already changed: at once.
        let r = f
            .svc
            .wait_for_change(&ids, &since, WAIT, std::future::pending(), NO_POLL)
            .await
            .unwrap();
        assert_eq!(r, (tasks, false), "{step}");
        assert_eq!(f.ctx.bus.listener_count(), baseline, "{step}");
    }
}

#[tokio::test]
async fn wait_for_change_times_out_aborts_and_polls() {
    let f = fx().await;
    let (ids, _) = wait_setup(&f).await;
    let since = newest(&f, &ids).await;
    // Any ISO spelling of the same instant.
    let offset = since.replace('Z', "+00:00");
    let baseline = f.ctx.bus.listener_count();

    // Fake clock, stepped by hand. `real` lets the SQLite thread work for real; the running blocking task also keeps
    // the paused clock from advancing on its own.
    let real = || {
        tokio::task::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(200));
        })
    };
    tokio::time::pause();
    let (svc, watched) = (f.svc.clone(), ids.clone());
    let wait = tokio::spawn(async move {
        svc.wait_for_change(&watched, &offset, WAIT, std::future::pending(), WAIT / 20)
            .await
    });
    real().await.unwrap();
    tokio::time::advance(WAIT - std::time::Duration::from_secs(1)).await;
    real().await.unwrap();
    assert!(!wait.is_finished());
    tokio::time::advance(std::time::Duration::from_secs(2)).await;
    real().await.unwrap();
    assert!(wait.is_finished());
    let (tasks, timed_out) = wait.await.unwrap().unwrap();
    assert!(timed_out);
    assert_eq!(tasks.len(), 2);
    tokio::time::resume();

    let (_, timed_out) = f
        .svc
        .wait_for_change(&ids, &since, WAIT, std::future::ready(()), NO_POLL)
        .await
        .unwrap();
    assert!(timed_out);

    // Written by another process: no bus event, the poll sees it.
    let (svc, watched, s) = (f.svc.clone(), ids.clone(), since.clone());
    let wait = tokio::spawn(async move {
        let poll = std::time::Duration::from_millis(50);
        svc.wait_for_change(&watched, &s, WAIT, std::future::pending(), poll)
            .await
    });
    while f.ctx.bus.listener_count() == baseline {
        tokio::task::yield_now().await;
    }
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    repo::set_updated_at(&mut c, &ids[1], "2999-01-01T00:00:00.000Z")
        .await
        .unwrap();
    drop(c);
    let r = tokio::time::timeout(std::time::Duration::from_secs(5), wait)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!r.1);
    assert_eq!(f.ctx.bus.listener_count(), baseline);

    let bad = f
        .svc
        .wait_for_change(&ids, "yesterday", WAIT, std::future::pending(), NO_POLL)
        .await;
    assert!(matches!(bad, Err(AwmError::InvalidInput(_))));
}
