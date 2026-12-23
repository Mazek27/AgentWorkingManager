//! Ported update cases of `services.test.ts` (`tasks`, `tasks.claim/release`, `task dependencies`, `questions`,
//! `tasks.summary`, `links`, `task sprints`, `definition of done`, `archiving`, `tasks.move`, `note versions`,
//! `priority and WIP`, `task.changed carries status / from`), `review-gate.test.ts`, `bulk.test.ts` and
//! `task-fields.test.ts`. Steps that need a service not ported yet (claim, addLinks, questions.ask, labels.create,
//! fields.create, milestones.create, delete, list) are replaced by raw SQL (named in the comment).

use super::*;
use crate::events::EventBus;
use crate::services::activity::ActivityService;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::context::ServiceContext;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::{CreateOpts, GetTaskOptions};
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

fn ag(id: &str) -> Actor {
    Actor::agent(id)
}

fn mcp() -> Actor {
    Actor {
        via_mcp: true,
        ..Actor::default()
    }
}

fn upd(v: Value) -> UpdateTaskInput {
    serde_json::from_value(v).unwrap()
}

fn j(d: &TaskDetail) -> Value {
    serde_json::to_value(d).unwrap()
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

    async fn project(&self, v: Value) -> Project {
        self.services
            .get::<ProjectsService>()
            .create(serde_json::from_value(v).unwrap(), &ui())
            .await
            .unwrap()
    }

    async fn update_project(&self, id: &str, v: Value) -> Project {
        self.services
            .get::<ProjectsService>()
            .update(
                id,
                serde_json::from_value(v).unwrap(),
                &ui(),
                UpdateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn create(&self, v: Value, actor: &Actor) -> TaskDetail {
        self.svc
            .create(
                serde_json::from_value(v).unwrap(),
                actor,
                CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn try_up(&self, id: &str, v: Value, actor: &Actor) -> Result<TaskDetail, AwmError> {
        self.svc.update(id, upd(v), actor).await
    }

    async fn up(&self, id: &str, v: Value, actor: &Actor) -> TaskDetail {
        self.try_up(id, v, actor).await.unwrap()
    }

    async fn try_mv(&self, id: &str, v: Value, actor: &Actor) -> Result<TaskDetail, AwmError> {
        self.svc
            .move_task(id, serde_json::from_value(v).unwrap(), actor)
            .await
    }

    async fn mv(&self, id: &str, v: Value) -> TaskDetail {
        self.try_mv(id, v, &ui()).await.unwrap()
    }

    async fn get(&self, id: &str) -> Value {
        j(&self
            .svc
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap())
    }

    /// `(type, payload, agentId)` of the task's activity, newest first.
    async fn acts(&self, task_id: &str) -> Vec<(String, Value, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 200, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                (
                    enum_str!(&a.activity_type),
                    serde_json::to_value(a.payload).unwrap(),
                    json!(a.agent_id),
                )
            })
            .collect()
    }

    async fn types(&self, task_id: &str) -> Vec<String> {
        self.acts(task_id).await.into_iter().map(|a| a.0).collect()
    }

    async fn payloads(&self, task_id: &str, kind: &str) -> Vec<Value> {
        self.acts(task_id)
            .await
            .into_iter()
            .filter(|a| a.0 == kind)
            .map(|a| a.1)
            .collect()
    }

    /// The stored payload text of the task's newest row of `kind` (key order).
    async fn raw_payload(&self, task_id: &str, kind: &str) -> String {
        awm_db::sqlx::query_scalar(
            "SELECT payload FROM activity WHERE task_id = ? AND type = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .bind(task_id)
        .bind(kind)
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn sql(&self, q: &str) {
        awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn scalar_i(&self, q: &str) -> i64 {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(q))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn strings(&self, q: &str) -> Vec<String> {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(q))
            .fetch_all(self.ctx.db.pool())
            .await
            .unwrap()
    }

    /// Titles of the project's tasks (archived included) in board order (`tasks.list` is not ported).
    async fn order(&self, project_id: &str) -> Vec<String> {
        self.strings(&format!(
            "SELECT title FROM tasks WHERE project_id = '{project_id}' AND deleted_at IS NULL \
             ORDER BY position, created_at, id"
        ))
        .await
    }

    async fn positions(&self, project_id: &str) -> Vec<i64> {
        awm_db::sqlx::query_scalar(
            "SELECT position FROM tasks WHERE project_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id",
        )
        .bind(project_id)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn events(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect()
    }

    fn of_type(&self, t: &str) -> Vec<Value> {
        self.events()
            .into_iter()
            .filter(|e| e["type"] == t)
            .collect()
    }

    /// Events other than `agent.changed` (an agent call's heartbeat).
    fn non_agent(&self) -> Vec<Value> {
        self.events()
            .into_iter()
            .filter(|e| e["type"] != "agent.changed")
            .collect()
    }

    /// A sprint row (the sprints service is not ported).
    async fn sprint(&self, project_id: &str, id: &str, name: &str, state: &str) -> String {
        self.sql(&format!(
            "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) \
             VALUES ('{id}', '{project_id}', '{name}', '2026-10-01', '2026-10-14', '{state}', 't', 't')"
        ))
        .await;
        id.to_string()
    }

    /// A label row (`labels.create` is not ported).
    async fn label(&self, project_id: &str, name: &str) -> String {
        let id = crate::util::new_id();
        self.sql(&format!(
            "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) \
             VALUES ('{id}', '{project_id}', '{name}', 'gray', 't', 't')"
        ))
        .await;
        id
    }

    async fn milestone(&self, project_id: &str, name: &str) -> String {
        let id = crate::util::new_id();
        self.sql(&format!(
            "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('{id}', '{project_id}', '{name}', 't', 't')"
        ))
        .await;
        id
    }

    /// An open question row (`questions.ask` is not ported); `at` orders them.
    async fn question(&self, project_id: &str, task_id: &str, at: &str) -> String {
        let id = crate::util::new_id();
        self.sql(&format!(
            "INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) \
             VALUES ('{id}', '{project_id}', '{task_id}', 'q', 'open', '{at}', '{at}')"
        ))
        .await;
        id
    }

    async fn question_status(&self, id: &str) -> String {
        self.strings(&format!("SELECT status FROM questions WHERE id = '{id}'"))
            .await
            .remove(0)
    }

    async fn labels_of(&self, task_id: &str) -> Vec<String> {
        self.strings(&format!(
            "SELECT l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = '{task_id}' ORDER BY l.name"
        ))
        .await
    }
}

fn ids(v: &[&TaskDetail]) -> Vec<String> {
    v.iter().map(|d| d.task.id.clone()).collect()
}

// --- tasks

// Ported from services.test.ts "update records status_changed vs updated and filters list by status"
#[tokio::test]
async fn update_records_status_changed_vs_updated() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    f.up(&t.task.id, json!({"status": "in_progress"}), &ui())
        .await;
    let after = f
        .up(
            &t.task.id,
            json!({"title": "T2", "description": "d"}),
            &ui(),
        )
        .await;
    let a = &after.activity;
    assert_eq!(enum_str!(&a[0].activity_type), "task.updated");
    assert_eq!(
        json!(a[0].payload["changed"]),
        json!(["title", "description"])
    );
    assert_eq!(a[0].agent_id, None);
    assert_eq!(enum_str!(&a[1].activity_type), "task.status_changed");
    assert_eq!(
        json!(a[1].payload),
        json!({"from": "todo", "to": "in_progress"})
    );
    // Key order of the stored payload (JSON.stringify of the Node object).
    assert_eq!(
        f.raw_payload(&t.task.id, "task.updated").await,
        r#"{"changed":["title","description"],"before":{"title":"T","description":null}}"#
    );
}

// Ported from services.test.ts "update with an agent actor cannot reassign a task held by a live agent; UI actor can"
#[tokio::test]
async fn agent_cannot_reassign_a_task_held_by_a_live_agent() {
    let f = fx().await;
    let (a, project) = f.register("alice", "demo").await;
    let (b, _) = f.register("bob", "demo").await;
    let task = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    let id = task.task.id.as_str();
    // claim (not ported here): assignee + in_progress by the UI.
    f.up(
        id,
        json!({"assignedAgentId": a.id, "status": "in_progress"}),
        &ui(),
    )
    .await;
    assert_eq!(
        conflict(
            f.try_up(id, json!({"assignedAgentId": b.id}), &ag(&b.id))
                .await
        ),
        "Task is held by alice; use claim_task"
    );
    conflict(
        f.try_up(id, json!({"assignedAgentId": null}), &ag(&b.id))
            .await,
    );
    assert_eq!(
        f.up(id, json!({"title": "T2"}), &ag(&b.id))
            .await
            .task
            .title,
        "T2"
    );
    let d = f.up(id, json!({"assignedAgentId": b.id}), &ag(&a.id)).await;
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(b.id.as_str()));
    let stale = (chrono::Utc::now() - chrono::Duration::minutes(20)).to_rfc3339();
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '{stale}' WHERE id = '{}'",
        b.id
    ))
    .await;
    let d = f.up(id, json!({"assignedAgentId": a.id}), &ag(&a.id)).await;
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(a.id.as_str()));
    let d = f.up(id, json!({"assignedAgentId": null}), &ui()).await;
    assert_eq!(d.task.assigned_agent_id, None);
}

// Ported from services.test.ts "update blockedBy replaces the set and records task.dependencies_changed {added,
// removed}; same set is a no-op"
#[tokio::test]
async fn update_blocked_by_replaces_the_set() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await;
    let c = f
        .create(
            json!({"projectId": project.id, "title": "C", "blockedBy": [a.task.id]}),
            &ui(),
        )
        .await;
    let d = f
        .up(&c.task.id, json!({"blockedBy": [b.task.id]}), &ui())
        .await;
    assert_eq!(d.task.blocked_by, vec![b.task.id.clone()]);
    assert_eq!(
        f.payloads(&c.task.id, "task.dependencies_changed").await[0],
        json!({"added": [b.task.id], "removed": [a.task.id]})
    );
    f.clear();
    f.up(
        &c.task.id,
        json!({"blockedBy": [b.task.id, b.task.id]}),
        &ui(),
    )
    .await;
    assert_eq!(
        f.payloads(&c.task.id, "task.dependencies_changed")
            .await
            .len(),
        2
    );
    assert_eq!(f.events(), Vec::<Value>::new());
    let d = f.up(&c.task.id, json!({"blockedBy": []}), &ui()).await;
    assert!(d.task.blocked_by.is_empty() && d.task.is_ready);
}

// Ported from services.test.ts "rejects a cycle A -> B -> C -> A with the path in the message"
#[tokio::test]
async fn update_rejects_a_dependency_cycle() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await;
    let c = f
        .create(json!({"projectId": project.id, "title": "C"}), &ui())
        .await;
    f.up(&a.task.id, json!({"blockedBy": [b.task.id]}), &ui())
        .await;
    f.up(&b.task.id, json!({"blockedBy": [c.task.id]}), &ui())
        .await;
    assert_eq!(
        conflict(
            f.try_up(&c.task.id, json!({"blockedBy": [a.task.id]}), &ui())
                .await
        ),
        format!(
            "Dependency cycle: #{c} -> #{a} -> #{b} -> #{c}",
            a = a.task.id,
            b = b.task.id,
            c = c.task.id
        )
    );
}

// Ported from services.test.ts "isReady flips when a prerequisite becomes done or is reopened; emits task.changed for
// dependents"
#[tokio::test]
async fn is_ready_flips_and_dependents_get_task_changed() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let c = f
        .create(
            json!({"projectId": project.id, "title": "C", "blockedBy": [a.task.id]}),
            &ui(),
        )
        .await;
    let dep = json!({"type": "task.changed", "projectId": project.id, "taskId": c.task.id, "status": "todo"});
    f.clear();
    f.up(&a.task.id, json!({"status": "done"}), &ui()).await;
    assert_eq!(f.get(&c.task.id).await["isReady"], true);
    assert!(f.events().contains(&dep));
    f.clear();
    f.up(&a.task.id, json!({"status": "todo"}), &ui()).await;
    assert_eq!(f.get(&c.task.id).await["isReady"], false);
    assert!(f.events().contains(&dep));
    f.clear();
    f.up(&a.task.id, json!({"status": "in_progress"}), &ui())
        .await;
    assert!(!f.events().contains(&dep));
}

// Ported from services.test.ts "agent cannot move a not-ready task to in_progress (update, create with status, claim);
// UI actor can" (the claim steps are the claim port's)
#[tokio::test]
async fn agent_cannot_start_a_task_that_is_not_ready() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = ag(&agent.id);
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await;
    f.up(&b.task.id, json!({"blockedBy": [a.task.id]}), &ui())
        .await;
    assert_eq!(
        conflict(
            f.try_up(&b.task.id, json!({"status": "in_progress"}), &actor)
                .await
        ),
        format!(
            "Task #{} is waiting on: #{} 'A' (todo); finish those first or pick a task with isReady: true",
            b.task.id, a.task.id
        )
    );
    assert_eq!(f.get(&b.task.id).await["status"], "todo");
    assert_eq!(
        f.up(&b.task.id, json!({"status": "blocked"}), &actor)
            .await
            .task
            .status,
        Status::Blocked
    );
    let d = f
        .up(&b.task.id, json!({"assignedAgentId": agent.id}), &actor)
        .await;
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(agent.id.as_str()));
    let d = f
        .up(&b.task.id, json!({"status": "in_progress"}), &ui())
        .await;
    assert_eq!(
        (d.task.status, d.task.is_ready),
        (Status::InProgress, false)
    );
}

// Ported from services.test.ts "setting the task to done cancels open questions with reason task_done in one
// transaction" (questions are inserted as rows; `ask` / `answer` are not ported)
#[tokio::test]
async fn done_cancels_open_questions() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let task = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    let q1 = f
        .question(&project.id, &task.task.id, "2026-01-01T00:00:00.000Z")
        .await;
    f.sql(&format!(
        "UPDATE questions SET status = 'answered' WHERE id = '{q1}'"
    ))
    .await;
    let q2 = f
        .question(&project.id, &task.task.id, "2026-01-01T00:00:01.000Z")
        .await;
    f.clear();
    let done = f
        .up(&task.task.id, json!({"status": "done"}), &ag(&agent.id))
        .await;
    assert_eq!(done.task.open_questions, 0);
    assert_eq!(f.question_status(&q1).await, "answered");
    assert_eq!(f.question_status(&q2).await, "cancelled");
    assert_eq!(
        f.payloads(&task.task.id, "question.cancelled").await,
        vec![json!({"questionId": q2, "reason": "task_done"})]
    );
    assert!(f.events().contains(&json!({
        "type": "question.changed", "projectId": project.id, "taskId": task.task.id, "questionId": q2
    })));
    f.up(&task.task.id, json!({"status": "in_progress"}), &ui())
        .await;
    assert_eq!(f.question_status(&q2).await, "cancelled");
}

// --- tasks.summary

fn handoff(changed: &str, files: &[&str], remaining: &str) -> Value {
    json!({"changed": changed, "files": files, "remaining": remaining})
}

async fn summary_setup(f: &Fx) -> (Agent, Project, TaskDetail, Actor) {
    let (agent, project) = f.register("alice", "demo").await;
    let task = f
        .create(
            json!({"projectId": project.id, "title": "T", "agentId": agent.id}),
            &ag(&agent.id),
        )
        .await;
    f.clear();
    let actor = ag(&agent.id);
    (agent, project, task, actor)
}

// Ported from services.test.ts "stores summary with author and timestamp and records task.handoff"
#[tokio::test]
async fn summary_is_stored_with_author_and_records_task_handoff() {
    let f = fx().await;
    let (agent, project, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    let d = f
        .up(
            id,
            json!({"summary": handoff("Did it", &["a.ts"], "tests")}),
            &actor,
        )
        .await;
    let s = j(&d)["summary"].clone();
    assert_eq!(
        (
            &s["changed"],
            &s["files"],
            &s["remaining"],
            &s["agentId"],
            &s["agentName"]
        ),
        (
            &json!("Did it"),
            &json!(["a.ts"]),
            &json!("tests"),
            &json!(agent.id),
            &json!("alice")
        )
    );
    assert!(chrono::DateTime::parse_from_rfc3339(s["createdAt"].as_str().unwrap()).is_ok());
    assert_eq!(enum_str!(&d.activity[0].activity_type), "task.handoff");
    assert_eq!(d.activity[0].agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(
        json!(d.activity[0].payload),
        json!({"changed": "Did it", "files": ["a.ts"], "remaining": "tests"})
    );
    assert_eq!(f.get(id).await["summary"], s);
    assert!(f.events().contains(&json!({
        "type": "task.changed", "projectId": project.id, "taskId": id, "status": "todo"
    })));
}

// Ported from services.test.ts "normalises files (trim, dedupe) and rejects invalid input ..." (the service part)
#[tokio::test]
async fn summary_files_are_normalised() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let d = f
        .up(
            &task.task.id,
            json!({"summary": {"changed": "  x  ", "files": [" a.ts", "b.ts", "a.ts "]}}),
            &actor,
        )
        .await;
    let s = j(&d)["summary"].clone();
    assert_eq!(
        (&s["changed"], &s["files"], &s["remaining"]),
        (&json!("x"), &json!(["a.ts", "b.ts"]), &json!(""))
    );
}

// Ported from services.test.ts "identical summary is a no-op (no activity, no events)"
#[tokio::test]
async fn identical_summary_is_a_no_op() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    let first = f
        .up(id, json!({"summary": handoff("x", &["a"], "")}), &actor)
        .await;
    f.clear();
    let n = f.acts(id).await.len();
    let again = f
        .up(id, json!({"summary": handoff("x", &["a"], "")}), &actor)
        .await;
    assert_eq!(again.summary, first.summary);
    assert_eq!(f.acts(id).await.len(), n);
    assert_eq!(f.non_agent(), Vec::<Value>::new());
}

// Ported from services.test.ts "retro round-trips: trimmed, omitted when empty, a changed retro is a new handoff"
#[tokio::test]
async fn retro_round_trips() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    let put = |retro: Value| {
        f.up(
            id,
            json!({"summary": {"changed": "x", "files": ["a"], "retro": retro}}),
            &actor,
        )
    };
    let first = put(json!({"friction": ["  flaky test "], "notes": " slow "})).await;
    let want = json!({"friction": ["flaky test"], "notes": "slow"});
    assert_eq!(j(&first)["summary"]["retro"], want);
    assert_eq!(f.get(id).await["summary"]["retro"], want);
    assert_eq!(f.payloads(id, "task.handoff").await[0]["retro"], want);
    let n = f.acts(id).await.len();
    put(json!({"friction": ["flaky test"], "notes": "slow"})).await;
    assert_eq!(f.acts(id).await.len(), n);
    put(json!({"friction": ["flaky test", "unclear brief"]})).await;
    assert_eq!(
        f.get(id).await["summary"]["retro"],
        json!({"friction": ["flaky test", "unclear brief"]})
    );
    assert!(f.acts(id).await.len() > n);
    put(json!({"friction": [], "notes": "  "})).await;
    assert!(f.get(id).await["summary"].get("retro").is_none());
}

// `[]` = stated as none and must survive; absent = not stated (AWM-684).
#[tokio::test]
async fn typed_handoff_lists_round_trip() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    let put = |s: Value| f.up(id, json!({"summary": s}), &actor);
    put(
        json!({"changed": "x", "followUps": [], "ownerActions": [{"text": " pay "}],
               "notVerified": [" on Windows "]}),
    )
    .await;
    let s = f.get(id).await["summary"].clone();
    assert_eq!(s["followUps"], json!([]));
    assert_eq!(s["ownerActions"], json!([{"text": "pay"}]));
    assert_eq!(s["notVerified"], json!(["on Windows"]));
    assert_eq!(
        f.payloads(id, "task.handoff").await[0],
        json!({"changed": "x", "files": [], "remaining": "", "followUps": [],
               "ownerActions": [{"text": "pay"}], "notVerified": ["on Windows"]})
    );
    let h = f.svc.handoff_history(id).await.unwrap();
    assert_eq!(json!(h.handoffs[0])["followUps"], json!([]));
    // `[]` and absent are different handoffs; the same lists again are a no-op.
    put(json!({"changed": "y", "followUps": []})).await;
    let n = f.acts(id).await.len();
    put(json!({"changed": "y", "followUps": []})).await;
    assert_eq!(f.acts(id).await.len(), n);
    put(json!({"changed": "y"})).await;
    assert!(f.acts(id).await.len() > n);
    let s = f.get(id).await["summary"].clone();
    for k in ["followUps", "ownerActions", "notVerified"] {
        assert!(s.get(k).is_none(), "{k}");
    }
}

// Ported from services.test.ts "summary null clears it and records task.updated {changed: [summary]}"
#[tokio::test]
async fn summary_null_clears_it() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    f.up(id, json!({"summary": handoff("x", &[], "")}), &actor)
        .await;
    let d = f.up(id, json!({"summary": null}), &actor).await;
    assert_eq!(d.summary, None);
    assert_eq!(enum_str!(&d.activity[0].activity_type), "task.updated");
    assert_eq!(
        json!(d.activity[0].payload),
        json!({"changed": ["summary"]})
    );
    let n = f.acts(id).await.len();
    f.up(id, json!({"summary": null}), &actor).await;
    assert_eq!(f.acts(id).await.len(), n);
}

// Ported from services.test.ts "status + summary in one call: status_changed then task.handoff, single task.changed"
#[tokio::test]
async fn status_and_summary_in_one_call() {
    let f = fx().await;
    let (_, _, task, actor) = summary_setup(&f).await;
    let id = task.task.id.as_str();
    f.up(
        id,
        json!({"status": "done", "title": "T2", "summary": handoff("x", &[], "")}),
        &actor,
    )
    .await;
    let mut types = f.types(id).await;
    types.reverse();
    assert_eq!(
        types[types.len() - 3..],
        ["task.status_changed", "task.handoff", "task.updated"]
    );
    let changed: Vec<Value> = f
        .of_type("task.changed")
        .into_iter()
        .filter(|e| e["taskId"] == id)
        .collect();
    assert_eq!(changed.len(), 1);
}

// Ported from services.test.ts "done without summary is allowed; reopen keeps the summary" and "UI write (no actor)
// stores agentId/agentName null"
#[tokio::test]
async fn done_without_summary_and_ui_summary() {
    let f = fx().await;
    let (_, project, task, actor) = summary_setup(&f).await;
    let bare = f
        .create(json!({"projectId": project.id, "title": "bare"}), &ui())
        .await;
    assert_eq!(
        f.up(&bare.task.id, json!({"status": "done"}), &actor)
            .await
            .summary,
        None
    );
    let id = task.task.id.as_str();
    let d = f
        .up(
            id,
            json!({"status": "done", "summary": handoff("x", &[], "")}),
            &actor,
        )
        .await;
    let reopened = f.up(id, json!({"status": "in_progress"}), &actor).await;
    assert_eq!(reopened.summary, d.summary);
    let by_hand = f
        .up(
            &bare.task.id,
            json!({"summary": handoff("by hand", &[], "")}),
            &ui(),
        )
        .await;
    let s = j(&by_hand)["summary"].clone();
    assert_eq!(
        (&s["agentId"], &s["agentName"]),
        (&Value::Null, &Value::Null)
    );
}

// --- links

/// A project with `rootPath` and an agent task (`setup('/repo')` of the links tests).
async fn links_setup(f: &Fx) -> (Project, TaskDetail, Actor) {
    let (agent, project) = f.register("alice", "demo").await;
    f.sql(&format!(
        "UPDATE projects SET root_path = '/repo' WHERE id = '{}'",
        project.id
    ))
    .await;
    let task = f
        .create(
            json!({"projectId": project.id, "title": "T"}),
            &ag(&agent.id),
        )
        .await;
    (project, task, ag(&agent.id))
}

// Ported from services.test.ts "tasks.update with files/commits replaces the lists and records links.changed
// added/removed (not task.updated)" (`addLinks` is not ported: the links go in as raw SQL)
#[tokio::test]
async fn files_and_commits_replace_the_lists() {
    let f = fx().await;
    let (_, task, actor) = links_setup(&f).await;
    let id = task.task.id.as_str();
    f.sql(&format!(
        r#"UPDATE tasks SET files = '["a.ts","b.ts"]', commits = '["abc1234"]' WHERE id = '{id}'"#
    ))
    .await;
    let d = f
        .up(
            id,
            json!({"files": ["b.ts", "/repo/c.ts"], "commits": []}),
            &actor,
        )
        .await;
    assert_eq!(
        (j(&d)["files"].clone(), j(&d)["commits"].clone()),
        (json!(["b.ts", "c.ts"]), json!([]))
    );
    assert_eq!(
        f.payloads(id, "links.changed").await[0],
        json!({
            "subtaskId": null,
            "added": {"files": ["c.ts"], "commits": []},
            "removed": {"files": ["a.ts"], "commits": ["abc1234"]},
            "before": {"files": ["a.ts", "b.ts"], "commits": ["abc1234"]},
        })
    );
    assert!(!f.types(id).await.contains(&"task.updated".to_string()));
    f.clear();
    let n = f.acts(id).await.len();
    f.up(id, json!({"files": ["c.ts", "b.ts"]}), &actor).await;
    assert_eq!(f.acts(id).await.len(), n);
    assert_eq!(f.non_agent(), Vec::<Value>::new());
}

// Ported from services.test.ts "a new handoff merges its files into the task links (one source of truth), up to the cap"
#[tokio::test]
async fn a_new_handoff_merges_its_files_into_the_links() {
    let f = fx().await;
    let (_, task, actor) = links_setup(&f).await;
    let id = task.task.id.as_str();
    f.sql(&format!(
        r#"UPDATE tasks SET files = '["a.ts"]' WHERE id = '{id}'"#
    ))
    .await;
    let d = f
        .up(
            id,
            json!({"status": "done", "summary": handoff("x", &["/repo/a.ts", "b.ts"], "")}),
            &actor,
        )
        .await;
    assert_eq!(j(&d)["files"], json!(["a.ts", "b.ts"]));
    assert_eq!(j(&d)["summary"]["files"], json!(["/repo/a.ts", "b.ts"]));
    let mut types = f.types(id).await;
    types.reverse();
    assert_eq!(
        types[types.len() - 3..],
        ["task.status_changed", "links.changed", "task.handoff"]
    );
    let many: Vec<String> = (0..200).map(|i| format!("f{i}")).collect();
    f.up(id, json!({"files": many}), &actor).await;
    let full = f
        .up(
            id,
            json!({"summary": handoff("y", &["extra.ts"], "")}),
            &actor,
        )
        .await;
    let files = j(&full)["files"].as_array().unwrap().clone();
    assert_eq!(files.len(), 200);
    assert!(!files.contains(&json!("extra.ts")));
    assert_eq!(full.summary.unwrap().changed, "y");
}

// Ported from services.test.ts "tasks.update with prs replaces the list and records removed/added prs in links.changed"
#[tokio::test]
async fn prs_replace_the_list() {
    let f = fx().await;
    let (_, task, actor) = links_setup(&f).await;
    let id = task.task.id.as_str();
    let a = "https://github.com/o/r/pull/1";
    let b = "https://github.com/o/r/pull/2";
    f.sql(&format!(
        r#"UPDATE tasks SET prs = '["{a}"]' WHERE id = '{id}'"#
    ))
    .await;
    let d = f.up(id, json!({"prs": [format!("{b}/"), b]}), &actor).await;
    assert_eq!(j(&d)["prs"], json!([b]));
    assert_eq!(
        f.payloads(id, "links.changed").await[0],
        json!({
            "subtaskId": null,
            "added": {"files": [], "commits": [], "prs": [b]},
            "removed": {"files": [], "commits": [], "prs": [a]},
            "before": {"files": [], "commits": [], "prs": [a]},
        })
    );
    assert!(!f.types(id).await.contains(&"task.updated".to_string()));
    // The removed PR is marked so the key sync never relinks it.
    assert_eq!(
        f.scalar_i(&format!(
            "SELECT COUNT(*) FROM task_pr_sources WHERE task_id = '{id}' AND url = '{a}' AND removed_at IS NOT NULL"
        ))
        .await,
        1
    );
    let n = f.payloads(id, "links.changed").await.len();
    f.up(id, json!({"prs": [b]}), &actor).await;
    assert_eq!(f.payloads(id, "links.changed").await.len(), n);
    assert_eq!(
        j(&f.up(id, json!({"prs": []}), &actor).await)["prs"],
        json!([])
    );
}

// --- task sprints

async fn sprint_setup(f: &Fx) -> (Project, String, String, String) {
    let (_, project) = f.register("alice", "demo").await;
    let planned = f
        .sprint(&project.id, "sp-planned", "Sprint 2", "planned")
        .await;
    let active = f
        .sprint(&project.id, "sp-active", "Sprint 1", "active")
        .await;
    let completed = f
        .sprint(&project.id, "sp-done", "Sprint 0", "completed")
        .await;
    (project, planned, active, completed)
}

// Ported from services.test.ts "update moves a task between sprints and to the backlog, recording sprintId {from, to}
// and before.sprintId"
#[tokio::test]
async fn update_moves_a_task_between_sprints() {
    let f = fx().await;
    let (project, planned, active, _) = sprint_setup(&f).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.clear();
    assert_eq!(
        f.up(id, json!({"sprint": "Sprint 2"}), &ui())
            .await
            .task
            .sprint_id,
        Some(planned.clone())
    );
    assert_eq!(
        f.payloads(id, "task.updated").await[0],
        json!({"changed": ["sprintId"], "sprintId": {"from": null, "to": planned}, "before": {"sprintId": null}})
    );
    assert!(f.of_type("task.changed").iter().any(|e| e["taskId"] == id));
    assert_eq!(
        f.up(id, json!({"sprintId": active}), &ui())
            .await
            .task
            .sprint_id,
        Some(active.clone())
    );
    let p = &f.payloads(id, "task.updated").await[0];
    assert_eq!(
        (&p["sprintId"], &p["before"]),
        (
            &json!({"from": planned, "to": active}),
            &json!({"sprintId": planned})
        )
    );
    assert_eq!(
        f.up(id, json!({"sprint": null}), &ui())
            .await
            .task
            .sprint_id,
        None
    );
    assert_eq!(
        f.payloads(id, "task.updated").await[0]["sprintId"],
        json!({"from": active, "to": null})
    );
    let n = f.acts(id).await.len();
    f.up(id, json!({"sprintId": null}), &ui()).await;
    assert_eq!(f.acts(id).await.len(), n);
}

// Ported from services.test.ts "rejects an unknown sprint, a missing active one, another project's and a completed
// (read-only) target" (the update cases)
#[tokio::test]
async fn update_rejects_bad_sprint_targets() {
    let f = fx().await;
    let (project, _, _, completed) = sprint_setup(&f).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let id = t.task.id.as_str();
    assert_eq!(
        not_found(f.try_up(id, json!({"sprint": "nope"}), &ui()).await),
        "Sprint not found: nope (available: Sprint 1, Sprint 2)"
    );
    not_found(f.try_up(id, json!({"sprintId": "missing"}), &ui()).await);
    let (_, other) = f.register("bob", "other").await;
    let foreign = f.sprint(&other.id, "sp-other", "Foreign", "planned").await;
    assert_eq!(
        conflict(f.try_up(id, json!({"sprintId": foreign}), &ui()).await),
        "Sprint Foreign belongs to another project"
    );
    conflict(f.try_up(id, json!({"sprintId": completed}), &ui()).await);
    assert_eq!(
        conflict(f.try_up(id, json!({"sprint": "sprint 0"}), &ui()).await),
        "Sprint Sprint 0 is completed (read-only)"
    );
    assert_eq!(f.get(id).await["sprintId"], Value::Null);
}

// Ported from services.test.ts "a task in a completed sprint may leave it, and naming its own sprint again is a no-op"
#[tokio::test]
async fn a_task_may_leave_a_completed_sprint() {
    let f = fx().await;
    let (project, planned, _, completed) = sprint_setup(&f).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.sql(&format!(
        "UPDATE tasks SET sprint_id = '{completed}' WHERE id = '{id}'"
    ))
    .await;
    assert_eq!(
        j(
            &f.up(id, json!({"sprintId": completed, "priority": "p1"}), &ui())
                .await
        )["priority"],
        "p1"
    );
    assert_eq!(
        f.up(id, json!({"sprintId": planned}), &ui())
            .await
            .task
            .sprint_id,
        Some(planned.clone())
    );
    assert_eq!(
        f.payloads(id, "task.updated").await[0]["sprintId"],
        json!({"from": completed, "to": planned})
    );
}

// --- definition of done

async fn with_dod(f: &Fx, texts: &[&str]) -> Project {
    let p = f.project(json!({"name": "demo"})).await;
    f.update_project(&p.id, json!({"definitionOfDone": texts}))
        .await
}

async fn dod_activity(f: &Fx, id: &str) -> Vec<(String, Value)> {
    let mut v: Vec<(String, Value)> = f
        .acts(id)
        .await
        .into_iter()
        .filter(|a| a.0 == "task.status_changed" || a.0 == "task.updated")
        .map(|a| (a.0, a.1))
        .collect();
    v.reverse();
    v
}

fn confirmed(d: &TaskDetail) -> Vec<bool> {
    d.task
        .dod_check
        .as_ref()
        .map(|c| c.items.iter().map(|i| i.confirmed).collect())
        .unwrap_or_default()
}

// Ported from services.test.ts "tasks.update to done snapshots the DoD with confirmed ids and records dod counts on
// status_changed"
#[tokio::test]
async fn done_snapshots_the_dod() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass", "Docs updated", "Typecheck"]).await;
    let d = &p.definition_of_done;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    assert_eq!(t.task.dod_check, None);
    let done = f
        .up(
            &t.task.id,
            json!({"status": "done", "dodConfirmed": [d[0].id, d[2].id, d[0].id]}),
            &ui(),
        )
        .await;
    assert_eq!(confirmed(&done), [true, false, true]);
    assert!(!done.task.dod_check.as_ref().unwrap().checked_at.is_empty());
    assert_eq!(
        dod_activity(&f, &t.task.id).await,
        [(
            "task.status_changed".to_string(),
            json!({"from": "todo", "to": "done", "dod": {"confirmed": 2, "total": 3}})
        )]
    );
}

// Ported from services.test.ts "tasks.update to done without dodConfirmed succeeds (no hard block) with all items
// unconfirmed"
#[tokio::test]
async fn done_without_dod_confirmed_succeeds() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.update_project(&project.id, json!({"definitionOfDone": ["Tests pass"]}))
        .await;
    let t = f
        .create(
            json!({"projectId": project.id, "title": "x", "agentId": agent.id}),
            &ui(),
        )
        .await;
    let done = f
        .up(&t.task.id, json!({"status": "done"}), &ag(&agent.id))
        .await;
    assert_eq!(done.task.status, Status::Done);
    assert_eq!(confirmed(&done), [false]);
}

// Ported from services.test.ts "tasks.update with an unknown dodConfirmed id throws ConflictError listing the items and
// writes nothing"
#[tokio::test]
async fn unknown_dod_id_writes_nothing() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass"]).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    f.clear();
    let r = f
        .try_up(
            &t.task.id,
            json!({"status": "done", "notes": "n", "dodConfirmed": ["nope"]}),
            &ui(),
        )
        .await;
    assert_eq!(
        conflict(r),
        format!(
            "Unknown DoD item ids: nope. Current items: {}=Tests pass",
            p.definition_of_done[0].id
        )
    );
    let g = f.get(&t.task.id).await;
    assert_eq!(
        (&g["status"], &g["notes"], &g["dodCheck"]),
        (&json!("todo"), &Value::Null, &Value::Null)
    );
    assert_eq!(f.events(), Vec::<Value>::new());
}

// Ported from services.test.ts "tasks.update dodConfirmed on a done task replaces the set and records task.updated
// [dodCheck]"
#[tokio::test]
async fn dod_confirmed_on_a_done_task_replaces_the_set() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass", "Docs updated"]).await;
    let d = &p.definition_of_done;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.up(
        id,
        json!({"status": "done", "dodConfirmed": [d[0].id]}),
        &ui(),
    )
    .await;
    let after = f.up(id, json!({"dodConfirmed": [d[1].id]}), &ui()).await;
    assert_eq!(confirmed(&after), [false, true]);
    f.clear();
    f.up(id, json!({"dodConfirmed": [d[1].id]}), &ui()).await;
    assert_eq!(f.events(), Vec::<Value>::new());
    conflict(f.try_up(id, json!({"dodConfirmed": ["nope"]}), &ui()).await);
    assert_eq!(
        dod_activity(&f, id).await,
        [
            (
                "task.status_changed".to_string(),
                json!({"from": "todo", "to": "done", "dod": {"confirmed": 1, "total": 2}})
            ),
            ("task.updated".to_string(), json!({"changed": ["dodCheck"]})),
        ]
    );
}

// Ported from services.test.ts "tasks.update dodConfirmed on a non-done task throws ConflictError"
#[tokio::test]
async fn dod_confirmed_on_a_non_done_task_conflicts() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass"]).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let did = &p.definition_of_done[0].id;
    assert_eq!(
        conflict(
            f.try_up(&t.task.id, json!({"dodConfirmed": [did]}), &ui())
                .await
        ),
        "dodConfirmed only applies when the task is or becomes done"
    );
    f.up(&t.task.id, json!({"status": "done"}), &ui()).await;
    conflict(
        f.try_up(
            &t.task.id,
            json!({"status": "in_progress", "dodConfirmed": [did]}),
            &ui(),
        )
        .await,
    );
}

// Ported from services.test.ts "reopening a done task clears dodCheck; re-done takes a fresh snapshot"
#[tokio::test]
async fn reopening_clears_the_dod_check() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass"]).await;
    let did = &p.definition_of_done[0].id;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.up(id, json!({"status": "done", "dodConfirmed": [did]}), &ui())
        .await;
    assert_eq!(
        f.up(id, json!({"status": "in_progress"}), &ui())
            .await
            .task
            .dod_check,
        None
    );
    assert_eq!(
        confirmed(&f.up(id, json!({"status": "done"}), &ui()).await),
        [false]
    );
    let payloads: Vec<Value> = dod_activity(&f, id)
        .await
        .into_iter()
        .map(|a| a.1)
        .collect();
    assert_eq!(
        payloads,
        [
            json!({"from": "todo", "to": "done", "dod": {"confirmed": 1, "total": 1}}),
            json!({"from": "done", "to": "in_progress"}),
            json!({"from": "in_progress", "to": "done", "dod": {"confirmed": 0, "total": 1}}),
        ]
    );
}

// Ported from services.test.ts "a project without DoD leaves dodCheck null; dodConfirmed ids are then unknown"
#[tokio::test]
async fn a_project_without_dod() {
    let f = fx().await;
    let p = with_dod(&f, &[]).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    assert!(
        conflict(
            f.try_up(id, json!({"status": "done", "dodConfirmed": ["x"]}), &ui())
                .await
        )
        .starts_with("Unknown DoD item ids: x")
    );
    let done = f
        .up(id, json!({"status": "done", "dodConfirmed": []}), &ui())
        .await;
    assert_eq!(done.task.dod_check, None);
    assert_eq!(
        dod_activity(&f, id).await,
        [(
            "task.status_changed".to_string(),
            json!({"from": "todo", "to": "done"})
        )]
    );
    let p2 = f
        .update_project(&p.id, json!({"definitionOfDone": ["Tests pass"]}))
        .await;
    let late = f
        .up(
            id,
            json!({"dodConfirmed": [p2.definition_of_done[0].id]}),
            &ui(),
        )
        .await;
    assert_eq!(confirmed(&late), [true]);
    assert_eq!(late.task.dod_check.unwrap().items[0].text, "Tests pass");
}

// Ported from services.test.ts "the snapshot is unaffected by later DoD edits; confirmations validate against the
// snapshot"
#[tokio::test]
async fn the_snapshot_is_unaffected_by_later_dod_edits() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass", "Docs updated"]).await;
    let d = p.definition_of_done.clone();
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    let done = f.up(id, json!({"status": "done"}), &ui()).await;
    let edited = f
        .update_project(
            &p.id,
            json!({"definitionOfDone": ["Tests pass", "Changelog"]}),
        )
        .await;
    assert_eq!(f.get(id).await["dodCheck"], j(&done)["dodCheck"]);
    conflict(
        f.try_up(
            id,
            json!({"dodConfirmed": [edited.definition_of_done[1].id]}),
            &ui(),
        )
        .await,
    );
    let after = f
        .up(id, json!({"dodConfirmed": [d[0].id, d[1].id]}), &ui())
        .await;
    let items: Vec<(String, bool)> = after
        .task
        .dod_check
        .unwrap()
        .items
        .into_iter()
        .map(|i| (i.text, i.confirmed))
        .collect();
    assert_eq!(
        items,
        [
            ("Tests pass".to_string(), true),
            ("Docs updated".to_string(), true)
        ]
    );
}

// Ported from checks.test.ts (auto-confirm): a green test + typecheck run confirms the matching DoD item on done.
#[tokio::test]
async fn green_checks_auto_confirm_the_tests_item() {
    let f = fx().await;
    let p = with_dod(&f, &["Typecheck and related tests green", "Docs updated"]).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    for (k, kind) in ["test", "typecheck"].iter().enumerate() {
        f.sql(&format!(
            "INSERT INTO task_checks (id, task_id, kind, status, command, created_at) \
             VALUES ('c{k}', '{id}', '{kind}', 'passed', 'x', '2026-01-01T00:00:0{k}.000Z')"
        ))
        .await;
    }
    let done = f.up(id, json!({"status": "done"}), &ui()).await;
    assert_eq!(confirmed(&done), [true, false]);
    assert_eq!(
        f.payloads(id, "task.status_changed").await[0],
        json!({"from": "todo", "to": "done", "dod": {"confirmed": 1, "total": 2},
               "dodAutoConfirmed": [p.definition_of_done[0].id]})
    );
}

// --- archiving

// Ported from services.test.ts "update archived:true archives a done task, records task.archived, emits task.changed"
#[tokio::test]
async fn archived_true_archives_a_done_task() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "status": "done"}),
            &ui(),
        )
        .await;
    let id = t.task.id.as_str();
    f.clear();
    let d = f.up(id, json!({"archived": true}), &ui()).await;
    assert!(d.task.archived_at.is_some());
    let first = &f.acts(id).await[0];
    assert_eq!(
        (first.0.as_str(), &first.1, &first.2),
        ("task.archived", &json!({"auto": false}), &Value::Null)
    );
    let ev = f.events();
    assert!(ev.contains(
        &json!({"type": "task.changed", "projectId": p.id, "taskId": id, "status": "done"})
    ));
    assert!(ev.contains(&json!({"type": "activity.added", "projectId": p.id, "taskId": id})));
    let n = f.acts(id).await.len();
    f.up(id, json!({"archived": true}), &ui()).await;
    assert_eq!(f.acts(id).await.len(), n);
}

// Ported from services.test.ts "update archived:true on a non-done task throws ConflictError and writes nothing" and
// "status + archived in one call: done+archive ok, todo+archive conflicts"
#[tokio::test]
async fn archiving_needs_done() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "T"}), &ui())
        .await;
    let before = f.types(&t.task.id).await;
    assert_eq!(
        conflict(
            f.try_up(
                &t.task.id,
                json!({"archived": true, "title": "renamed"}),
                &ui()
            )
            .await
        ),
        "Only done tasks can be archived (status: todo)"
    );
    assert_eq!(f.get(&t.task.id).await["title"], "T");
    assert_eq!(f.types(&t.task.id).await, before);

    let a = f
        .create(
            json!({"projectId": p.id, "title": "A", "status": "in_progress"}),
            &ui(),
        )
        .await;
    let d = f
        .up(
            &a.task.id,
            json!({"status": "done", "archived": true}),
            &ui(),
        )
        .await;
    assert!(d.task.archived_at.is_some());
    let types = f.types(&a.task.id).await;
    assert!(
        types.contains(&"task.archived".into()) && types.contains(&"task.status_changed".into())
    );
    conflict(
        f.try_up(
            &a.task.id,
            json!({"status": "todo", "archived": true}),
            &ui(),
        )
        .await,
    );
    assert_eq!(f.get(&a.task.id).await["status"], "done");
}

// Ported from services.test.ts "reopening an archived task unarchives it with reason reopened" and "archived:false
// unarchives (manual) and bumps updatedAt; repeated value is a no-op"
#[tokio::test]
async fn unarchiving() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let t = f
        .create(
            json!({"projectId": p.id, "title": "T", "status": "done"}),
            &ui(),
        )
        .await;
    let id = t.task.id.as_str();
    f.up(id, json!({"archived": true}), &ui()).await;
    let d = f.up(id, json!({"status": "in_progress"}), &ui()).await;
    assert_eq!(
        (d.task.status, d.task.archived_at),
        (Status::InProgress, None)
    );
    assert_eq!(
        (f.acts(id).await[0].0.as_str(), &f.acts(id).await[0].1),
        ("task.unarchived", &json!({"reason": "reopened"}))
    );

    let u = f
        .create(
            json!({"projectId": p.id, "title": "U", "status": "done"}),
            &ui(),
        )
        .await;
    let uid = u.task.id.as_str();
    f.up(uid, json!({"archived": true}), &ui()).await;
    f.sql(&format!(
        "UPDATE tasks SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = '{uid}'"
    ))
    .await;
    let d = f.up(uid, json!({"archived": false}), &ui()).await;
    assert_eq!(
        (d.task.status, d.task.archived_at.clone()),
        (Status::Done, None)
    );
    assert!(d.task.updated_at.as_str() > "2020-01-01T00:00:00.000Z");
    assert_eq!(f.acts(uid).await[0].1, json!({"reason": "manual"}));
    let n = f.acts(uid).await.len();
    f.up(uid, json!({"archived": false}), &ui()).await;
    assert_eq!(f.acts(uid).await.len(), n);
}

// --- tasks.move

async fn move_setup(f: &Fx, n: usize) -> (Project, Vec<TaskDetail>) {
    let p = f.project(json!({"name": "demo"})).await;
    let mut ts = Vec::new();
    for i in 0..n {
        ts.push(
            f.create(
                json!({"projectId": p.id, "title": format!("t{}", i + 1)}),
                &ui(),
            )
            .await,
        );
    }
    (p, ts)
}

// Ported from services.test.ts "reorders before beforeId and renumbers positions to 1..n" and "beforeId null /
// omitted moves to the end"
#[tokio::test]
async fn move_reorders_and_appends() {
    let f = fx().await;
    let (p, ts) = move_setup(&f, 4).await;
    let d = f
        .mv(&ts[3].task.id, json!({"beforeId": ts[1].task.id}))
        .await;
    assert_eq!(d.task.id, ts[3].task.id);
    assert_eq!(f.order(&p.id).await, ["t1", "t4", "t2", "t3"]);
    assert_eq!(f.positions(&p.id).await, [1, 2, 3, 4]);
    f.mv(&ts[0].task.id, json!({"beforeId": null})).await;
    assert_eq!(f.order(&p.id).await, ["t4", "t2", "t3", "t1"]);
    f.mv(&ts[3].task.id, json!({})).await;
    assert_eq!(f.order(&p.id).await, ["t2", "t3", "t1", "t4"]);
}

// Ported from services.test.ts "normalises duplicate / gapped legacy positions"
#[tokio::test]
async fn move_normalises_legacy_positions() {
    let f = fx().await;
    let (p, ts) = move_setup(&f, 3).await;
    for (t, pos) in ts.iter().zip([5, 5, 9]) {
        f.sql(&format!(
            "UPDATE tasks SET position = {pos} WHERE id = '{}'",
            t.task.id
        ))
        .await;
    }
    f.mv(&ts[2].task.id, json!({"beforeId": ts[1].task.id}))
        .await;
    assert_eq!(f.order(&p.id).await, ["t1", "t3", "t2"]);
    assert_eq!(f.positions(&p.id).await, [1, 2, 3]);
}

// Ported from services.test.ts "a no-op move records no activity, emits no events, keeps updatedAt"
#[tokio::test]
async fn a_no_op_move_writes_nothing() {
    let f = fx().await;
    let (_, ts) = move_setup(&f, 3).await;
    let before = f.get(&ts[1].task.id).await;
    let n = f.acts(&ts[1].task.id).await.len();
    f.clear();
    f.mv(&ts[1].task.id, json!({"beforeId": ts[2].task.id}))
        .await;
    f.mv(&ts[2].task.id, json!({"beforeId": null})).await;
    assert_eq!(f.events(), Vec::<Value>::new());
    assert_eq!(f.acts(&ts[1].task.id).await.len(), n);
    assert_eq!(
        f.get(&ts[1].task.id).await["updatedAt"],
        before["updatedAt"]
    );
}

// Ported from services.test.ts "records task.updated {changed:[position], from, to} and emits task.changed once" and
// "with an actor attributes the activity"
#[tokio::test]
async fn move_records_task_updated_position() {
    let f = fx().await;
    let (p, ts) = move_setup(&f, 3).await;
    f.clear();
    f.mv(&ts[0].task.id, json!({"beforeId": null})).await;
    let first = &f.acts(&ts[0].task.id).await[0];
    assert_eq!(first.0, "task.updated");
    assert_eq!(first.2, Value::Null);
    assert_eq!(
        (&first.1["changed"], &first.1["from"], &first.1["to"]),
        (&json!(["position"]), &json!(1), &json!(3))
    );
    assert_eq!(
        f.of_type("task.changed"),
        [
            json!({"type": "task.changed", "projectId": p.id, "taskId": ts[0].task.id, "status": "todo"})
        ]
    );
    assert_eq!(f.types(&ts[1].task.id).await, ["task.created"]);
    let (agent, project) = f.register("alice", "demo2").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "a"}), &ui())
        .await;
    f.create(json!({"projectId": project.id, "title": "b"}), &ui())
        .await;
    f.try_mv(&a.task.id, json!({}), &ag(&agent.id))
        .await
        .unwrap();
    assert_eq!(f.acts(&a.task.id).await[0].2, json!(agent.id));
}

// Ported from services.test.ts "throws NotFoundError for an unknown task; stale beforeId (unknown, self, other project)
// appends at end"
#[tokio::test]
async fn move_unknown_and_stale_before_ids() {
    let f = fx().await;
    let (p, ts) = move_setup(&f, 3).await;
    let other = f.project(json!({"name": "other"})).await;
    let foreign = f
        .create(json!({"projectId": other.id, "title": "f"}), &ui())
        .await;
    not_found(f.try_mv("nope", json!({}), &ui()).await);
    f.mv(&ts[0].task.id, json!({"beforeId": "missing"})).await;
    assert_eq!(f.order(&p.id).await, ["t2", "t3", "t1"]);
    f.mv(&ts[1].task.id, json!({"beforeId": ts[1].task.id}))
        .await;
    assert_eq!(f.order(&p.id).await, ["t3", "t1", "t2"]);
    f.mv(&ts[2].task.id, json!({"beforeId": foreign.task.id}))
        .await;
    assert_eq!(f.order(&p.id).await, ["t1", "t2", "t3"]);
    assert_eq!(f.order(&other.id).await, ["f"]);
}

// Ported from services.test.ts "does not change status, subtasks or other rows' updatedAt"
#[tokio::test]
async fn move_keeps_status_and_sibling_updated_at() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(
            json!({"projectId": p.id, "title": "a", "subtasks": ["s"]}),
            &ui(),
        )
        .await;
    let b = f
        .create(
            json!({"projectId": p.id, "title": "b", "status": "blocked"}),
            &ui(),
        )
        .await;
    let a_before = f.get(&a.task.id).await;
    let moved = f.mv(&b.task.id, json!({"beforeId": a.task.id})).await;
    assert_eq!(moved.task.status, Status::Blocked);
    let a_after = f.get(&a.task.id).await;
    assert_eq!(
        (
            &a_after["status"],
            &a_after["updatedAt"],
            &a_after["position"]
        ),
        (&json!("todo"), &a_before["updatedAt"], &json!(2))
    );
    assert_eq!(a_after["subtasks"][0]["status"], "todo");
}

// Ported from services.test.ts "status: moves into another status before beforeId and logs one task.status_changed
// with position folded in"
#[tokio::test]
async fn move_into_another_status_before_before_id() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(json!({"projectId": p.id, "title": "a"}), &ui())
        .await;
    f.create(
        json!({"projectId": p.id, "title": "b", "status": "done"}),
        &ui(),
    )
    .await;
    let c = f
        .create(
            json!({"projectId": p.id, "title": "c", "status": "done"}),
            &ui(),
        )
        .await;
    f.clear();
    let d = f
        .mv(&a.task.id, json!({"status": "done", "beforeId": c.task.id}))
        .await;
    assert_eq!(d.task.status, Status::Done);
    assert_eq!(f.order(&p.id).await, ["b", "a", "c"]);
    let rows: Vec<_> = f
        .acts(&a.task.id)
        .await
        .into_iter()
        .filter(|r| r.0 != "task.created")
        .collect();
    assert_eq!(
        rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
        ["task.status_changed"]
    );
    assert_eq!(
        (&rows[0].1["from"], &rows[0].1["to"], &rows[0].1["position"]),
        (&json!("todo"), &json!("done"), &json!({"from": 1, "to": 2}))
    );
    let changed: Vec<Value> = f
        .of_type("task.changed")
        .into_iter()
        .filter(|e| e["taskId"] == a.task.id)
        .collect();
    assert_eq!(changed.len(), 1);
}

// Ported from services.test.ts "status: beforeId in another status, or omitted, appends after the last task of that
// status" and "status equal to the current one reorders within that status"
#[tokio::test]
async fn move_appends_after_the_last_task_of_the_status() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(
            json!({"projectId": p.id, "title": "a", "status": "done"}),
            &ui(),
        )
        .await;
    let b = f
        .create(json!({"projectId": p.id, "title": "b"}), &ui())
        .await;
    let c = f
        .create(
            json!({"projectId": p.id, "title": "c", "status": "done"}),
            &ui(),
        )
        .await;
    let e = f
        .create(json!({"projectId": p.id, "title": "e"}), &ui())
        .await;
    f.mv(&e.task.id, json!({"status": "done", "beforeId": b.task.id}))
        .await;
    assert_eq!(f.order(&p.id).await, ["a", "b", "c", "e"]);
    f.mv(&c.task.id, json!({"status": "blocked"})).await;
    assert_eq!(f.order(&p.id).await, ["a", "b", "e", "c"]);
    f.mv(&a.task.id, json!({"status": "todo"})).await;
    assert_eq!(f.order(&p.id).await, ["b", "a", "e", "c"]);

    let q = f.project(json!({"name": "q"})).await;
    let qa = f
        .create(json!({"projectId": q.id, "title": "a"}), &ui())
        .await;
    f.create(
        json!({"projectId": q.id, "title": "x", "status": "done"}),
        &ui(),
    )
    .await;
    f.create(json!({"projectId": q.id, "title": "b"}), &ui())
        .await;
    f.mv(&qa.task.id, json!({"status": "todo"})).await;
    assert_eq!(f.order(&q.id).await, ["x", "b", "a"]);
    let first = &f.acts(&qa.task.id).await[0];
    assert_eq!(
        (first.0.as_str(), &first.1["changed"]),
        ("task.updated", &json!(["position"]))
    );
}

// Ported from services.test.ts "status: goes through the update rules (DoD snapshot, question cancel, unarchive,
// readiness)"
#[tokio::test]
async fn move_goes_through_the_update_rules() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.update_project(&project.id, json!({"definitionOfDone": ["tests pass"]}))
        .await;
    let t = f
        .create(json!({"projectId": project.id, "title": "t"}), &ui())
        .await;
    let id = t.task.id.as_str();
    let q = f
        .question(&project.id, id, "2026-01-01T00:00:00.000Z")
        .await;
    let done = f.mv(id, json!({"status": "done"})).await;
    assert_eq!(confirmed(&done), [false]);
    assert_eq!(f.question_status(&q).await, "cancelled");
    f.up(id, json!({"archived": true}), &ui()).await;
    let reopened = f.mv(id, json!({"status": "todo"})).await;
    assert_eq!(
        (
            reopened.task.status,
            reopened.task.archived_at,
            reopened.task.dod_check
        ),
        (Status::Todo, None, None)
    );
    assert_eq!(f.acts(id).await[0].1, json!({"reason": "reopened"}));
    let pre = f
        .create(json!({"projectId": project.id, "title": "pre"}), &ui())
        .await;
    let dep = f
        .create(
            json!({"projectId": project.id, "title": "dep", "blockedBy": [pre.task.id]}),
            &ui(),
        )
        .await;
    let before = f.positions(&project.id).await;
    conflict(
        f.try_mv(
            &dep.task.id,
            json!({"status": "in_progress", "beforeId": id}),
            &ag(&agent.id),
        )
        .await,
    );
    assert_eq!(f.get(&dep.task.id).await["status"], "todo");
    assert_eq!(f.positions(&project.id).await, before);
}

// Ported from services.test.ts "archived rows keep their relative slot and are renumbered with the rest"
#[tokio::test]
async fn move_renumbers_archived_rows() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(json!({"projectId": p.id, "title": "a"}), &ui())
        .await;
    let x = f
        .create(
            json!({"projectId": p.id, "title": "x", "status": "done"}),
            &ui(),
        )
        .await;
    f.create(json!({"projectId": p.id, "title": "b"}), &ui())
        .await;
    f.up(&x.task.id, json!({"archived": true}), &ui()).await;
    f.mv(&a.task.id, json!({})).await;
    assert_eq!(f.order(&p.id).await, ["x", "b", "a"]);
    assert_eq!(f.positions(&p.id).await, [1, 2, 3]);
    assert!(f.get(&x.task.id).await["archivedAt"].is_string());
}

// --- note versions

async fn versions(f: &Fx, task_id: &str) -> Vec<(String, Option<String>, String)> {
    awm_db::sqlx::query_as(
        "SELECT body, agent_name, id FROM note_versions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(task_id)
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap()
}

// Ported from services.test.ts "replacing task notes stores previous text and actor", "first write to null/blank notes
// creates no version", "clearing notes with null stores the old text"
#[tokio::test]
async fn replacing_notes_stores_versions() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.up(id, json!({"notes": "   "}), &ui()).await;
    f.up(id, json!({"notes": "first"}), &ui()).await;
    assert!(versions(&f, id).await.is_empty());
    f.up(id, json!({"notes": "second"}), &ag(&agent.id)).await;
    let v = versions(&f, id).await;
    assert_eq!(
        (v.len(), v[0].0.as_str(), v[0].1.as_deref()),
        (1, "first", Some("alice"))
    );
    assert_eq!(f.get(id).await["notes"], "second");
    f.up(id, json!({"notes": "third"}), &ui()).await;
    let bodies: Vec<(String, Option<String>)> = versions(&f, id)
        .await
        .into_iter()
        .map(|v| (v.0, v.1))
        .collect();
    assert_eq!(
        bodies,
        [
            ("second".to_string(), None),
            ("first".to_string(), Some("alice".to_string()))
        ]
    );
    f.up(id, json!({"notes": null}), &ui()).await;
    assert_eq!(f.get(id).await["notes"], Value::Null);
    assert_eq!(versions(&f, id).await[0].0, "third");
}

// Ported from services.test.ts "unchanged notes value is a no-op (no version, no activity)" and "task.updated activity
// never carries notes text (replaced notes are referenced by their version)"
#[tokio::test]
async fn notes_activity_references_the_version() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.up(id, json!({"notes": "secret"}), &ui()).await;
    let n = f.acts(id).await.len();
    f.clear();
    f.up(id, json!({"notes": "secret"}), &ui()).await;
    assert_eq!((f.acts(id).await.len(), f.events().len()), (n, 0));
    f.up(id, json!({"notes": "next"}), &ui()).await;
    let version = versions(&f, id).await.remove(0).2;
    assert_eq!(
        f.payloads(id, "task.updated").await,
        [
            json!({"changed": ["notes"], "notesVersionId": version}),
            json!({"changed": ["notes"], "before": {"notes": null}}),
        ]
    );
    assert!(!f.acts(id).await.iter().any(|a| {
        let s = a.1.to_string();
        s.contains("secret") || s.contains("next")
    }));
}

// --- priority and WIP

// Ported from services.test.ts "create defaults to p2, takes p0; update records task.updated {changed: [priority]};
// equal value is a no-op"
#[tokio::test]
async fn priority_update_and_no_op() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(json!({"projectId": p.id, "title": "A"}), &ui())
        .await;
    assert_eq!(
        j(&f.up(&a.task.id, json!({"priority": "p1"}), &ui()).await)["priority"],
        "p1"
    );
    assert_eq!(
        f.payloads(&a.task.id, "task.updated").await,
        [json!({"changed": ["priority"], "before": {"priority": "p2"}})]
    );
    f.up(&a.task.id, json!({"priority": "p1"}), &ui()).await;
    assert_eq!(f.payloads(&a.task.id, "task.updated").await.len(), 1);
}

// Ported from services.test.ts "wipWarning: off at limit 0, quiet at count == limit, text above it; archived / deleted /
// other agents never count" (claims are creates with the agent as in_progress; delete is raw SQL)
#[tokio::test]
async fn wip_warning() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let (bob, _) = f.register("bob", "demo").await;
    let p = project.id.as_str();
    let long = "Long title ".repeat(10).trim().to_string();
    let mut held = Vec::new();
    for title in ["One", long.as_str()] {
        held.push(
            f.create(json!({"projectId": p, "title": title, "agentId": agent.id, "status": "in_progress"}), &ui())
                .await,
        );
    }
    f.create(
        json!({"projectId": p, "title": "Bob", "agentId": bob.id, "status": "in_progress"}),
        &ui(),
    )
    .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
    f.update_project(p, json!({"wipLimit": 2})).await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
    let t3 = f
        .create(
            json!({"projectId": p, "title": "Three", "agentId": agent.id, "status": "in_progress"}),
            &ui(),
        )
        .await;
    let clipped: String = long.chars().take(59).collect();
    assert_eq!(
        f.svc.wip_warning(&agent.id).await.unwrap().unwrap(),
        format!(
            "WIP limit exceeded: you now have 3 tasks in progress (limit 2): #{} 'One', #{} '{clipped}…', #{} 'Three'. \
             Finish or release_task one before taking more.",
            held[0].task.id, held[1].task.id, t3.task.id
        )
    );
    assert_eq!(f.svc.wip_warning(&bob.id).await.unwrap(), None);
    f.up(&t3.task.id, json!({"status": "done"}), &ui()).await;
    f.up(&t3.task.id, json!({"archived": true}), &ui()).await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
    let t4 = f
        .create(
            json!({"projectId": p, "title": "Four", "agentId": agent.id, "status": "in_progress"}),
            &ui(),
        )
        .await;
    assert!(
        f.svc
            .wip_warning(&agent.id)
            .await
            .unwrap()
            .unwrap()
            .contains("you now have 3 tasks")
    );
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = 'x' WHERE id = '{}'",
        t4.task.id
    ))
    .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
}

// Ported from services.test.ts "wipWarning lists at most 5 tasks, then an ellipsis"
#[tokio::test]
async fn wip_warning_lists_at_most_five() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.update_project(&project.id, json!({"wipLimit": 1})).await;
    for i in 1..=7 {
        f.create(
            json!({"projectId": project.id, "title": format!("T{i}"), "agentId": agent.id, "status": "in_progress"}),
            &ui(),
        )
        .await;
    }
    let w = f.svc.wip_warning(&agent.id).await.unwrap().unwrap();
    assert!(w.starts_with("WIP limit exceeded: you now have 7 tasks in progress (limit 1): "));
    assert_eq!(w.matches(" 'T").count(), 5);
    assert!(w.contains("'T5', …. Finish or release_task one before taking more."));
}

// --- task.changed carries status / from

// Ported from services.test.ts "a status change sends the new status and the old one; other changes send the status
// only" and "a move to another column sends both statuses; the parent gets its own status"
#[tokio::test]
async fn task_changed_carries_status_and_from() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let t = f
        .create(json!({"projectId": p.id, "title": "T"}), &ui())
        .await;
    let id = t.task.id.as_str();
    f.clear();
    f.up(id, json!({"status": "blocked"}), &ui()).await;
    assert_eq!(
        f.of_type("task.changed"),
        [
            json!({"type": "task.changed", "projectId": p.id, "taskId": id, "status": "blocked", "from": "todo"})
        ]
    );
    f.clear();
    f.up(id, json!({"title": "Renamed"}), &ui()).await;
    assert_eq!(
        f.of_type("task.changed"),
        [json!({"type": "task.changed", "projectId": p.id, "taskId": id, "status": "blocked"})]
    );

    let parent = f
        .create(
            json!({"projectId": p.id, "title": "Epic", "status": "in_progress"}),
            &ui(),
        )
        .await;
    let c = f
        .create(
            json!({"projectId": p.id, "title": "C", "parentId": parent.task.id}),
            &ui(),
        )
        .await;
    f.clear();
    f.mv(&c.task.id, json!({"status": "done", "beforeId": null}))
        .await;
    let changed = f.of_type("task.changed");
    assert!(changed.contains(&json!({
        "type": "task.changed", "projectId": p.id, "taskId": c.task.id, "status": "done", "from": "todo"
    })));
    assert!(changed.contains(&json!({
        "type": "task.changed", "projectId": p.id, "taskId": parent.task.id, "status": "in_progress"
    })));
}

// --- review gate (review-gate.test.ts)

struct Gate {
    project: Project,
    agent_id: String,
    agent: Actor,
    task: TaskDetail,
}

/// A project (gate on unless `gate` false) with a DoD, an agent and its in_progress task (claim: update by the UI).
async fn gate_setup(f: &Fx, gate: bool) -> Gate {
    let (agent, project) = f.register("alice", "demo").await;
    let mut project = f
        .update_project(
            &project.id,
            json!({"definitionOfDone": ["Tests pass", "Docs updated"]}),
        )
        .await;
    if gate {
        project = f
            .update_project(&project.id, json!({"reviewRequired": true}))
            .await;
    }
    let task = f
        .create(
            json!({"projectId": project.id, "title": "Fix login", "agentId": agent.id}),
            &ui(),
        )
        .await;
    let task = f
        .up(&task.task.id, json!({"status": "in_progress"}), &ui())
        .await;
    Gate {
        project,
        agent: ag(&agent.id),
        agent_id: agent.id,
        task,
    }
}

// Ported from review-gate.test.ts "rejects in_review everywhere and keeps agent done as before" and "keeps the original
// dodConfirmed message" (the update / move parts)
#[tokio::test]
async fn review_gate_off() {
    let f = fx().await;
    let g = gate_setup(&f, false).await;
    let id = g.task.task.id.as_str();
    assert!(
        conflict(f.try_up(id, json!({"status": "in_review"}), &g.agent).await)
            .contains("no review gate")
    );
    conflict(f.try_up(id, json!({"status": "in_review"}), &ui()).await);
    assert!(
        conflict(f.try_mv(id, json!({"status": "in_review"}), &ui()).await)
            .contains("no review gate")
    );
    let did = &g.project.definition_of_done[0].id;
    assert_eq!(
        conflict(f.try_up(id, json!({"dodConfirmed": [did]}), &g.agent).await),
        "dodConfirmed only applies when the task is or becomes done"
    );
    assert_eq!(
        f.up(id, json!({"status": "done"}), &mcp())
            .await
            .task
            .status,
        Status::Done
    );
}

// Ported from review-gate.test.ts "rejects done from an agent (MCP without agentId too) on update, move and create"
// (update / move)
#[tokio::test]
async fn review_gate_rejects_agent_done() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let id = g.task.task.id.as_str();
    for r in [
        f.try_up(id, json!({"status": "done"}), &g.agent).await,
        f.try_up(id, json!({"status": "done"}), &mcp()).await,
        f.try_mv(id, json!({"status": "done"}), &g.agent).await,
    ] {
        assert!(conflict(r).contains("requires review: finish with status \"in_review\""));
    }
    assert_eq!(f.get(id).await["status"], "in_progress");
}

// Ported from review-gate.test.ts "finishes with in_review + summary + dodConfirmed: snapshot, handoff, still assigned"
#[tokio::test]
async fn review_gate_finish_with_in_review() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let id = g.task.task.id.as_str();
    let dod = &g.project.definition_of_done;
    let r = f
        .up(
            id,
            json!({"status": "in_review", "summary": handoff("Fixed it", &["a.ts"], ""), "dodConfirmed": [dod[0].id]}),
            &g.agent,
        )
        .await;
    assert_eq!(r.task.status, Status::InReview);
    assert_eq!(
        r.task.assigned_agent_id.as_deref(),
        Some(g.agent_id.as_str())
    );
    assert_eq!(r.summary.as_ref().unwrap().changed, "Fixed it");
    assert_eq!(confirmed(&r), [true, false]);
    assert_eq!(
        f.payloads(id, "task.status_changed").await[0],
        json!({"from": "in_progress", "to": "in_review", "dod": {"confirmed": 1, "total": 2}})
    );
    assert_eq!(
        confirmed(
            &f.up(id, json!({"dodConfirmed": [dod[1].id]}), &g.agent)
                .await
        ),
        [false, true]
    );
    let back = f.up(id, json!({"status": "in_progress"}), &g.agent).await;
    assert_eq!(back.task.dod_check, None);
    assert_eq!(
        conflict(
            f.try_up(id, json!({"dodConfirmed": [dod[0].id]}), &g.agent)
                .await
        ),
        "dodConfirmed only applies when the task is or becomes done or in_review"
    );
}

// Ported from review-gate.test.ts "keeps dependents waiting until the task is approved"
#[tokio::test]
async fn review_gate_keeps_dependents_waiting() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let id = g.task.task.id.as_str();
    let next = f
        .create(
            json!({"projectId": g.project.id, "title": "next", "blockedBy": [id]}),
            &ui(),
        )
        .await;
    f.up(id, json!({"status": "in_review"}), &g.agent).await;
    assert_eq!(f.get(&next.task.id).await["isReady"], false);
    f.up(id, json!({"status": "done"}), &ui()).await;
    assert_eq!(f.get(&next.task.id).await["isReady"], true);
}

// Ported from review-gate.test.ts "approves with done: the agent's DoD confirmations carry over unless dodConfirmed is
// given" and "may set done directly and move tasks into in_review"
#[tokio::test]
async fn review_gate_human_approves() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let dod = &g.project.definition_of_done;
    let id = g.task.task.id.as_str();
    f.up(
        id,
        json!({"status": "in_review", "dodConfirmed": [dod[0].id]}),
        &g.agent,
    )
    .await;
    let done = f.up(id, json!({"status": "done"}), &ui()).await;
    assert_eq!(
        (done.task.status, confirmed(&done)),
        (Status::Done, vec![true, false])
    );

    let t2 = f
        .create(json!({"projectId": g.project.id, "title": "two"}), &ui())
        .await;
    f.up(
        &t2.task.id,
        json!({"status": "in_review", "dodConfirmed": [dod[0].id]}),
        &g.agent,
    )
    .await;
    let approved = f
        .up(
            &t2.task.id,
            json!({"status": "done", "dodConfirmed": [dod[0].id, dod[1].id]}),
            &ui(),
        )
        .await;
    assert_eq!(confirmed(&approved), [true, true]);
    assert_eq!(
        f.payloads(&t2.task.id, "task.status_changed").await[0],
        json!({"from": "in_review", "to": "done", "dod": {"confirmed": 2, "total": 2}})
    );

    let t3 = f
        .create(json!({"projectId": g.project.id, "title": "three"}), &ui())
        .await;
    assert_eq!(
        f.mv(&t3.task.id, json!({"status": "in_review"}))
            .await
            .task
            .status,
        Status::InReview
    );
    assert_eq!(
        f.up(&t3.task.id, json!({"status": "done"}), &ui())
            .await
            .task
            .status,
        Status::Done
    );
}

// Ported from review-gate.test.ts "sends a task back: in_progress, note entry, task comment, direct message to the
// assignee, task.returned"
#[tokio::test]
async fn return_from_review_sends_a_task_back() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let id = g.task.task.id.as_str();
    let dod = &g.project.definition_of_done;
    f.up(
        id,
        json!({"status": "in_review", "dodConfirmed": [dod[0].id]}),
        &g.agent,
    )
    .await;
    f.clear();
    let comment = "Tests are missing for the `logout` path.";
    let r = f
        .svc
        .return_from_review(
            id,
            serde_json::from_value(json!({"comment": comment})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(r.task.status, Status::InProgress);
    assert_eq!(
        r.task.assigned_agent_id.as_deref(),
        Some(g.agent_id.as_str())
    );
    assert_eq!(r.task.dod_check, None);
    let body = format!("**Sent back from review:** {comment}");
    let entry: (String, Option<String>) = awm_db::sqlx::query_as(
        "SELECT id, agent_id FROM note_entries WHERE task_id = ? AND body = ?",
    )
    .bind(id)
    .bind(&body)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(entry.1, None);
    let comment_id: String =
        awm_db::sqlx::query_scalar("SELECT id FROM task_comments WHERE task_id = ? AND body = ?")
            .bind(id)
            .bind(&body)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    let msg: (String, Option<String>, Option<String>, String) = awm_db::sqlx::query_as(
        "SELECT id, from_agent_id, to_agent_id, text FROM messages WHERE project_id = ?",
    )
    .bind(&g.project.id)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        (msg.1.as_deref(), msg.2.as_deref()),
        (None, Some(g.agent_id.as_str()))
    );
    assert_eq!(
        msg.3,
        format!("Task #{id} \"Fix login\" was sent back from review: {comment}")
    );
    let mut types = f.types(id).await;
    types.reverse();
    assert_eq!(
        types[types.len() - 4..],
        [
            "task.status_changed",
            "note.added",
            "comment.added",
            "task.returned"
        ]
    );
    let returned = &f.acts(id).await[0];
    assert_eq!(returned.2, Value::Null);
    assert_eq!(
        returned.1,
        json!({"comment": comment, "toAgentId": g.agent_id, "entryId": entry.0, "commentId": comment_id,
               "messageId": msg.0})
    );
    let kinds: Vec<Value> = f.events().into_iter().map(|e| e["type"].clone()).collect();
    for k in [
        "task.changed",
        "comment.changed",
        "message.changed",
        "activity.added",
    ] {
        assert!(kinds.contains(&json!(k)), "{k}");
    }
}

// Ported from review-gate.test.ts "send back: only a human, only a task in review; an unassigned task gets no message"
#[tokio::test]
async fn return_from_review_rules() {
    let f = fx().await;
    let g = gate_setup(&f, true).await;
    let id = g.task.task.id.as_str();
    let ret = |actor: Actor, c: &str| {
        let input = serde_json::from_value(json!({"comment": c})).unwrap();
        let svc = f.svc.clone();
        async move { svc.return_from_review(id, input, &actor).await }
    };
    assert_eq!(
        conflict(ret(ui(), "x").await),
        "Task is not in review (status: in_progress)"
    );
    f.up(id, json!({"status": "in_review"}), &g.agent).await;
    assert_eq!(
        conflict(ret(g.agent.clone(), "x").await),
        "Only a human can send a task back from review"
    );
    f.up(id, json!({"assignedAgentId": null}), &ui()).await;
    assert_eq!(
        ret(ui(), "again").await.unwrap().task.status,
        Status::InProgress
    );
    assert_eq!(f.scalar_i("SELECT COUNT(*) FROM messages").await, 0);
    let p = &f.payloads(id, "task.returned").await[0];
    assert_eq!(
        (&p["toAgentId"], &p["messageId"]),
        (&Value::Null, &Value::Null)
    );
}

// --- bulk (bulk.test.ts)

async fn bulk(f: &Fx, project_id: &str, v: Value) -> Result<Vec<String>, AwmError> {
    f.svc
        .bulk_update(project_id, serde_json::from_value(v).unwrap(), &ui())
        .await
        .map(|r| r.changed)
}

// Ported from bulk.test.ts "applies status, priority, milestone and assignee to every task with per-task activity and
// events" and "leaves out a task the patch does not change" (milestone row by SQL)
#[tokio::test]
async fn bulk_update_applies_the_patch_per_task() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let m = f.milestone(&project.id, "v1").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(
            json!({"projectId": project.id, "title": "B", "priority": "p1"}),
            &ui(),
        )
        .await;
    f.clear();
    let changed = bulk(
        &f,
        &project.id,
        json!({"ids": [a.task.id, b.task.id, a.task.id],
               "patch": {"status": "blocked", "priority": "p1", "milestoneId": m, "assignedAgentId": agent.id}}),
    )
    .await
    .unwrap();
    assert_eq!(changed, ids(&[&a, &b]));
    for id in &changed {
        let t = f.get(id).await;
        assert_eq!(
            (
                &t["status"],
                &t["priority"],
                &t["milestoneId"],
                &t["assignedAgentId"]
            ),
            (&json!("blocked"), &json!("p1"), &json!(m), &json!(agent.id))
        );
        assert!(
            f.types(id)
                .await
                .contains(&"task.status_changed".to_string())
        );
    }
    let changed_ids: Vec<Value> = f
        .of_type("task.changed")
        .into_iter()
        .map(|e| e["taskId"].clone())
        .collect();
    assert!(changed_ids.contains(&json!(a.task.id)) && changed_ids.contains(&json!(b.task.id)));
    let c = f
        .create(
            json!({"projectId": project.id, "title": "C", "priority": "p0"}),
            &ui(),
        )
        .await;
    let d = f
        .create(json!({"projectId": project.id, "title": "D"}), &ui())
        .await;
    assert_eq!(
        bulk(
            &f,
            &project.id,
            json!({"ids": [c.task.id, d.task.id], "patch": {"priority": "p0"}})
        )
        .await
        .unwrap(),
        [d.task.id.as_str()]
    );
}

// Ported from bulk.test.ts "sets and clears dueDate per task with task.updated {changed, before}; a task already on the
// date is a no-op"
#[tokio::test]
async fn bulk_update_due_dates() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .create(
            json!({"projectId": project.id, "title": "A", "dueDate": "2026-10-20"}),
            &ui(),
        )
        .await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await;
    let c = f
        .create(
            json!({"projectId": project.id, "title": "C", "dueDate": "2026-11-01"}),
            &ui(),
        )
        .await;
    let all = json!([a.task.id, b.task.id, c.task.id]);
    let set = bulk(
        &f,
        &project.id,
        json!({"ids": all, "patch": {"dueDate": "2026-11-01"}}),
    )
    .await
    .unwrap();
    assert_eq!(set, ids(&[&a, &b]));
    assert_eq!(
        f.payloads(&a.task.id, "task.updated").await[0],
        json!({"changed": ["dueDate"], "before": {"dueDate": "2026-10-20"}})
    );
    assert_eq!(
        f.payloads(&b.task.id, "task.updated").await[0],
        json!({"changed": ["dueDate"], "before": {"dueDate": null}})
    );
    assert!(f.payloads(&c.task.id, "task.updated").await.is_empty());
    let cleared = bulk(
        &f,
        &project.id,
        json!({"ids": [a.task.id, b.task.id], "patch": {"dueDate": null}}),
    )
    .await
    .unwrap();
    assert_eq!(cleared, ids(&[&a, &b]));
    assert_eq!(f.get(&a.task.id).await["dueDate"], Value::Null);
}

// Ported from bulk.test.ts "adds and removes labels per task, keeping the others" (label rows by SQL)
#[tokio::test]
async fn bulk_update_adds_and_removes_labels() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let bug = f.label(&project.id, "bug").await;
    let ui_l = f.label(&project.id, "ui").await;
    f.label(&project.id, "api").await;
    let a = f
        .create(
            json!({"projectId": project.id, "title": "A", "labels": ["api", "ui"]}),
            &ui(),
        )
        .await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B"}), &ui())
        .await;
    bulk(
        &f,
        &project.id,
        json!({"ids": [a.task.id, b.task.id], "patch": {"addLabelIds": [bug], "removeLabelIds": [ui_l]}}),
    )
    .await
    .unwrap();
    assert_eq!(f.labels_of(&a.task.id).await, ["api", "bug"]);
    assert_eq!(f.labels_of(&b.task.id).await, ["bug"]);
    let p = &f.payloads(&a.task.id, "task.updated").await[0];
    assert_eq!(p["labels"], json!({"added": ["bug"], "removed": ["ui"]}));
    assert_eq!(p["changed"], json!(["labels"]));
}

// Ported from bulk.test.ts "is all or nothing: archiving a task that is not done fails the batch" and "rejects unknown
// ids and tasks of another project, writing nothing"
#[tokio::test]
async fn bulk_update_is_all_or_nothing() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let done = f
        .create(
            json!({"projectId": project.id, "title": "D", "status": "done"}),
            &ui(),
        )
        .await;
    let open = f
        .create(json!({"projectId": project.id, "title": "O"}), &ui())
        .await;
    let both = json!([done.task.id, open.task.id]);
    conflict(
        bulk(
            &f,
            &project.id,
            json!({"ids": both, "patch": {"archived": true}}),
        )
        .await,
    );
    assert_eq!(f.get(&done.task.id).await["archivedAt"], Value::Null);
    bulk(
        &f,
        &project.id,
        json!({"ids": both, "patch": {"status": "done", "archived": true}}),
    )
    .await
    .unwrap();
    assert!(f.get(&open.task.id).await["archivedAt"].is_string());

    let other = f.project(json!({"name": "other"})).await;
    let x = f
        .create(json!({"projectId": other.id, "title": "X"}), &ui())
        .await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    not_found(
        bulk(
            &f,
            &project.id,
            json!({"ids": [a.task.id, "nope"], "patch": {"priority": "p0"}}),
        )
        .await,
    );
    conflict(
        bulk(
            &f,
            &project.id,
            json!({"ids": [a.task.id, x.task.id], "patch": {"priority": "p0"}}),
        )
        .await,
    );
    assert_eq!(f.get(&a.task.id).await["priority"], "p2");
}

// Ported from bulk.test.ts "moves tasks into a sprint and back to the backlog; a completed target writes nothing"
#[tokio::test]
async fn bulk_update_sprints() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let s1 = f.sprint(&project.id, "sp1", "S1", "planned").await;
    let s0 = f.sprint(&project.id, "sp0", "S0", "completed").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(
            json!({"projectId": project.id, "title": "B", "sprintId": s1}),
            &ui(),
        )
        .await;
    let both = json!([a.task.id, b.task.id]);
    assert_eq!(
        bulk(
            &f,
            &project.id,
            json!({"ids": both, "patch": {"sprintId": s1}})
        )
        .await
        .unwrap(),
        [a.task.id.as_str()]
    );
    assert_eq!(
        f.payloads(&a.task.id, "task.updated").await[0],
        json!({"changed": ["sprintId"], "sprintId": {"from": null, "to": s1}, "before": {"sprintId": null}})
    );
    assert_eq!(
        conflict(
            bulk(
                &f,
                &project.id,
                json!({"ids": both, "patch": {"sprintId": s0}})
            )
            .await
        ),
        "Sprint S0 is completed (read-only)"
    );
    assert_eq!(
        bulk(
            &f,
            &project.id,
            json!({"ids": both, "patch": {"sprintId": null}})
        )
        .await
        .unwrap(),
        ids(&[&a, &b])
    );
}

// Ported from bulk.test.ts "moves tasks out of a completed sprint into the target, skipping the ones already there"
#[tokio::test]
async fn move_tasks_skips_the_ones_already_there() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let done = f.sprint(&project.id, "sp0", "S0", "completed").await;
    let next = f.sprint(&project.id, "sp1", "S1", "planned").await;
    let a = f
        .create(json!({"projectId": project.id, "title": "A"}), &ui())
        .await;
    let b = f
        .create(
            json!({"projectId": project.id, "title": "B", "sprintId": next}),
            &ui(),
        )
        .await;
    f.sql(&format!(
        "UPDATE tasks SET sprint_id = '{done}' WHERE id = '{}'",
        a.task.id
    ))
    .await;
    f.clear();
    let moved = f
        .svc
        .move_tasks(
            &[a.task.id.clone(), b.task.id.clone()],
            Some(&next),
            &ag(&agent.id),
        )
        .await
        .unwrap();
    assert_eq!(moved, [a.task.id.as_str()]);
    assert_eq!(f.get(&a.task.id).await["sprintId"], json!(next));
    let row = &f.acts(&a.task.id).await[0];
    assert_eq!(
        (&row.1["sprintId"], &row.2),
        (&json!({"from": done, "to": next}), &json!(agent.id))
    );
}

// --- custom fields (task-fields.test.ts; the fields service is not ported: definitions are rows)

async fn severity_field(f: &Fx, project_id: &str, required: bool) -> String {
    let id = crate::util::new_id();
    f.sql(&format!(
        r#"INSERT INTO custom_fields (id, project_id, name, type, options, required, position, created_at, updated_at)
           VALUES ('{id}', '{project_id}', 'Severity', 'choice',
                   '[{{"id":"o-low","name":"low","color":"gray"}},{{"id":"o-high","name":"high","color":"red"}}]',
                   {}, 1, 't', 't')"#,
        i32::from(required)
    ))
    .await;
    id
}

async fn field_value(f: &Fx, task_id: &str) -> Vec<String> {
    f.strings(&format!(
        "SELECT value_text FROM task_field_values WHERE task_id = '{task_id}'"
    ))
    .await
}

// Ported from task-fields.test.ts "setFieldValue = update with one field by name" and "update MERGES: ..." (diff and
// undo data of one choice field)
#[tokio::test]
async fn set_field_value_sets_and_clears() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = ag(&agent.id);
    let sev = severity_field(&f, &project.id, false).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &actor)
        .await;
    let id = t.task.id.as_str();
    f.svc
        .set_field_value(id, "severity", json!("High"), &actor)
        .await
        .unwrap();
    assert_eq!(field_value(&f, id).await, ["o-high"]);
    let p = &f.payloads(id, "task.updated").await[0];
    assert_eq!(
        (&p["changed"], &p["fields"], &p["before"]),
        (
            &json!(["fields"]),
            &json!({"Severity": {"from": null, "to": "high"}}),
            &json!({"fields": {sev.clone(): null}})
        )
    );
    f.svc
        .set_field_value(id, "Severity", Value::Null, &actor)
        .await
        .unwrap();
    assert!(field_value(&f, id).await.is_empty());
    assert_eq!(
        f.payloads(id, "task.updated").await[0]["before"],
        json!({"fields": {sev: "o-high"}})
    );
    let n = f.acts(id).await.len();
    f.svc
        .set_field_value(id, "Severity", Value::Null, &actor)
        .await
        .unwrap();
    assert_eq!(f.acts(id).await.len(), n);
    assert!(
        not_found(f.svc.set_field_value(id, "Nope", json!(1), &actor).await)
            .starts_with("Field not found: Nope (available: Severity")
    );
}

// Ported from task-fields.test.ts "update / bulk: clearing a set required value is 409; other changes and fields made
// required later are fine"
#[tokio::test]
async fn clearing_a_required_field_conflicts() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = ag(&agent.id);
    let sev = severity_field(&f, &project.id, false).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &actor)
        .await;
    f.svc
        .set_field_value(&t.task.id, "severity", json!("low"), &actor)
        .await
        .unwrap();
    let bare = f
        .create(json!({"projectId": project.id, "title": "Bare"}), &actor)
        .await;
    f.sql(&format!(
        "UPDATE custom_fields SET required = 1 WHERE id = '{sev}'"
    ))
    .await;
    assert_eq!(
        f.up(&bare.task.id, json!({"title": "Bare 2"}), &actor)
            .await
            .task
            .title,
        "Bare 2"
    );
    assert_eq!(
        conflict(
            f.try_up(&t.task.id, json!({"fields": {"severity": null}}), &actor)
                .await
        ),
        "Field Severity is required; it cannot be cleared"
    );
    conflict(
        bulk(
            &f,
            &project.id,
            json!({"ids": [bare.task.id, t.task.id], "patch": {"fieldValues": {sev: null}}}),
        )
        .await,
    );
    assert_eq!(field_value(&f, &t.task.id).await, ["o-low"]);
}

// --- handoff overflow (MCP update_task)

#[tokio::test]
async fn an_over_long_handoff_is_cut_and_attached_as_a_document() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = ag(&agent.id);
    let t = f
        .create(json!({"projectId": project.id, "title": "T"}), &actor)
        .await;
    let id = t.task.id.as_str();
    let long = "word ".repeat(600);
    let (d, overflow) = f
        .svc
        .update_with_handoff_overflow(
            id,
            upd(json!({"summary": {"changed": long, "files": ["a.ts"], "remaining": "small"}})),
            &actor,
        )
        .await
        .unwrap();
    let overflow = overflow.unwrap();
    let name = format!("handoff-{}.md", &now()[..10]);
    assert_eq!(overflow.name, name);
    let s = d.summary.unwrap();
    assert!(
        s.changed
            .ends_with(&format!("(full text in document `{name}`)"))
    );
    assert_eq!(s.remaining, "small");
    let (doc_id, content): (String, String) =
        awm_db::sqlx::query_as("SELECT id, content FROM task_documents WHERE task_id = ?")
            .bind(id)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(doc_id, overflow.document_id);
    assert!(content.contains(long.trim_end()));
    let p = &f.payloads(id, "document.attached").await[0];
    assert_eq!((&p["name"], &p["version"]), (&json!(name), &json!(1)));
    // Within the limit: a plain update, no document.
    let (_, none) = f
        .svc
        .update_with_handoff_overflow(
            id,
            upd(json!({"summary": handoff("short", &[], "")})),
            &actor,
        )
        .await
        .unwrap();
    assert!(none.is_none());
}

// Ported from tasks.ts `updateManyWithHandoffOverflow`: all or nothing, the error names the failing task.
#[tokio::test]
async fn update_many_is_all_or_nothing_and_names_the_task() {
    let f = fx().await;
    let p = f.project(json!({"name": "demo"})).await;
    let a = f
        .create(
            json!({"projectId": p.id, "title": "A", "status": "done"}),
            &ui(),
        )
        .await;
    let b = f
        .create(json!({"projectId": p.id, "title": "B"}), &ui())
        .await;
    let r = f
        .svc
        .update_many_with_handoff_overflow(
            &[a.task.id.clone(), b.task.id.clone()],
            upd(json!({"archived": true})),
            &ui(),
        )
        .await;
    assert_eq!(
        conflict(r),
        format!(
            "{}: Only done tasks can be archived (status: todo)",
            b.task.id
        )
    );
    assert_eq!(f.get(&a.task.id).await["archivedAt"], Value::Null);
    let ok = f
        .svc
        .update_many_with_handoff_overflow(
            &[a.task.id.clone(), a.task.id.clone()],
            upd(json!({"priority": "p0"})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(ok.len(), 1);
}

// --- pure helpers

#[test]
fn tests_green_dod_item_matches_like_the_node_regex() {
    assert!(is_tests_green_item("Typecheck and related tests green"));
    assert!(is_tests_green_item("Tests and TYPECHECK are green"));
    assert!(!is_tests_green_item("Typecheck\nand tests green"));
    assert!(!is_tests_green_item("tests green"));
}

#[test]
fn return_message_text_is_capped() {
    let t = return_message_text("abc", "T", &"x".repeat(5000));
    assert_eq!(t.encode_utf16().count(), MESSAGE_TEXT_MAX);
    assert!(t.ends_with('…'));
}

#[tokio::test]
async fn dod_not_applicable_stores_the_reason_and_is_not_counted() {
    let f = fx().await;
    let p = with_dod(&f, &["Tests pass", "Docs updated"]).await;
    let d = &p.definition_of_done;
    let t = f
        .create(json!({"projectId": p.id, "title": "x"}), &ui())
        .await;
    let id = t.task.id.as_str();
    let done = f
        .up(
            id,
            json!({"status": "done", "dodConfirmed": [d[0].id],
                   "dodNotApplicable": [{"id": d[1].id, "reason": " no docs "}]}),
            &ui(),
        )
        .await;
    let na = |t: &TaskDetail| t.task.dod_check.as_ref().unwrap().items[1].clone();
    assert_eq!(na(&done).not_applicable.as_deref(), Some("no docs"));
    assert_eq!(confirmed(&done), [true, false]);
    assert_eq!(
        dod_activity(&f, id).await[0].1["dod"],
        json!({"confirmed": 1, "total": 1})
    );
    // Replacing the confirmations keeps the n/a mark; ticking the item removes it.
    let kept = f.up(id, json!({"dodConfirmed": []}), &ui()).await;
    assert_eq!(na(&kept).not_applicable.as_deref(), Some("no docs"));
    let ticked = f.up(id, json!({"dodConfirmed": [d[1].id]}), &ui()).await;
    assert_eq!(na(&ticked).not_applicable, None);
    // n/a alone replaces a confirmation.
    let again = f
        .up(
            id,
            json!({"dodNotApplicable": [{"id": d[1].id, "reason": "r"}]}),
            &ui(),
        )
        .await;
    assert_eq!(confirmed(&again), [false, false]);
    for bad in [
        json!({"dodNotApplicable": [{"id": "nope", "reason": "r"}]}),
        json!({"dodConfirmed": [d[0].id], "dodNotApplicable": [{"id": d[0].id, "reason": "r"}]}),
    ] {
        conflict(f.try_up(id, bad, &ui()).await);
    }
    for reason in ["", "  "] {
        let input = upd(json!({"dodNotApplicable": [{"id": d[0].id, "reason": reason}]}));
        assert!(awm_shared::model_c::validate_update_task_input(&input).is_err());
    }
}
