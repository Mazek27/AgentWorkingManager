//! Ported claim / release / WIP / handoff-read cases of `services.test.ts` (`tasks.claim/release`, `stale agents`,
//! `stale threshold config`, `task dependencies`, `handoff summary`, `priority and WIP`), `overlap.test.ts` and
//! `agent-cleanup.test.ts`. Steps that need `tasks.update` / `delete` / `subtasks.update` (not ported in this step)
//! use raw SQL.

use super::*;
use crate::events::EventBus;
use crate::services::activity::ActivityService;
use crate::services::agents::{AgentsConfig, AgentsService, RegisterOptions, RegisterResult};
use crate::services::context::ServiceContext;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::CreateOpts;
use awm_db::Db;
use awm_shared::model_a::{Activity, SubtaskStatus};
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx_with(agents: Option<AgentsConfig>) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let mut services = Services::new(ctx.clone());
    if let Some(c) = agents {
        services = services.with_config(c);
    }
    let services = services.start();
    Fx {
        svc: services.get::<TasksService>(),
        services,
        ctx,
        events,
    }
}

async fn fx() -> Fx {
    fx_with(None).await
}

impl Fx {
    async fn register(&self, name: &str) -> RegisterResult {
        self.register_in(name, "demo").await
    }

    async fn register_in(&self, name: &str, project: &str) -> RegisterResult {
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
        r
    }

    async fn create(&self, v: Value) -> TaskDetail {
        self.svc
            .create(
                serde_json::from_value(v).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn get(&self, id: &str) -> TaskDetail {
        self.svc.must_get(id, Default::default()).await.unwrap()
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn count(&self, q: &str) -> i64 {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(q))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn last_seen(&self, agent_id: &str, minutes_ago: i64) {
        let at = crate::util::iso(chrono::Utc::now() - chrono::Duration::minutes(minutes_ago));
        self.sql(&format!(
            "UPDATE agents SET last_seen_at = '{at}' WHERE id = '{agent_id}'"
        ))
        .await;
    }

    /// A stored handoff (`tasks.update` with `summary` is not ported in this step).
    async fn set_summary(&self, task_id: &str, changed: &str, remaining: &str, at: &str) {
        let s = json!({"changed": changed, "files": [], "remaining": remaining, "agentId": null,
                       "agentName": "alice", "userId": null, "userName": null, "createdAt": at});
        awm_db::query("UPDATE tasks SET summary = ?::jsonb WHERE id = ?")
            .bind(s.to_string())
            .bind(task_id)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn update_project(&self, id: &str, v: Value) {
        self.services
            .get::<ProjectsService>()
            .update(
                id,
                serde_json::from_value(v).unwrap(),
                &Actor::default(),
                UpdateOpts::default(),
            )
            .await
            .unwrap();
    }

    async fn activity(&self, task_id: &str) -> Vec<Activity> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 50, None)
            .await
            .unwrap()
    }

    /// Activity types of the task, newest first.
    async fn types(&self, task_id: &str) -> Vec<String> {
        self.activity(task_id)
            .await
            .into_iter()
            .map(|a| enum_str!(&a.activity_type))
            .collect()
    }

    async fn payload(&self, task_id: &str, kind: &str) -> Value {
        let a = self
            .activity(task_id)
            .await
            .into_iter()
            .find(|a| enum_str!(&a.activity_type) == kind)
            .unwrap();
        serde_json::to_value(a.payload).unwrap()
    }

    async fn warn_notes(&self, task_id: &str) -> Vec<String> {
        awm_db::query_scalar(
            "SELECT body FROM note_entries WHERE task_id = ? AND body LIKE 'warn: %'",
        )
        .bind(task_id)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn write_events(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                matches!(
                    e.r#type,
                    ServerEventType::TaskChanged | ServerEventType::ActivityAdded
                )
            })
            .cloned()
            .collect()
    }

    fn task_changed(&self) -> Vec<ServerEvent> {
        self.write_events()
            .into_iter()
            .filter(|e| e.r#type == ServerEventType::TaskChanged)
            .collect()
    }
}

fn changed(project: &str, task: &str, status: Status, from: Status) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project);
    e.task_id = Some(task.into());
    e.status = Some(status);
    e.from = Some(from);
    e
}

fn msg<T: std::fmt::Debug>(r: Result<T, AwmError>) -> String {
    r.unwrap_err().message().to_string()
}

fn titles(list: &[TaskWithCounts]) -> Vec<&str> {
    list.iter().map(|t| t.title.as_str()).collect()
}

/// alice + bob in `demo` and an unassigned todo task `T`.
async fn setup(f: &Fx) -> (Agent, Agent, Project, TaskDetail) {
    let a = f.register("alice").await;
    let b = f.register("bob").await;
    let task = f
        .create(json!({"projectId": a.project.id, "title": "T"}))
        .await;
    f.clear();
    (a.agent, b.agent, a.project, task)
}

// --- services.test.ts "tasks.claim/release"

// Ported from services.test.ts "claim assigns an unassigned todo task, sets in_progress, records task.claimed + task.status_changed, emits task.changed"
#[tokio::test]
async fn claim_assigns_unassigned_todo() {
    let f = fx().await;
    let (a, _, project, task) = setup(&f).await;
    let d = f.svc.claim(&task.task.id, &a.id).await.unwrap();
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(d.task.status, Status::InProgress);
    assert_eq!(d.task.assigned_agent.as_ref().unwrap().name, "alice");
    let claimed = f
        .activity(&task.task.id)
        .await
        .into_iter()
        .find(|x| enum_str!(&x.activity_type) == "task.claimed")
        .unwrap();
    assert_eq!(claimed.agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(
        serde_json::to_value(claimed.payload).unwrap(),
        json!({"previousAgentId": null, "stale": false})
    );
    assert_eq!(
        f.payload(&task.task.id, "task.status_changed").await,
        json!({"from": "todo", "to": "in_progress"})
    );
    assert_eq!(
        f.task_changed(),
        [changed(
            &project.id,
            &task.task.id,
            Status::InProgress,
            Status::Todo
        )]
    );
    // stored payload key order is Node's
    let text: String = awm_db::query_scalar(
        "SELECT payload::text FROM activity WHERE task_id = ? AND type = 'task.claimed'",
    )
    .bind(&task.task.id)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    crate::assert_stored_eq!(text, r#"{"previousAgentId":null,"stale":false}"#);
}

// Ported from services.test.ts "claim of an unassigned in_progress task keeps the status and records only task.claimed"
#[tokio::test]
async fn claim_unassigned_in_progress_records_only_claimed() {
    let f = fx().await;
    let (a, _, project, _) = setup(&f).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "W", "status": "in_progress"}))
        .await;
    let before = f.types(&t.task.id).await.len();
    f.svc.claim(&t.task.id, &a.id).await.unwrap();
    let after = f.types(&t.task.id).await;
    assert_eq!(after[..after.len() - before], ["task.claimed"]);
}

// Ported from services.test.ts "claim is idempotent for the current holder (no activity, no events on repeat)"
#[tokio::test]
async fn claim_is_idempotent_for_holder() {
    let f = fx().await;
    let (a, _, _, task) = setup(&f).await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    let before = f.types(&task.task.id).await;
    f.clear();
    let again = f.svc.claim(&task.task.id, &a.id).await.unwrap();
    assert_eq!(again.task.status, Status::InProgress);
    assert_eq!(f.types(&task.task.id).await, before);
    assert_eq!(f.write_events(), []);
}

// Ported from services.test.ts "claim by the holder of an assigned todo task moves it to in_progress without task.claimed"
#[tokio::test]
async fn claim_by_holder_of_assigned_todo() {
    let f = fx().await;
    let (a, _, project, _) = setup(&f).await;
    let own = f
        .create(json!({"projectId": project.id, "title": "mine", "agentId": a.id}))
        .await;
    f.svc.claim(&own.task.id, &a.id).await.unwrap();
    let types = f.types(&own.task.id).await;
    assert!(!types.contains(&"task.claimed".to_string()));
    assert_eq!(types[0], "task.status_changed");
}

// Ported from services.test.ts "claim of a task held by a live agent throws ConflictError and writes nothing"
#[tokio::test]
async fn claim_held_by_live_agent_conflicts() {
    let f = fx().await;
    let (a, b, _, task) = setup(&f).await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    let before = f.types(&task.task.id).await;
    f.clear();
    let err = f.svc.claim(&task.task.id, &b.id).await.unwrap_err();
    assert!(matches!(err, AwmError::Conflict(_)));
    assert!(
        err.message()
            .starts_with("Task is held by alice (last seen "),
        "{}",
        err.message()
    );
    assert_eq!(
        f.get(&task.task.id).await.task.assigned_agent_id.as_deref(),
        Some(a.id.as_str())
    );
    assert_eq!(f.types(&task.task.id).await, before);
    assert_eq!(f.write_events(), []);
}

// Ported from services.test.ts "claim takes over a task held by a stale agent (payload previousAgentId, stale: true)"
#[tokio::test]
async fn claim_takes_over_from_stale_agent() {
    let f = fx().await;
    let (a, b, _, task) = setup(&f).await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    f.last_seen(&a.id, 16).await;
    let d = f.svc.claim(&task.task.id, &b.id).await.unwrap();
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(b.id.as_str()));
    let last = f.activity(&task.task.id).await.remove(0);
    assert_eq!(enum_str!(&last.activity_type), "task.claimed");
    assert_eq!(last.agent_id.as_deref(), Some(b.id.as_str()));
    assert_eq!(
        serde_json::to_value(last.payload).unwrap(),
        json!({"previousAgentId": a.id, "stale": true})
    );
    // the claim refreshed bob, so alice cannot take it back while bob is live
    assert!(msg(f.svc.claim(&task.task.id, &a.id).await).contains("held by bob"));
}

// Ported from services.test.ts "claim rejects done and blocked tasks, and agents from another project"
#[tokio::test]
async fn claim_rejects_done_blocked_and_foreign_agents() {
    let f = fx().await;
    let (a, _, project, _) = setup(&f).await;
    let done = f
        .create(json!({"projectId": project.id, "title": "d", "status": "done"}))
        .await;
    let blocked = f
        .create(json!({"projectId": project.id, "title": "b", "status": "blocked"}))
        .await;
    assert_eq!(msg(f.svc.claim(&done.task.id, &a.id).await), "Task is done");
    assert_eq!(
        msg(f.svc.claim(&blocked.task.id, &a.id).await),
        "Task is blocked; set it to todo or in_progress first"
    );
    let stranger = f.register_in("carol", "other").await.agent;
    assert!(
        msg(f.svc.claim(&blocked.task.id, &stranger.id).await)
            .starts_with("Agent belongs to another project")
    );
}

// Ported from services.test.ts "claim throws NotFoundError for unknown task or agent"
#[tokio::test]
async fn claim_not_found() {
    let f = fx().await;
    let (a, _, _, task) = setup(&f).await;
    assert!(matches!(
        f.svc.claim("nope", &a.id).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.claim(&task.task.id, "ghost").await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "release unassigns, moves in_progress to todo, keeps blocked, appends the note"
#[tokio::test]
async fn release_unassigns_and_appends_note() {
    let f = fx().await;
    let (a, _, project, task) = setup(&f).await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    f.clear();
    let r = f
        .svc
        .release(&task.task.id, &a.id, Some("Stopped after step 2."))
        .await
        .unwrap();
    assert_eq!(
        r,
        ReleaseOutcome {
            task_id: task.task.id.clone(),
            status: Status::Todo
        }
    );
    let d = f.get(&task.task.id).await;
    assert_eq!(d.task.assigned_agent_id, None);
    assert_eq!(d.task.status, Status::Todo);
    assert_eq!(d.notes, None);
    let notes: Vec<(String, Option<String>)> =
        awm_db::query_as("SELECT body, agent_id FROM note_entries WHERE task_id = ?")
            .bind(&task.task.id)
            .fetch_all(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(
        notes,
        [("Stopped after step 2.".to_string(), Some(a.id.clone()))]
    );
    let mut last3: Vec<String> = f.types(&task.task.id).await.into_iter().take(3).collect();
    last3.sort();
    assert_eq!(
        last3,
        ["note.added", "task.released", "task.status_changed"]
    );
    assert_eq!(
        f.payload(&task.task.id, "task.released").await,
        json!({"statusFrom": "in_progress", "statusTo": "todo"})
    );
    assert_eq!(
        f.task_changed(),
        [changed(
            &project.id,
            &task.task.id,
            Status::Todo,
            Status::InProgress
        )]
    );

    let blocked = f
        .create(
            json!({"projectId": project.id, "title": "b", "agentId": a.id, "status": "blocked"}),
        )
        .await;
    let r = f.svc.release(&blocked.task.id, &a.id, None).await.unwrap();
    assert_eq!(r.status, Status::Blocked);
    let d = f.get(&blocked.task.id).await;
    assert_eq!(
        (d.task.assigned_agent_id, d.task.status, d.notes),
        (None, Status::Blocked, None)
    );
    assert!(
        !f.types(&blocked.task.id)
            .await
            .contains(&"task.status_changed".to_string())
    );
}

// Ported from services.test.ts "release leaves subtasks untouched"
#[tokio::test]
async fn release_leaves_subtasks_untouched() {
    let f = fx().await;
    let (a, _, project, _) = setup(&f).await;
    let t = f
        .create(json!({"projectId": project.id, "title": "with subs", "subtasks": ["one"], "agentId": a.id}))
        .await;
    f.sql(&format!(
        "UPDATE subtasks SET status = 'in_progress' WHERE id = '{}'",
        t.subtasks[0].id
    ))
    .await;
    f.svc.release(&t.task.id, &a.id, None).await.unwrap();
    assert_eq!(
        f.get(&t.task.id).await.subtasks[0].status,
        SubtaskStatus::InProgress
    );
}

// Ported from services.test.ts "release by a non-holder or of a done task throws ConflictError"
#[tokio::test]
async fn release_by_non_holder_or_done() {
    let f = fx().await;
    let (a, b, project, task) = setup(&f).await;
    assert_eq!(
        msg(f.svc.release(&task.task.id, &a.id, None).await),
        "Task is not assigned to you"
    );
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    assert_eq!(
        msg(f.svc.release(&task.task.id, &b.id, None).await),
        "Task is not assigned to you"
    );
    let done = f
        .create(json!({"projectId": project.id, "title": "d", "agentId": a.id, "status": "done"}))
        .await;
    assert_eq!(
        msg(f.svc.release(&done.task.id, &a.id, None).await),
        "Task is done"
    );
    assert!(matches!(
        f.svc.release("nope", &a.id, None).await,
        Err(AwmError::NotFound(_))
    ));
}

// Not in Node's service tests: release_many is all or nothing and names the failing task; duplicates are dropped;
// release clears the task's path reservations (`task.paths_released`).
#[tokio::test]
async fn release_many_is_atomic_and_clears_reservations() {
    let f = fx().await;
    let (a, _, project, task) = setup(&f).await;
    let t2 = f
        .create(json!({"projectId": project.id, "title": "T2"}))
        .await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    let err = f
        .svc
        .release_many(&[task.task.id.clone(), t2.task.id.clone()], &a.id, None)
        .await
        .unwrap_err();
    assert_eq!(
        err.message(),
        format!("{}: Task is not assigned to you", t2.task.id)
    );
    assert_eq!(f.get(&task.task.id).await.task.status, Status::InProgress);

    f.sql(&format!(
        "INSERT INTO task_path_reservations (id, task_id, project_id, agent_id, pattern, created_at) \
         VALUES ('r1', '{}', '{}', '{}', 'src/**', 't')",
        task.task.id, project.id, a.id
    ))
    .await;
    let out = f
        .svc
        .release_many(&[task.task.id.clone(), task.task.id.clone()], &a.id, None)
        .await
        .unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(
        f.payload(&task.task.id, "task.paths_released").await,
        json!({"patterns": ["src/**"], "reason": "task_released"})
    );
}

// Ported from services.test.ts "register returns claimableTasks (unassigned, own, stale-held; no blocked/done/live-held) and otherOpenCount"
#[tokio::test]
async fn register_returns_claimable_tasks() {
    let f = fx().await;
    let (a, b, project, _) = setup(&f).await;
    let p = project.id.as_str();
    f.create(json!({"projectId": p, "title": "unassigned"}))
        .await;
    f.create(
        json!({"projectId": p, "title": "live-held", "agentId": b.id, "status": "in_progress"}),
    )
    .await;
    let stale_held = f
        .create(json!({"projectId": p, "title": "stale-held"}))
        .await;
    f.create(json!({"projectId": p, "title": "blocked", "status": "blocked"}))
        .await;
    f.create(json!({"projectId": p, "title": "done", "status": "done"}))
        .await;
    let carol = f.register("carol").await.agent;
    f.svc.claim(&stale_held.task.id, &carol.id).await.unwrap();
    f.create(json!({"projectId": p, "title": "own", "agentId": a.id}))
        .await;
    f.last_seen(&carol.id, 30).await;

    let r = f.register("alice").await;
    assert_eq!(
        titles(&r.tail.claimable_tasks),
        ["own", "T", "unassigned", "stale-held"]
    );
    assert_eq!(r.tail.other_open_count, 2); // blocked + live-held
}

// --- services.test.ts "task dependencies"

// Ported from services.test.ts "agent cannot move a not-ready task to in_progress (update, create with status, claim); UI actor can" (claim part)
#[tokio::test]
async fn claim_of_not_ready_task_conflicts() {
    let f = fx().await;
    let (a, _, project, task) = setup(&f).await;
    let b = f
        .create(json!({"projectId": project.id, "title": "B", "blockedBy": [task.task.id]}))
        .await;
    assert_eq!(
        msg(f.svc.claim(&b.task.id, &a.id).await),
        format!(
            "Task #{} is waiting on: #{} 'T' (todo); finish those first or pick a task with isReady: true",
            b.task.id, task.task.id
        )
    );
}

// Ported from services.test.ts "register lists only ready tasks in claimableTasks and counts the rest in otherOpenCount"
#[tokio::test]
async fn register_lists_only_ready_tasks() {
    let f = fx().await;
    let a = f.register("alice").await;
    let p = a.project.id.as_str();
    let ta = f.create(json!({"projectId": p, "title": "A"})).await;
    f.create(json!({"projectId": p, "title": "B"})).await;
    f.create(json!({"projectId": p, "title": "C", "blockedBy": [ta.task.id]}))
        .await;
    let r = f.register("alice").await;
    let got: Vec<(&str, bool, usize)> = r
        .tail
        .claimable_tasks
        .iter()
        .map(|t| (t.title.as_str(), t.is_ready, t.blocked_by.len()))
        .collect();
    assert_eq!(got, [("A", true, 0), ("B", true, 0)]);
    assert_eq!(r.tail.other_open_count, 1);
}

// --- services.test.ts "stale agents" / "stale threshold config"

// Ported from services.test.ts "a stale holder makes its task claimable; claiming or unassigning clears orphaned" (claim part)
#[tokio::test]
async fn stale_holder_task_is_claimable_and_claim_clears_orphaned() {
    let f = fx().await;
    let (a, b, project, _) = setup(&f).await;
    let t1 = f
        .create(json!({"projectId": project.id, "title": "t1", "agentId": a.id, "status": "in_progress"}))
        .await;
    f.last_seen(&a.id, 16).await;
    f.services
        .get::<AgentsService>()
        .sweep_stale(Some(15 * 60_000), None)
        .await
        .unwrap();
    let r = f.register("bob").await;
    let listed = r
        .tail
        .claimable_tasks
        .iter()
        .find(|t| t.id == t1.task.id)
        .unwrap();
    assert!(listed.orphaned);
    let d = f.svc.claim(&t1.task.id, &b.id).await.unwrap();
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(b.id.as_str()));
    assert!(!d.task.orphaned);
}

// Ported from services.test.ts "a staleAt mark counts as stale for claiming even when lastSeenAt is recent"
#[tokio::test]
async fn stale_at_mark_counts_for_claiming() {
    let f = fx().await;
    let (a, b, project, _) = setup(&f).await;
    let t1 = f
        .create(json!({"projectId": project.id, "title": "t1", "agentId": a.id, "status": "in_progress"}))
        .await;
    f.sql(&format!(
        "UPDATE agents SET stale_at = '{}' WHERE id = '{}'",
        now(),
        a.id
    ))
    .await;
    let d = f.svc.claim(&t1.task.id, &b.id).await.unwrap();
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(b.id.as_str()));
}

// Ported from services.test.ts "staleAfterMs drives the default sweep and the claim rule consistently" (claim part)
#[tokio::test]
async fn stale_after_ms_drives_claim_rule() {
    let f = fx_with(Some(AgentsConfig::with_stale_after_ms(5 * 60_000))).await;
    let a = f.register("alice").await.agent;
    let b = f.register("bob").await.agent;
    let t = f
        .create(json!({"projectId": a.project_id, "title": "T", "agentId": a.id, "status": "in_progress"}))
        .await;
    f.last_seen(&a.id, 6).await;
    let r = f.register("bob").await;
    assert!(r.tail.claimable_tasks.iter().any(|x| x.id == t.task.id));
    let d = f.svc.claim(&t.task.id, &b.id).await.unwrap();
    assert_eq!(d.task.assigned_agent_id.as_deref(), Some(b.id.as_str()));
}

// Ported from services.test.ts "staleAfterMs 0 turns time-based staleness off" (claim part)
#[tokio::test]
async fn stale_after_ms_zero_keeps_holder() {
    let f = fx_with(Some(AgentsConfig::with_stale_after_ms(0))).await;
    let a = f.register("alice").await.agent;
    let b = f.register("bob").await.agent;
    let t = f
        .create(json!({"projectId": a.project_id, "title": "T", "agentId": a.id, "status": "in_progress"}))
        .await;
    f.last_seen(&a.id, 600).await;
    assert!(msg(f.svc.claim(&t.task.id, &b.id).await).contains("held by alice"));
}

// --- services.test.ts "handoff summary"

// Ported from services.test.ts "corrupt stored JSON reads as null and is skipped by recentHandoffs"
#[tokio::test]
async fn corrupt_summary_is_skipped() {
    if crate::on_pg() {
        return; // SQLite-only: stores invalid JSON, which jsonb refuses.
    }
    let f = fx().await;
    let (_, _, project, task) = setup(&f).await;
    f.sql(&format!(
        "UPDATE tasks SET summary = '{{not json' WHERE id = '{}'",
        task.task.id
    ))
    .await;
    assert_eq!(f.get(&task.task.id).await.summary, None);
    assert_eq!(f.svc.recent_handoffs(&project.id, 5).await.unwrap(), []);
}

// Ported from services.test.ts "recentHandoffs: newest first, limit, truncation to 300, skips deleted tasks"
#[tokio::test]
async fn recent_handoffs_order_limit_truncation() {
    let f = fx().await;
    let (_, _, project, task) = setup(&f).await;
    let p = project.id.as_str();
    let t2 = f.create(json!({"projectId": p, "title": "T2"})).await;
    let t3 = f.create(json!({"projectId": p, "title": "T3"})).await;
    f.set_summary(&t3.task.id, "third first", "", "2026-01-01T00:00:00.000Z")
        .await;
    f.set_summary(
        &task.task.id,
        &"c".repeat(400),
        &"r".repeat(400),
        "2026-01-01T00:01:00.000Z",
    )
    .await;
    f.set_summary(&t2.task.id, "newest", "", "2026-01-01T00:02:00.000Z")
        .await;
    let all = f.svc.recent_handoffs(p, 5).await.unwrap();
    let ids: Vec<&str> = all.iter().map(|h| h.task_id.as_str()).collect();
    assert_eq!(
        ids,
        [
            t2.task.id.as_str(),
            task.task.id.as_str(),
            t3.task.id.as_str()
        ]
    );
    assert_eq!(
        serde_json::to_value(&all[0]).unwrap(),
        json!({"taskId": t2.task.id, "title": "T2", "status": "todo", "agentName": "alice", "userName": null,
               "createdAt": "2026-01-01T00:02:00.000Z", "changed": "newest", "remaining": ""})
    );
    assert_eq!(all[1].changed.chars().count(), 300);
    assert!(all[1].changed.ends_with('…'));
    assert_eq!(all[1].remaining.chars().count(), 300);
    let one = f.svc.recent_handoffs(p, 1).await.unwrap();
    assert_eq!(one[0].task_id, t2.task.id);
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = 't' WHERE id = '{}'",
        t2.task.id
    ))
    .await;
    let ids: Vec<String> = f
        .svc
        .recent_handoffs(p, 5)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.task_id)
        .collect();
    assert_eq!(ids, [task.task.id.clone(), t3.task.id.clone()]);
    assert!(matches!(
        f.svc.recent_handoffs("nope", 5).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "register returns recentHandoffs (max 3)"
#[tokio::test]
async fn register_returns_recent_handoffs() {
    let f = fx().await;
    let (_, _, project, _) = setup(&f).await;
    assert_eq!(f.register("bob").await.tail.recent_handoffs, []);
    for (i, title) in ["a", "b", "c", "d"].iter().enumerate() {
        let t = f
            .create(json!({"projectId": project.id, "title": title, "status": "done"}))
            .await;
        f.set_summary(
            &t.task.id,
            &format!("did {title}"),
            "",
            &format!("2026-01-01T00:0{i}:00.000Z"),
        )
        .await;
    }
    let changed: Vec<String> = f
        .register("bob")
        .await
        .tail
        .recent_handoffs
        .into_iter()
        .map(|h| h.changed)
        .collect();
    assert_eq!(changed, ["did d", "did c", "did b"]);
}

// Ported from services.test.ts "dependencyHandoffs returns the handoffs of blockedBy tasks that have one, in blockedBy order"
#[tokio::test]
async fn dependency_handoffs_in_blocked_by_order() {
    let f = fx().await;
    let (_, _, project, task) = setup(&f).await;
    let p = project.id.as_str();
    let other = f.create(json!({"projectId": p, "title": "other"})).await;
    let plain = f.create(json!({"projectId": p, "title": "plain"})).await;
    f.set_summary(
        &task.task.id,
        "dep A",
        "check X",
        "2026-01-01T00:00:00.000Z",
    )
    .await;
    f.set_summary(&other.task.id, "dep B", "", "2026-01-01T00:01:00.000Z")
        .await;
    let next = f
        .create(json!({"projectId": p, "title": "next", "blockedBy": [other.task.id, plain.task.id, task.task.id]}))
        .await;
    let got: Vec<(String, String, String)> = f
        .svc
        .dependency_handoffs(&next.task.id, None)
        .await
        .unwrap()
        .into_iter()
        .map(|h| (h.task_id, h.changed, h.remaining))
        .collect();
    assert_eq!(
        got,
        [
            (other.task.id.clone(), "dep B".into(), String::new()),
            (task.task.id.clone(), "dep A".into(), "check X".into()),
        ]
    );
    let one = f
        .svc
        .dependency_handoffs(&next.task.id, Some(1))
        .await
        .unwrap();
    assert_eq!(one.len(), 1);
}

// Not in Node's service tests (CONTRACT "Handoff summary", History): handoffs and claim / release events, oldest
// first; a non-string file is dropped; 404 for an unknown task.
#[tokio::test]
async fn handoff_history_lists_handoffs_and_events() {
    let f = fx().await;
    let (a, _, project, task) = setup(&f).await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    let mut input = RecordActivityInput::new(
        project.id.clone(),
        ActivityType::TaskHandoff,
        obj(
            json!({"changed": "did it", "files": ["a.ts", 3], "remaining": "",
                   "retro": {"friction": ["slow"]}}),
        ),
    );
    input.task_id = Some(task.task.id.clone());
    input.agent_id = Some(a.id.clone());
    let act = f.services.get::<ActivityService>();
    f.ctx
        .mutate(|tx| {
            Box::pin(async move {
                act.record(tx, input, RecordActivityOptions::default())
                    .await
            })
        })
        .await
        .unwrap();
    f.svc.release(&task.task.id, &a.id, None).await.unwrap();
    let h = f.svc.handoff_history(&task.task.id).await.unwrap();
    let kinds: Vec<HandoffEventType> = h.events.iter().map(|e| e.event_type).collect();
    assert_eq!(
        kinds,
        [HandoffEventType::Claimed, HandoffEventType::Released]
    );
    assert_eq!(h.handoffs.len(), 1);
    assert_eq!(h.handoffs[0].changed, "did it");
    assert_eq!(h.handoffs[0].files, ["a.ts"]);
    assert_eq!(h.handoffs[0].agent_name.as_deref(), Some("alice"));
    assert_eq!(h.handoffs[0].retro.as_ref().unwrap().friction, ["slow"]);
    assert!(matches!(
        f.svc.handoff_history("nope").await,
        Err(AwmError::NotFound(_))
    ));
}

// --- services.test.ts "priority and WIP"

// Ported from services.test.ts "register lists claimable tasks: own first, then p0..p3, then position"
#[tokio::test]
async fn register_orders_claimable_by_own_then_priority() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, p) = (r.agent, r.project.id);
    f.create(json!({"projectId": p, "title": "low", "priority": "p3"}))
        .await;
    f.create(json!({"projectId": p, "title": "normal"})).await;
    f.create(json!({"projectId": p, "title": "urgent", "priority": "p0"}))
        .await;
    f.create(json!({"projectId": p, "title": "own-normal", "agentId": agent.id}))
        .await;
    f.create(json!({"projectId": p, "title": "urgent-2", "priority": "p0"}))
        .await;
    f.create(json!({"projectId": p, "title": "own-high", "agentId": agent.id, "priority": "p1"}))
        .await;
    let r = f.register("alice").await;
    assert_eq!(
        titles(&r.tail.claimable_tasks),
        [
            "own-high",
            "own-normal",
            "urgent",
            "urgent-2",
            "normal",
            "low"
        ]
    );
    // next_ready (agents.nextReady): same order, minus the excluded task, at most `limit`
    let next = f
        .svc
        .next_ready(&agent.id, &r.tail.claimable_tasks[0].id, 3)
        .await
        .unwrap();
    let got: Vec<&str> = next.iter().map(|t| t.title.as_str()).collect();
    assert_eq!(got, ["own-normal", "urgent", "urgent-2"]);
}

// Ported from services.test.ts "wipWarning: off at limit 0, quiet at count == limit, text above it; archived / deleted / other agents never count"
#[tokio::test]
async fn wip_warning_thresholds() {
    let f = fx().await;
    let r = f.register("alice").await;
    let bob = f.register("bob").await.agent;
    let (agent, p) = (r.agent, r.project.id);
    let long = "Long title ".repeat(10).trim().to_string();
    let t1 = f.create(json!({"projectId": p, "title": "One"})).await;
    let t2 = f.create(json!({"projectId": p, "title": long})).await;
    let t3 = f.create(json!({"projectId": p, "title": "Three"})).await;
    f.svc.claim(&t1.task.id, &agent.id).await.unwrap();
    f.svc.claim(&t2.task.id, &agent.id).await.unwrap();
    f.create(json!({"projectId": p, "title": "Bob", "agentId": bob.id, "status": "in_progress"}))
        .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None); // limit 0 = off

    f.update_project(&p, json!({"wipLimit": 2})).await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None); // 2 == limit
    f.svc.claim(&t3.task.id, &agent.id).await.unwrap();
    let count = f.count("SELECT COUNT(*) FROM activity").await;
    assert_eq!(
        f.svc.wip_warning(&agent.id).await.unwrap().unwrap(),
        format!(
            "WIP limit exceeded: you now have 3 tasks in progress (limit 2): #{} 'One', #{} '{}…', #{} 'Three'. \
             Finish or release_task one before taking more.",
            t1.task.id,
            t2.task.id,
            &long[..59],
            t3.task.id
        )
    );
    assert_eq!(f.count("SELECT COUNT(*) FROM activity").await, count); // read-only
    assert_eq!(f.svc.wip_warning(&bob.id).await.unwrap(), None);

    // done (archived) and deleted tasks never count; update / delete are not ported: raw SQL
    f.sql(&format!(
        "UPDATE tasks SET status = 'done', archived_at = 't' WHERE id = '{}'",
        t3.task.id
    ))
    .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
    let t4 = f
        .create(
            json!({"projectId": p, "title": "Four", "agentId": agent.id, "status": "in_progress"}),
        )
        .await;
    let w = f.svc.wip_warning(&agent.id).await.unwrap().unwrap();
    assert!(w.contains("you now have 3 tasks"));
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = 't' WHERE id = '{}'",
        t4.task.id
    ))
    .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
}

// Ported from services.test.ts "wipWarning lists at most 5 tasks, then an ellipsis"
#[tokio::test]
async fn wip_warning_lists_five() {
    let f = fx().await;
    let r = f.register("alice").await;
    f.update_project(&r.project.id, json!({"wipLimit": 1}))
        .await;
    for i in 1..=7 {
        f.create(
            json!({"projectId": r.project.id, "title": format!("T{i}"), "agentId": r.agent.id,
                        "status": "in_progress"}),
        )
        .await;
    }
    let w = f.svc.wip_warning(&r.agent.id).await.unwrap().unwrap();
    assert!(w.starts_with("WIP limit exceeded: you now have 7 tasks in progress (limit 1): "));
    assert_eq!(w.matches(" 'T").count(), 5);
    assert!(w.contains("'T5', …. Finish or release_task one before taking more."));
}

// Ported from services.test.ts "review gate: in_review tasks are not WIP, not claimable, ..." (WIP + claimable part)
#[tokio::test]
async fn in_review_is_not_wip_nor_claimable() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, p) = (r.agent, r.project.id);
    f.update_project(&p, json!({"reviewRequired": true, "wipLimit": 1}))
        .await;
    for (title, prio) in [("review-low", "p3"), ("review-urgent", "p0")] {
        let t = f
            .create(
                json!({"projectId": p, "title": title, "priority": prio, "agentId": agent.id,
                           "status": "in_progress"}),
            )
            .await;
        f.sql(&format!(
            "UPDATE tasks SET status = 'in_review' WHERE id = '{}'",
            t.task.id
        ))
        .await;
    }
    f.create(json!({"projectId": p, "title": "todo-high", "priority": "p1"}))
        .await;
    f.create(
        json!({"projectId": p, "title": "working", "agentId": agent.id, "status": "in_progress"}),
    )
    .await;
    assert_eq!(f.svc.wip_warning(&agent.id).await.unwrap(), None);
    let r = f.register("alice").await;
    assert_eq!(titles(&r.tail.claimable_tasks), ["working", "todo-high"]);
}

// --- overlap.test.ts

// Ported from overlap.test.ts "claim warns about all the task files once; a repeat claim only returns the warnings"
#[tokio::test]
async fn claim_warns_about_file_overlaps_once() {
    let f = fx().await;
    let r = f.register("bob").await;
    let (agent, p) = (r.agent, r.project.id);
    let other = f
        .create(json!({"projectId": p, "title": "other", "status": "in_progress"}))
        .await;
    f.sql(&format!(
        "UPDATE tasks SET assigned_agent_id = '{}' WHERE id = '{}'",
        agent.id, other.task.id
    ))
    .await;
    let me = f.create(json!({"projectId": p, "title": "me"})).await;
    for (id, files) in [
        (&other.task.id, r#"["a.ts","b.ts"]"#),
        (&me.task.id, r#"["b.ts","c.ts"]"#),
    ] {
        f.sql(&format!(
            "UPDATE tasks SET files = '{files}' WHERE id = '{id}'"
        ))
        .await;
    }
    let other_key = f.get(&other.task.id).await.task.key.unwrap();
    let out = f
        .svc
        .claim_with_warnings(&me.task.id, &agent.id)
        .await
        .unwrap();
    assert_eq!(out.task.task.status, Status::InProgress);
    let got: Vec<(String, Vec<String>)> = out
        .warnings
        .iter()
        .map(|w| (w.other_task_id.clone(), w.files.clone()))
        .collect();
    assert_eq!(got, [(other.task.id.clone(), vec!["b.ts".to_string()])]);
    assert_eq!(
        f.warn_notes(&me.task.id).await,
        [format!(
            "warn: b.ts also linked by {other_key} (in_progress)"
        )]
    );
    let warned = f
        .count(&format!(
            "SELECT COUNT(*) FROM activity WHERE task_id = '{}' AND type = 'task.overlap_warned'",
            other.task.id
        ))
        .await;
    assert_eq!(warned, 1);
    assert_eq!(f.get(&other.task.id).await.task.status, Status::InProgress);

    let again = f
        .svc
        .claim_with_warnings(&me.task.id, &agent.id)
        .await
        .unwrap();
    assert_eq!(again.warnings.len(), 1);
    assert_eq!(f.warn_notes(&me.task.id).await.len(), 1);
    assert_eq!(
        f.svc.claim(&me.task.id, &agent.id).await.unwrap().task.id,
        me.task.id
    );
    assert_eq!(
        f.svc.overlap_warnings(&me.task.id, &p).await.unwrap().len(),
        1
    );
}

// --- agent-cleanup.test.ts

// Ported from agent-cleanup.test.ts "is restored in the mutation that gives it work: claim, ..." (claim part)
#[tokio::test]
async fn claim_restores_a_removed_agent() {
    let f = fx().await;
    let (a, _, _, task) = setup(&f).await;
    f.sql(&format!(
        "UPDATE agents SET removed_at = 't' WHERE id = '{}'",
        a.id
    ))
    .await;
    f.svc.claim(&task.task.id, &a.id).await.unwrap();
    let removed = f
        .count(&format!(
            "SELECT COUNT(*) FROM agents WHERE id = '{}' AND removed_at IS NOT NULL",
            a.id
        ))
        .await;
    assert_eq!(removed, 0);
    let restored = f
        .count(&format!(
            "SELECT COUNT(*) FROM activity WHERE type = 'agent.restored' AND agent_id = '{}'",
            a.id
        ))
        .await;
    assert_eq!(restored, 1);
}

// --- release_abandoned_todos (AWM-689)

const T0: i64 = 1_790_000_000_000;
const DAY: i64 = 86_400_000;

/// `column` (`removed_at` / `stale_at`) of the agent set `days` before T0.
async fn gone(f: &Fx, agent_id: &str, column: &str, days: i64) {
    let at = iso(DateTime::from_timestamp_millis(T0 - days * DAY).unwrap());
    f.sql(&format!(
        "UPDATE agents SET {column} = '{at}' WHERE id = '{agent_id}'"
    ))
    .await;
}

async fn task_of(f: &Fx, project_id: &str, agent_id: &str, status: &str) -> String {
    let id = f
        .create(json!({"projectId": project_id, "title": "T"}))
        .await
        .task
        .id;
    f.sql(&format!(
        "UPDATE tasks SET assigned_agent_id = '{agent_id}', status = '{status}' WHERE id = '{id}'"
    ))
    .await;
    id
}

#[tokio::test]
async fn todos_of_long_gone_agents_are_unassigned_with_an_activity_row() {
    let f = fx().await;
    let p = f.register("removed").await.project.id;
    let mut tasks = Vec::new();
    for (name, column, days) in [
        ("removed", Some("removed_at"), 4),
        ("stale", Some("stale_at"), 4),
        ("recent", Some("removed_at"), 2),
        ("live", None, 0),
    ] {
        let agent = f.register(name).await.agent.id;
        tasks.push((agent.clone(), task_of(&f, &p, &agent, "todo").await));
        if let Some(c) = column {
            gone(&f, &agent, c, days).await;
        }
    }
    let removed = &tasks[0].0;
    let started = task_of(&f, &p, removed, "in_progress").await;
    let blocked = task_of(&f, &p, removed, "blocked").await;
    f.clear();

    let done = f.svc.release_abandoned_todos(T0).await.unwrap();
    let mut want = vec![tasks[0].1.clone(), tasks[1].1.clone()];
    let mut got = done.clone();
    want.sort();
    got.sort();
    assert_eq!(got, want);
    for (i, reason) in [(0, "removed"), (1, "stale")] {
        let (agent, id) = &tasks[i];
        let t = f.get(id).await.task;
        assert_eq!((t.status, t.assigned_agent_id), (Status::Todo, None));
        let row = &f.activity(id).await[0];
        assert_eq!(row.activity_type, ActivityType::TaskReleased);
        assert_eq!(row.agent_id.as_ref(), Some(agent));
        assert_eq!(
            Value::Object(row.payload.clone()),
            json!({"statusFrom": "todo", "statusTo": "todo", "reason": reason, "unassignDays": 3})
        );
    }
    for (agent, id) in [
        &tasks[2],
        &tasks[3],
        &(removed.clone(), started),
        &(removed.clone(), blocked),
    ] {
        assert_eq!(f.get(id).await.task.assigned_agent_id.as_ref(), Some(agent));
        assert!(!f.types(id).await.contains(&"task.released".to_string()));
    }
    // The release is no heartbeat: the agents stay gone.
    assert_eq!(
        f.count("SELECT COUNT(*) FROM agents WHERE removed_at IS NOT NULL OR stale_at IS NOT NULL")
            .await,
        3
    );
    assert!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.r#type == ServerEventType::TaskChanged)
    );
    f.clear();
    assert!(f.svc.release_abandoned_todos(T0).await.unwrap().is_empty());
    assert!(f.events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn unassign_days_of_the_project_applies_with_the_review_disabled() {
    let f = fx().await;
    let r = f.register("gone").await;
    let id = task_of(&f, &r.project.id, &r.agent.id, "todo").await;
    gone(&f, &r.agent.id, "removed_at", 0).await;
    f.sql(&format!(
        "INSERT INTO project_reviews (project_id, enabled, cron, unassign_days, created_at, updated_at) \
         VALUES ('{}', FALSE, '0 8 * * 1-5', 7, 't', 't')",
        r.project.id
    ))
    .await;
    let at = |days: i64, ms: i64| T0 + days * DAY + ms;
    // Exactly 7 days is not "more than" 7 days.
    for now in [at(4, 0), at(7, 0)] {
        assert!(f.svc.release_abandoned_todos(now).await.unwrap().is_empty());
    }
    assert_eq!(
        f.svc.release_abandoned_todos(at(7, 1)).await.unwrap(),
        vec![id]
    );
}
