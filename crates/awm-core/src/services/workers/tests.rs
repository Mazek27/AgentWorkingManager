//! Ported from `workers.test.ts`, one test per `it(...)`. Timestamps are real (`util::now`): `tick` sleeps a few ms so
//! rows get distinct times; the lastOutputAt throttle runs on the injected `WorkersConfig` clock (Node fake `Date`).

use super::*;
use crate::events::EventBus;
use crate::services::context::Actor;
use crate::services::projects::ProjectIdentityInput;
use crate::services::request_user::{RequestUser, run_as_user};
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::Status;
use awm_shared::model_d::UserRole;
use std::sync::atomic::{AtomicI64, Ordering};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<Services>,
    workers: Arc<WorkersService>,
    agents: Arc<AgentsService>,
    tasks: Arc<TasksService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    clock: Arc<AtomicI64>,
}

async fn fx() -> Fx {
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(AtomicI64::new(chrono::Utc::now().timestamp_millis()));
    let c = clock.clone();
    let svc = Services::new(ctx.clone())
        .with_config(WorkersConfig {
            clock: Some(Arc::new(move || c.load(Ordering::SeqCst))),
        })
        .start();
    Fx {
        ctx,
        workers: svc.get::<WorkersService>(),
        agents: svc.get::<AgentsService>(),
        tasks: svc.get::<TasksService>(),
        svc,
        events,
        clock,
    }
}

fn base() -> RegisterWorkerInput {
    serde_json::from_value(
        json!({"project": "demo", "host": "Build Box", "slot": 1, "version": "0.50.0"}),
    )
    .unwrap()
}

fn reg_input(v: Value) -> RegisterWorkerInput {
    let mut b = serde_json::to_value(base()).unwrap();
    for (k, x) in v.as_object().unwrap() {
        b[k] = x.clone();
    }
    serde_json::from_value(b).unwrap()
}

fn wq(project_id: Option<&str>, include_stopped: bool) -> WorkersQuery {
    WorkersQuery {
        project_id: project_id.map(str::to_string),
        include_stopped: Some(include_stopped),
    }
}

fn start(task_id: &str) -> StartWorkerRunInput {
    serde_json::from_value(json!({"taskId": task_id})).unwrap()
}

fn patch(v: Value) -> UpdateWorkerRunInput {
    serde_json::from_value(v).unwrap()
}

macro_rules! s {
    ($v:expr) => {
        serde_json::to_value($v)
            .unwrap()
            .as_str()
            .unwrap()
            .to_string()
    };
}

/// A registered worker plus a task it holds.
struct Setup {
    agent_id: String,
    project_id: String,
    task_id: String,
}

impl Fx {
    /// Real-time pause so the next row gets a later timestamp.
    async fn tick(&self) {
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
    }

    /// Moves the throttle clock.
    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    async fn setup_with(&self, input: RegisterWorkerInput) -> Setup {
        let reg = self.workers.register(input).await.unwrap();
        let task = self
            .tasks
            .create(
                serde_json::from_value(json!({"projectId": reg.project_id, "title": "Fix login"}))
                    .unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        let task_id = serde_json::to_value(&task).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        self.tasks.claim(&task_id, &reg.agent_id).await.unwrap();
        self.tick().await;
        self.events.lock().unwrap().clear();
        Setup {
            agent_id: reg.agent_id,
            project_id: reg.project_id,
            task_id,
        }
    }

    async fn setup(&self) -> Setup {
        self.setup_with(base()).await
    }

    async fn new_task(&self, project_id: &str, title: &str) -> String {
        let t = self
            .tasks
            .create(
                serde_json::from_value(json!({"projectId": project_id, "title": title})).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        serde_json::to_value(&t).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    /// `(type, taskId, agentId, payload)` of the project's `worker.*` activity, oldest first.
    async fn worker_activity(
        &self,
        project_id: &str,
    ) -> Vec<(String, Option<String>, Option<String>, Value)> {
        let acts = self
            .svc
            .get::<ActivityService>()
            .list_for_project(project_id, 100, None)
            .await
            .unwrap();
        acts.into_iter()
            .filter(|a| s!(a.activity_type).starts_with("worker."))
            .rev()
            .map(|a| {
                (
                    s!(a.activity_type),
                    a.task_id,
                    a.agent_id,
                    Value::Object(a.payload),
                )
            })
            .collect()
    }

    /// `type:taskId` of the events other than `activity.added`.
    fn event_types(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type != ServerEventType::ActivityAdded)
            .map(|e| format!("{}:{}", s!(e.r#type), e.task_id.clone().unwrap_or_default()))
            .collect()
    }

    fn events_of(&self, types: &[ServerEventType]) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| types.contains(&e.r#type))
            .cloned()
            .collect()
    }

    async fn list(&self) -> Vec<Worker> {
        self.workers.list(&wq(None, false)).await.unwrap()
    }

    /// Opens and finishes one run of `agent_id` on `task_id` with `outcome`.
    async fn run_once(
        &self,
        agent_id: &str,
        task_id: &str,
        outcome: &str,
        escalated: bool,
    ) -> WorkerRun {
        let run = self
            .workers
            .start_run(agent_id, start(task_id))
            .await
            .unwrap();
        self.tick().await;
        let mut p = json!({"outcome": outcome});
        if escalated {
            p["escalated"] = json!(true);
        }
        self.workers
            .update_run(&run.id, patch(p), Some(agent_id))
            .await
            .unwrap();
        self.tick().await;
        run
    }

    async fn sql(&self, q: &str, binds: &[&str]) {
        let mut query = awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()));
        for b in binds {
            query = query.bind(b.to_string());
        }
        query.execute(self.ctx.db.pool()).await.unwrap();
    }

    async fn scalar(&self, q: &str) -> i64 {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

fn not_found(e: AwmError, msg: &str) {
    assert_eq!(e, AwmError::NotFound(msg.to_string()));
}

// --- register / stopped / list

// Ported from workers.test.ts "registers the slot agent worker-<host>-<slot> (implementer), upserts the row and records worker.started"
#[tokio::test]
async fn registers_the_slot_agent_and_records_worker_started() {
    let f = fx().await;
    let p = f
        .svc
        .get::<ProjectsService>()
        .resolve_project(ProjectIdentityInput {
            name: "demo".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    awm_db::query(
        "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('l1', ?, 'ready-for-agent', 'blue', 't', 't')",
    )
    .bind(&p.id)
    .execute(f.ctx.db.pool())
    .await
    .unwrap();
    f.events.lock().unwrap().clear();
    let r = f
        .workers
        .register(reg_input(
            json!({"label": "READY-for-agent", "pid": 42, "config": {"model": "opus"}}),
        ))
        .await
        .unwrap();
    assert_eq!(r.agent_name, "worker-build-box-1");
    assert!(
        r.review_required,
        "a worker is under the gate with the project's off"
    );
    assert!(r.label_id.is_some());
    let agent = f.agents.must_get(&r.agent_id).await.unwrap();
    assert_eq!(agent.name, "worker-build-box-1");
    assert_eq!(agent.role, Some(AgentRole::Implementer));
    assert_eq!(agent.project_id, r.project_id);
    let list = f.list().await;
    assert_eq!(list.len(), 1);
    let w = &list[0];
    assert_eq!(w.agent.id, r.agent_id);
    assert_eq!((w.host.as_str(), w.slot, w.pid), ("Build Box", 1, Some(42)));
    assert_eq!(w.version, "0.50.0");
    assert_eq!(w.label_id, r.label_id);
    assert_eq!(w.label_name.as_deref(), Some("ready-for-agent"));
    assert_eq!(
        serde_json::to_value(&w.config).unwrap(),
        json!({"model": "opus"})
    );
    assert!(w.stopped_at.is_none() && w.current_run.is_none());
    assert_eq!(
        f.worker_activity(&r.project_id).await,
        vec![(
            "worker.started".to_string(),
            None,
            Some(r.agent_id.clone()),
            json!({"agentId": r.agent_id, "host": "Build Box", "slot": 1, "version": "0.50.0", "label": "ready-for-agent"}),
        )]
    );
    let types = f.event_types();
    assert!(types.contains(&"worker.changed:".to_string()));
    assert!(types.contains(&"agent.changed:".to_string()));
}

// Ported from workers.test.ts "re-registering is an upsert: same agent, stoppedAt cleared, fields replaced; a pause survives"
#[tokio::test]
async fn re_registering_is_an_upsert_and_a_pause_survives() {
    let f = fx().await;
    let first = f.workers.register(base()).await.unwrap();
    f.workers.stopped(&first.agent_id, "SIGTERM").await.unwrap();
    f.agents
        .set_paused(&first.agent_id, true, Some("lunch"), &Actor::default())
        .await
        .unwrap();
    f.tick().await;
    let again = f
        .workers
        .register(reg_input(
            json!({"version": "0.51.0", "project": first.project_id}),
        ))
        .await
        .unwrap();
    assert_eq!(again.agent_id, first.agent_id);
    let list = f.list().await;
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].version, "0.51.0");
    assert!(
        list[0].stopped_at.is_none() && list[0].label_id.is_none() && list[0].label_name.is_none()
    );
    assert!(
        f.agents
            .must_get(&first.agent_id)
            .await
            .unwrap()
            .paused_at
            .is_some()
    );
    let types: Vec<String> = f
        .worker_activity(&first.project_id)
        .await
        .into_iter()
        .map(|a| a.0)
        .collect();
    assert_eq!(
        types,
        ["worker.started", "worker.stopped", "worker.started"]
    );
}

// Ported from workers.test.ts "an unknown label is a NotFoundError and writes nothing; a hidden project is a ForbiddenError"
#[tokio::test]
async fn an_unknown_label_writes_nothing_and_a_hidden_project_is_forbidden() {
    let f = fx().await;
    let projects = f.svc.get::<ProjectsService>();
    for name in ["demo", "secret"] {
        projects
            .resolve_project(ProjectIdentityInput {
                name: name.into(),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    let e = f
        .workers
        .register(reg_input(json!({"label": "nope"})))
        .await
        .unwrap_err();
    not_found(e, "Label not found: nope (none defined)");
    assert!(f.agents.list(None, true).await.unwrap().is_empty());
    assert!(f.workers.list(&wq(None, true)).await.unwrap().is_empty());
    // A user whose scope leaves the project out (the Node case restricts the project to its owner).
    let outsider = RequestUser {
        id: "u-zofia".into(),
        name: "Zofia".into(),
        role: UserRole::Member,
        project_scope: Some(vec![]),
    };
    let e = run_as_user(
        Some(outsider),
        f.workers.register(reg_input(json!({"project": "secret"}))),
    )
    .await
    .unwrap_err();
    assert!(matches!(e, AwmError::Forbidden(_)), "{e:?}");
}

// Ported from workers.test.ts "stopped sets stoppedAt once and records worker.stopped; list hides stopped workers unless includeStopped"
#[tokio::test]
async fn stopped_sets_stopped_at_once_and_list_hides_stopped_workers() {
    let f = fx().await;
    let a = f.workers.register(base()).await.unwrap();
    let b = f
        .workers
        .register(reg_input(json!({"slot": 2})))
        .await
        .unwrap();
    f.events.lock().unwrap().clear();
    f.workers.stopped(&a.agent_id, "SIGINT").await.unwrap();
    f.workers.stopped(&a.agent_id, "again").await.unwrap();
    let stopped: Vec<_> = f
        .worker_activity(&a.project_id)
        .await
        .into_iter()
        .filter(|x| x.0 == "worker.stopped")
        .collect();
    assert_eq!(
        stopped,
        vec![(
            "worker.stopped".to_string(),
            None,
            Some(a.agent_id.clone()),
            json!({"agentId": a.agent_id, "reason": "SIGINT"}),
        )]
    );
    assert_eq!(f.event_types(), ["worker.changed:"]);
    let ids: Vec<String> = f.list().await.into_iter().map(|w| w.agent.id).collect();
    assert_eq!(ids, std::slice::from_ref(&b.agent_id));
    let all = f.workers.list(&wq(None, true)).await.unwrap();
    assert_eq!(all.iter().map(|w| w.slot).collect::<Vec<_>>(), [1, 2]);
    let other = f.workers.list(&wq(Some("other"), true)).await.unwrap();
    assert!(other.is_empty());
    not_found(
        f.workers.stopped("nope", "x").await.unwrap_err(),
        "Worker not found: nope",
    );
    // A normal agent is not a worker.
    let plain = f
        .agents
        .register(
            serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
            Default::default(),
        )
        .await
        .unwrap()
        .agent;
    not_found(
        f.workers.stopped(&plain.id, "x").await.unwrap_err(),
        &format!("Worker not found: {}", plain.id),
    );
}

// Ported from workers.test.ts "builds agent names from a host slug"
#[test]
fn builds_agent_names_from_a_host_slug() {
    assert_eq!(host_slug("  My_Mac.local "), "my-mac.local");
    assert_eq!(host_slug("###"), "host");
    assert_eq!(worker_agent_name("ci", 3), "worker-ci-3");
}

// --- runs

// Ported from workers.test.ts "startRun opens a run in phase claim, records worker.phase and lists it as the current run"
#[tokio::test]
async fn start_run_opens_a_run_in_phase_claim() {
    let f = fx().await;
    let st = f.setup().await;
    let run = f
        .workers
        .start_run(
            &st.agent_id,
            serde_json::from_value(
                json!({"taskId": st.task_id, "branch": "awm/x", "worktree": "/r/.claude/worktrees/x"}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(run.agent_id, st.agent_id);
    assert_eq!(run.project_id, st.project_id);
    assert_eq!(run.task_id, st.task_id);
    assert_eq!((run.attempt, run.phase), (1, WorkerPhase::Claim));
    assert_eq!(run.branch.as_deref(), Some("awm/x"));
    assert_eq!(run.worktree.as_deref(), Some("/r/.claude/worktrees/x"));
    assert!(run.outcome.is_none() && !run.escalated && run.finished_at.is_none());
    let last = f.worker_activity(&st.project_id).await.pop().unwrap();
    assert_eq!(
        last,
        (
            "worker.phase".to_string(),
            Some(st.task_id.clone()),
            Some(st.agent_id.clone()),
            json!({"runId": run.id, "phase": "claim", "from": null, "attempt": 1}),
        )
    );
    let types = f.event_types();
    assert!(types.contains(&format!("worker.changed:{}", st.task_id)));
    assert!(types.contains(&format!("task.changed:{}", st.task_id)));
    let cur = f.list().await[0].current_run.clone().unwrap();
    assert_eq!(
        (cur.run.id.as_str(), cur.task_title.as_str()),
        (run.id.as_str(), "Fix login")
    );
    let ids: Vec<String> = f
        .workers
        .runs_of(&st.task_id)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(ids, [run.id]);
}

// Ported from workers.test.ts "allows one open run per agent and only on a task assigned to it"
#[tokio::test]
async fn allows_one_open_run_per_agent_and_only_on_an_assigned_task() {
    let f = fx().await;
    let st = f.setup().await;
    let other = f.new_task(&st.project_id, "Other").await;
    let e = f
        .workers
        .start_run(&st.agent_id, start(&other))
        .await
        .unwrap_err();
    assert!(
        matches!(&e, AwmError::Conflict(m) if m.contains("not assigned to worker")),
        "{e:?}"
    );
    not_found(
        f.workers
            .start_run(&st.agent_id, start("nope"))
            .await
            .unwrap_err(),
        "Task not found: nope",
    );
    not_found(
        f.workers
            .start_run("nope", start(&st.task_id))
            .await
            .unwrap_err(),
        "Worker not found: nope",
    );
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    f.tasks
        .update(
            &other,
            serde_json::from_value(json!({"assignedAgentId": st.agent_id})).unwrap(),
            &Actor::default(),
        )
        .await
        .unwrap();
    let e = f
        .workers
        .start_run(&st.agent_id, start(&other))
        .await
        .unwrap_err();
    assert_eq!(
        e,
        AwmError::Conflict(format!(
            "Worker {} already has an open run: {}",
            st.agent_id, run.id
        ))
    );
    f.workers
        .update_run(
            &run.id,
            patch(json!({"outcome": "in_review"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(
        f.workers
            .start_run(&st.agent_id, start(&other))
            .await
            .unwrap()
            .attempt,
        1
    );
}

// Ported from workers.test.ts "counts failed / timeout / abandoned attempts, never interrupted / stopped / usage_limit / in_review"
#[tokio::test]
async fn counts_failed_timeout_and_abandoned_attempts_only() {
    let f = fx().await;
    let st = f.setup().await;
    for o in [
        "failed",
        "interrupted",
        "stopped",
        "usage_limit",
        "timeout",
        "in_review",
    ] {
        f.run_once(&st.agent_id, &st.task_id, o, false).await;
    }
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    assert_eq!(run.attempt, 3);
    let attempts: Vec<i64> = f
        .workers
        .runs_of(&st.task_id)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.attempt)
        .collect();
    assert_eq!(attempts, [3, 3, 2, 2, 2, 2, 1]);
}

// Ported from workers.test.ts "starts counting fresh after an escalated run"
#[tokio::test]
async fn starts_counting_fresh_after_an_escalated_run() {
    let f = fx().await;
    let st = f.setup().await;
    f.run_once(&st.agent_id, &st.task_id, "failed", false).await;
    f.run_once(&st.agent_id, &st.task_id, "failed", false).await;
    let last = f.run_once(&st.agent_id, &st.task_id, "failed", true).await;
    assert_eq!(last.attempt, 3);
    assert!(
        f.workers
            .get_run(&last.id)
            .await
            .unwrap()
            .unwrap()
            .escalated
    );
    assert_eq!(
        f.workers
            .start_run(&st.agent_id, start(&st.task_id))
            .await
            .unwrap()
            .attempt,
        1
    );
}

// Ported from workers.test.ts "starts counting fresh after the task was sent back from review (task.returned)"
#[tokio::test]
async fn starts_counting_fresh_after_the_task_was_sent_back_from_review() {
    let f = fx().await;
    let st = f.setup().await;
    assert!(f.workers.register(base()).await.unwrap().review_required);
    f.svc
        .get::<ProjectsService>()
        .update(
            &st.project_id,
            serde_json::from_value(json!({"reviewRequired": true})).unwrap(),
            &Actor::default(),
            Default::default(),
        )
        .await
        .unwrap();
    assert!(f.workers.register(base()).await.unwrap().review_required);
    f.run_once(&st.agent_id, &st.task_id, "failed", false).await;
    f.run_once(&st.agent_id, &st.task_id, "timeout", false)
        .await;
    let open = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    assert_eq!(open.attempt, 3);
    f.workers
        .update_run(
            &open.id,
            patch(json!({"outcome": "stopped"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    f.tasks
        .update(
            &st.task_id,
            serde_json::from_value(json!({"status": "in_review"})).unwrap(),
            &Actor::agent(&st.agent_id),
        )
        .await
        .unwrap();
    f.tick().await;
    f.tasks
        .return_from_review(
            &st.task_id,
            serde_json::from_value(json!({"comment": "Add tests"})).unwrap(),
            &Actor::default(),
        )
        .await
        .unwrap();
    f.tick().await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    assert_eq!(run.attempt, 1);
}

// Ported from workers.test.ts "updateRun: a phase change records worker.phase with from; other fields record nothing; an outcome finishes the run"
#[tokio::test]
async fn update_run_records_phase_changes_and_finishes_with_an_outcome() {
    let f = fx().await;
    let st = f.setup().await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    f.tick().await;
    f.events.lock().unwrap().clear();
    let phase = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"phase": "agent", "sessionId": "sess-1"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(phase.phase, WorkerPhase::Agent);
    assert_eq!(phase.session_id.as_deref(), Some("sess-1"));
    assert_ne!(phase.phase_at, run.phase_at);
    let types = f.event_types();
    assert!(types.contains(&format!("worker.changed:{}", st.task_id)));
    assert!(types.contains(&format!("task.changed:{}", st.task_id)));
    f.tick().await;
    // Same phase: no activity row.
    f.workers
        .update_run(
            &run.id,
            patch(json!({"phase": "agent", "branch": "awm/fix"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    f.tick().await;
    let done = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"phase": "pr", "prUrl": "https://github.com/o/r/pull/1", "outcome": "in_review"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(done.outcome, Some(WorkerOutcome::InReview));
    assert!(done.finished_at.is_some());
    assert_eq!(done.branch.as_deref(), Some("awm/fix"));
    let mine: Vec<(String, Value)> = f
        .worker_activity(&st.project_id)
        .await
        .into_iter()
        .filter(|a| a.1.as_deref() == Some(st.task_id.as_str()))
        .map(|a| (a.0, a.3))
        .collect();
    assert_eq!(
        mine,
        vec![
            (
                "worker.phase".to_string(),
                json!({"runId": run.id, "phase": "claim", "from": null, "attempt": 1})
            ),
            (
                "worker.phase".to_string(),
                json!({"runId": run.id, "phase": "agent", "from": "claim", "attempt": 1})
            ),
            (
                "worker.phase".to_string(),
                json!({"runId": run.id, "phase": "pr", "from": "agent", "attempt": 1})
            ),
            (
                "worker.run_finished".to_string(),
                json!({
                    "runId": run.id,
                    "outcome": "in_review",
                    "attempt": 1,
                    "error": null,
                    "exitCode": null,
                    "prUrl": "https://github.com/o/r/pull/1",
                    "escalated": false,
                })
            ),
        ]
    );
    assert!(f.list().await[0].current_run.is_none());
}

// Ported from workers.test.ts "a finished run is immutable; only the run agent may update; unknown run is a NotFoundError"
#[tokio::test]
async fn a_finished_run_is_immutable_and_only_the_run_agent_may_update() {
    let f = fx().await;
    let st = f.setup().await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    let bob = f
        .agents
        .register(
            serde_json::from_value(json!({"name": "bob", "project": st.project_id})).unwrap(),
            Default::default(),
        )
        .await
        .unwrap()
        .agent;
    let phase = || patch(json!({"phase": "agent"}));
    let e = f
        .workers
        .update_run(&run.id, phase(), Some(&bob.id))
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
    let e = f
        .workers
        .update_run(&run.id, phase(), None)
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
    not_found(
        f.workers
            .update_run("nope", phase(), Some(&st.agent_id))
            .await
            .unwrap_err(),
        "Worker run not found: nope",
    );
    f.workers
        .update_run(
            &run.id,
            patch(json!({"outcome": "failed", "error": "tests failed"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    let e = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"escalated": true})),
            Some(&st.agent_id),
        )
        .await
        .unwrap_err();
    assert_eq!(
        e,
        AwmError::Conflict(format!("Worker run {} is finished (failed)", run.id))
    );
    let e = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"outcome": "in_review"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
    let got = f.workers.get_run(&run.id).await.unwrap().unwrap();
    assert_eq!(got.outcome, Some(WorkerOutcome::Failed));
    assert_eq!(got.error.as_deref(), Some("tests failed"));
    assert!(!got.escalated);
}

// Ported from workers.test.ts "throttles lastOutputAt-only updates: stored every time, at most one worker.changed per 60 s, no activity"
#[tokio::test]
async fn throttles_last_output_at_only_updates() {
    let f = fx().await;
    let st = f.setup().await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    let activity_before = f.worker_activity(&st.project_id).await.len();
    let ev = || f.events_of(&[ServerEventType::WorkerChanged, ServerEventType::TaskChanged]);
    f.events.lock().unwrap().clear();
    f.advance(5_000);
    f.workers
        .update_run(
            &run.id,
            patch(json!({"lastOutputAt": "2026-10-13T08:00:05.000Z"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert!(ev().is_empty());
    f.advance(WORKER_OUTPUT_EVENT_THROTTLE_MS);
    let at = "2026-10-13T08:01:05.000Z";
    let r = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"lastOutputAt": at})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(r.last_output_at.as_deref(), Some(at));
    assert_eq!(
        ev(),
        vec![ServerEvent {
            task_id: Some(st.task_id.clone()),
            ..ServerEvent::new(ServerEventType::WorkerChanged, &st.project_id)
        }]
    );
    f.advance(10_000);
    let later = "2026-10-13T08:01:15.000Z";
    f.workers
        .update_run(
            &run.id,
            patch(json!({"lastOutputAt": later})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(ev().len(), 1);
    assert_eq!(
        f.workers
            .get_run(&run.id)
            .await
            .unwrap()
            .unwrap()
            .last_output_at
            .as_deref(),
        Some(later)
    );
    assert_eq!(
        f.worker_activity(&st.project_id).await.len(),
        activity_before
    );
    // Any other field is not throttled.
    f.workers
        .update_run(
            &run.id,
            patch(json!({"lastOutputAt": later, "sessionId": "s"})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(ev().len(), 3);
}

// Ported from workers.test.ts "runsOf lists newest first and 404s an unknown or deleted task"
#[tokio::test]
async fn runs_of_lists_newest_first_and_404s_an_unknown_or_deleted_task() {
    let f = fx().await;
    let st = f.setup().await;
    let a = f.run_once(&st.agent_id, &st.task_id, "failed", false).await;
    let b = f
        .run_once(&st.agent_id, &st.task_id, "interrupted", false)
        .await;
    let ids: Vec<String> = f
        .workers
        .runs_of(&st.task_id)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(ids, [b.id, a.id]);
    not_found(
        f.workers.runs_of("nope").await.unwrap_err(),
        "Task not found: nope",
    );
    f.tasks
        .delete(&st.task_id, &Actor::default())
        .await
        .unwrap();
    let e = f.workers.runs_of(&st.task_id).await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)), "{e:?}");
}

// --- exit code, task key and recent runs

// Ported from workers.test.ts "stores exitCode with the outcome, records it in worker.run_finished and 409s it without an outcome"
#[tokio::test]
async fn stores_exit_code_with_the_outcome() {
    let f = fx().await;
    let st = f.setup().await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    f.tick().await;
    let e = f
        .workers
        .update_run(&run.id, patch(json!({"exitCode": 1})), Some(&st.agent_id))
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
    assert_eq!(
        f.workers.get_run(&run.id).await.unwrap().unwrap().exit_code,
        None
    );
    let fin = f
        .workers
        .update_run(
            &run.id,
            patch(json!({"outcome": "failed", "exitCode": 3})),
            Some(&st.agent_id),
        )
        .await
        .unwrap();
    assert_eq!(fin.exit_code, Some(3));
    let finished = f
        .worker_activity(&st.project_id)
        .await
        .into_iter()
        .find(|a| a.0 == "worker.run_finished")
        .unwrap();
    assert_eq!(finished.3["outcome"], "failed");
    assert_eq!(finished.3["exitCode"], 3);
    // Without an exit code the column stays NULL.
    let second = f
        .run_once(&st.agent_id, &st.task_id, "interrupted", false)
        .await;
    assert_eq!(
        f.workers
            .get_run(&second.id)
            .await
            .unwrap()
            .unwrap()
            .exit_code,
        None
    );
    let codes: Vec<Option<i64>> = f
        .workers
        .runs_of(&st.task_id)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.exit_code)
        .collect();
    assert_eq!(codes, [None, Some(3)]);
}

// Ported from workers.test.ts "list adds taskKey to the current run and recentRuns (finished, newest first, capped); taskKey is null without a project key"
#[tokio::test]
async fn list_adds_task_key_and_recent_runs() {
    let f = fx().await;
    let st = f.setup().await;
    for i in 0..7 {
        let run = f
            .workers
            .start_run(&st.agent_id, start(&st.task_id))
            .await
            .unwrap();
        f.tick().await;
        f.workers
            .update_run(
                &run.id,
                patch(json!({"outcome": "interrupted", "exitCode": i})),
                Some(&st.agent_id),
            )
            .await
            .unwrap();
        f.tick().await;
    }
    let open = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    let w = f.list().await.remove(0);
    let cur = w.current_run.clone().unwrap();
    assert_eq!(
        (cur.run.id.as_str(), cur.task_title.as_str()),
        (open.id.as_str(), "Fix login")
    );
    let key = cur.task_key.clone().unwrap();
    let (prefix, num) = key.rsplit_once('-').unwrap();
    assert!(
        !prefix.is_empty()
            && prefix
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    );
    assert!(!num.is_empty() && num.chars().all(|c| c.is_ascii_digit()));
    assert_eq!(w.recent_runs.len(), 5);
    let codes: Vec<Option<i64>> = w.recent_runs.iter().map(|r| r.run.exit_code).collect();
    assert_eq!(codes, [Some(6), Some(5), Some(4), Some(3), Some(2)]);
    assert!(
        w.recent_runs
            .iter()
            .all(|r| r.run.outcome.is_some() && r.task_title == "Fix login")
    );

    f.sql(
        "UPDATE projects SET key = NULL WHERE id = ?",
        &[&st.project_id],
    )
    .await;
    let after = f.list().await.remove(0);
    assert_eq!(after.current_run.unwrap().task_key, None);
    assert_eq!(after.recent_runs[0].task_key, None);
}

// Ported from workers.test.ts "the recentRuns query reads idx_worker_runs_finished (no scan of worker_runs, no sort)"
#[tokio::test]
async fn the_recent_runs_query_reads_the_finished_index() {
    let f = fx().await;
    let st = f.setup().await;
    f.run_once(&st.agent_id, &st.task_id, "interrupted", false)
        .await;
    let sql = repo::RECENT_RUNS_SQL
        .replacen('?', &format!("'{}'", st.agent_id), 1)
        .replacen('?', "5", 1);
    // The table is nearly empty: only without sequential scans does the planner show which index it can use.
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    for off in ["seqscan", "bitmapscan"] {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(format!(
            "SET enable_{off} = off"
        )))
        .execute(&mut c)
        .await
        .unwrap();
    }
    let plan: Vec<String> = awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
        "EXPLAIN (COSTS OFF) {sql}"
    )))
    .fetch_all(&mut c)
    .await
    .unwrap();
    let plan = plan.join("\n");
    assert!(
        plan.contains("Index Scan Backward using idx_worker_runs_finished on worker_runs")
            && plan.contains("Index Cond: (agent_id = "),
        "{plan}"
    );
    assert!(!plan.contains("Seq Scan on worker_runs"), "{plan}");
    assert!(!plan.contains("Sort"), "{plan}");
}

// --- lease (stale sweep)

// Ported from workers.test.ts "the stale sweep abandons the open run in the same transaction; the next run counts it"
#[tokio::test]
async fn the_stale_sweep_abandons_the_open_run() {
    let f = fx().await;
    let st = f.setup().await;
    let other = f.setup_with(reg_input(json!({"slot": 2}))).await;
    let run = f
        .workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    let other_run = f
        .workers
        .start_run(&other.agent_id, start(&other.task_id))
        .await
        .unwrap();
    // The first worker was last seen 20 minutes ago (Node moves the fake clock instead).
    let old = crate::util::iso(chrono::Utc::now() - chrono::Duration::minutes(20));
    f.sql(
        "UPDATE agents SET last_seen_at = ? WHERE id = ?",
        &[&old, &st.agent_id],
    )
    .await;
    f.events.lock().unwrap().clear();
    let swept = f.agents.sweep_stale(Some(15 * 60_000), None).await.unwrap();
    assert_eq!(swept.agent_ids, std::slice::from_ref(&st.agent_id));
    let abandoned = f.workers.get_run(&run.id).await.unwrap().unwrap();
    assert_eq!(abandoned.outcome, Some(WorkerOutcome::Abandoned));
    assert_eq!(abandoned.error.as_deref(), Some(ABANDONED_ERROR));
    assert_eq!(
        abandoned.finished_at,
        f.agents.must_get(&st.agent_id).await.unwrap().stale_at
    );
    assert!(
        f.workers
            .get_run(&other_run.id)
            .await
            .unwrap()
            .unwrap()
            .outcome
            .is_none()
    );
    assert_eq!(
        f.worker_activity(&st.project_id).await.pop().unwrap(),
        (
            "worker.run_finished".to_string(),
            Some(st.task_id.clone()),
            Some(st.agent_id.clone()),
            json!({
                "runId": run.id,
                "outcome": "abandoned",
                "attempt": 1,
                "error": ABANDONED_ERROR,
                "exitCode": null,
                "prUrl": null,
                "escalated": false,
            }),
        )
    );
    let types = f.event_types();
    for want in [
        format!("worker.changed:{}", st.task_id),
        format!("task.changed:{}", st.task_id),
        "agent.changed:".to_string(),
    ] {
        assert!(types.contains(&want), "{want} in {types:?}");
    }
    // The task is orphaned and claimable again; the worker resumes and the abandoned run counts.
    let task = f
        .tasks
        .must_get(&st.task_id, Default::default())
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(&task).unwrap()["orphaned"], true);
    f.agents.touch(&st.agent_id).await.unwrap();
    assert_eq!(
        f.workers
            .start_run(&st.agent_id, start(&st.task_id))
            .await
            .unwrap()
            .attempt,
        2
    );
    // A second sweep finds nothing new.
    assert_eq!(
        f.workers
            .abandon_runs_of(&other.agent_id, None)
            .await
            .unwrap(),
        [other_run.id]
    );
    assert!(
        f.workers
            .abandon_runs_of(&other.agent_id, None)
            .await
            .unwrap()
            .is_empty()
    );
}

// Ported from workers.test.ts "a failing hook rolls the whole sweep back"
#[tokio::test]
async fn a_failing_hook_rolls_the_whole_sweep_back() {
    let f = fx().await;
    let st = f.setup().await;
    f.workers
        .start_run(&st.agent_id, start(&st.task_id))
        .await
        .unwrap();
    f.agents.on_stale(Arc::new(|_tx, _agent, _at| {
        Box::pin(async { Err(AwmError::Internal("boom".into())) })
    }));
    let old = crate::util::iso(chrono::Utc::now() - chrono::Duration::minutes(20));
    f.sql(
        "UPDATE agents SET last_seen_at = ? WHERE id = ?",
        &[&old, &st.agent_id],
    )
    .await;
    let e = f
        .agents
        .sweep_stale(Some(15 * 60_000), None)
        .await
        .unwrap_err();
    assert_eq!(e, AwmError::Internal("boom".into()));
    assert!(
        f.agents
            .must_get(&st.agent_id)
            .await
            .unwrap()
            .stale_at
            .is_none()
    );
    assert!(f.list().await[0].current_run.is_some());
    assert_eq!(
        f.scalar("SELECT count(*) FROM worker_runs WHERE outcome IS NOT NULL")
            .await,
        0
    );
}

/// The marker label is the owner's approval (CONTRACT "Workers"): an agent cannot attach it on any path, a person can.
#[tokio::test]
async fn an_agent_cannot_add_a_workers_marker_label() {
    use crate::services::labels::LabelsService;
    use crate::services::schedules::SchedulesService;
    use crate::services::templates::TemplatesService;
    macro_rules! de {
        ($v:tt) => {
            serde_json::from_value(json!($v)).unwrap()
        };
    }
    let f = fx().await;
    let ui = Actor::default();
    let me = f.workers.register(reg_input(json!({}))).await.unwrap();
    let pid = me.project_id.clone();
    let labels = f.svc.get::<LabelsService>();
    let marker = labels
        .create(&pid, de!({"name": "ready-for-agent"}), &ui)
        .await
        .unwrap()
        .id;
    labels
        .create(&pid, de!({"name": "bug"}), &ui)
        .await
        .unwrap();
    let other = f
        .workers
        .register(reg_input(json!({"slot": 2, "label": "ready-for-agent"})))
        .await
        .unwrap();
    // A stopped worker's label stays protected.
    f.workers.stopped(&other.agent_id, "bye").await.unwrap();

    let templates = f.svc.get::<TemplatesService>();
    let schedules = f.svc.get::<SchedulesService>();
    let plain = f.new_task(&pid, "plain").await;
    let plain2 = f.new_task(&pid, "plain 2").await;
    let approved = f.new_task(&pid, "approved").await;
    f.tasks
        .update(&approved, de!({"labels": ["ready-for-agent"]}), &ui)
        .await
        .unwrap();
    let owner_tpl = templates
        .create(
            &pid,
            de!({"name": "owner", "subtasks": ["s"], "labels": ["ready-for-agent"]}),
            &ui,
        )
        .await
        .unwrap();
    let plain_tpl = templates
        .create(&pid, de!({"name": "plain", "subtasks": ["s"]}), &ui)
        .await
        .unwrap();
    let owner_sch = schedules
        .create(
            &pid,
            de!({"name": "owner", "cron": "0 9 * * 1", "title": "Weekly", "labels": ["ready-for-agent"]}),
            &ui,
        )
        .await
        .unwrap();
    let plain_sch = schedules
        .create(
            &pid,
            de!({"name": "plain", "cron": "0 9 * * 1", "title": "Weekly"}),
            &ui,
        )
        .await
        .unwrap();

    let count = || async {
        awm_db::query_scalar::<_, i64>(
            "SELECT (SELECT COUNT(*) FROM tasks) + (SELECT COUNT(*) FROM task_labels) \
             + (SELECT COUNT(*) FROM task_templates) + (SELECT COUNT(*) FROM schedules) \
             + (SELECT COUNT(*) FROM activity)",
        )
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap()
    };
    let before = count().await;
    let mcp_without_id = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    for a in [Actor::agent(&me.agent_id), mcp_without_id] {
        macro_rules! refused {
            ($what:literal, $call:expr) => {
                match $call.await {
                    Err(AwmError::Conflict(m)) => assert!(
                        m.contains("\"ready-for-agent\" is the marker label of a worker"),
                        "{}: {m}",
                        $what
                    ),
                    Err(e) => panic!("{}: {e:?}", $what),
                    Ok(_) => panic!("{}: not refused", $what),
                }
            };
        }
        let t = &f.tasks;
        refused!(
            "create",
            t.create(
                de!({"projectId": pid, "title": "x", "labels": ["READY-for-agent"]}),
                &a,
                CreateOpts::default()
            )
        );
        refused!(
            "create from a template",
            t.create(
                de!({"projectId": pid, "title": "x", "template": "owner"}),
                &a,
                CreateOpts::default()
            )
        );
        refused!(
            "create_many",
            t.create_many(
                de!({"projectId": pid, "tasks": [{"title": "ok"}, {"title": "x", "labelIds": [marker]}]}),
                &a,
                None
            )
        );
        refused!(
            "update",
            t.update(&plain, de!({"labels": ["bug", "ready-for-agent"]}), &a)
        );
        refused!(
            "bulk update",
            t.bulk_update(
                &pid,
                de!({"ids": [approved, plain, plain2], "patch": {"addLabelIds": [marker]}}),
                &a
            )
        );
        refused!("clone", t.clone_task(&approved, &de!({}), &a));
        refused!(
            "template create",
            templates.create(
                &pid,
                de!({"name": "x", "subtasks": ["s"], "labels": ["ready-for-agent"]}),
                &a
            )
        );
        refused!(
            "template update",
            templates.update(&plain_tpl.id, de!({"labels": ["ready-for-agent"]}), &a)
        );
        refused!(
            "schedule create",
            schedules.create(
                &pid,
                de!({"name": "x", "cron": "0 9 * * 1", "title": "x", "labels": ["ready-for-agent"]}),
                &a
            )
        );
        refused!(
            "schedule create with a template",
            schedules.create(
                &pid,
                de!({"name": "x", "cron": "0 9 * * 1", "title": "x", "template": "owner"}),
                &a
            )
        );
        refused!(
            "schedule update",
            schedules.update(&plain_sch.id, de!({"labels": ["ready-for-agent"]}), &a)
        );
        refused!(
            "schedule update with a template",
            schedules.update(&plain_sch.id, de!({"template": "owner"}), &a)
        );
        refused!("run now", schedules.run_now(&owner_sch.id, &a));
    }
    assert_eq!(count().await, before, "a refused request writes nothing");

    // Keeping the label, and removing it, stays allowed; so do other labels.
    let me = Actor::agent(&me.agent_id);
    f.tasks
        .update(&approved, de!({"labels": ["ready-for-agent", "bug"]}), &me)
        .await
        .unwrap();
    templates
        .update(
            &owner_tpl.id,
            de!({"labels": ["ready-for-agent", "bug"]}),
            &me,
        )
        .await
        .unwrap();
    schedules
        .update(
            &owner_sch.id,
            de!({"labels": ["ready-for-agent", "bug"]}),
            &me,
        )
        .await
        .unwrap();
    f.tasks
        .update(&approved, de!({"labels": ["bug"]}), &me)
        .await
        .unwrap();
    // A person can add it, also by running the schedule.
    f.tasks
        .update(&plain, de!({"labelIds": [marker]}), &ui)
        .await
        .unwrap();
    schedules.run_now(&owner_sch.id, &ui).await.unwrap();
}

/// Deleting or renaming the marker label would free its name for an unguarded copy: only a person may. Recolouring is open.
#[tokio::test]
async fn an_agent_cannot_delete_or_rename_a_marker_label() {
    use crate::services::labels::LabelsService;
    let f = fx().await;
    let ui = Actor::default();
    let me = f.workers.register(reg_input(json!({}))).await.unwrap();
    let pid = &me.project_id;
    let labels = f.svc.get::<LabelsService>();
    let input = |v: Value| serde_json::from_value(v).unwrap();
    let l = labels
        .create(
            pid,
            serde_json::from_value(json!({"name": "ready-for-agent", "color": "blue"})).unwrap(),
            &ui,
        )
        .await
        .unwrap();
    f.workers
        .register(reg_input(json!({"slot": 2, "label": "ready-for-agent"})))
        .await
        .unwrap();
    let agent = Actor::agent(&me.agent_id);
    for r in [
        labels.delete(&l.id, &agent).await,
        labels.delete_by_name(pid, "READY-for-agent", &agent).await,
        labels
            .update(&l.id, input(json!({"name": "old", "color": "red"})), &agent)
            .await,
    ] {
        match r {
            Err(AwmError::Conflict(m)) => {
                assert!(m.contains("is the marker label of a worker"), "{m}")
            }
            other => panic!("not refused: {other:?}"),
        }
    }
    let red = labels
        .update(&l.id, input(json!({"color": "red"})), &agent)
        .await
        .unwrap();
    assert_eq!(red.name, "ready-for-agent");
    let renamed = labels
        .update(&l.id, input(json!({"name": "go"})), &ui)
        .await
        .unwrap();
    assert_eq!(renamed.name, "go");
    labels.delete(&l.id, &ui).await.unwrap();
}

// The review gate covers workers and their subagents with the project's gate off; other agents follow the project.
#[tokio::test]
async fn a_worker_and_its_subagents_finish_in_review_without_the_project_gate() {
    let f = fx().await;
    let st = f.setup().await;
    let register = async |name: &str, parent: Option<&str>| {
        f.agents
            .register(
                serde_json::from_value(
                    json!({"name": name, "project": "demo", "parentAgentId": parent}),
                )
                .unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
    };
    let sub = register("sub", Some(&st.agent_id)).await;
    let deep = register("deep", Some(&sub.agent.id)).await;
    let plain = register("plain", None).await;
    assert!(sub.review_required && deep.review_required);
    assert!(!plain.review_required);

    let to = async |id: &str, status: &str, actor: &Actor| {
        f.tasks
            .update(
                id,
                serde_json::from_value(json!({"status": status})).unwrap(),
                actor,
            )
            .await
            .map(|t| t.task.status)
    };
    let anonymous = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    let workers = [
        Actor::agent(&st.agent_id),
        Actor::agent(&sub.agent.id),
        Actor::agent(&deep.agent.id),
        anonymous.clone(),
    ];
    for who in &workers {
        let e = to(&st.task_id, "done", who).await.unwrap_err();
        assert!(matches!(&e, AwmError::Conflict(m) if m.contains("requires review")));
        assert_eq!(
            to(&st.task_id, "in_review", who).await.unwrap(),
            Status::InReview
        );
        let e = to(&st.task_id, "done", who).await.unwrap_err();
        assert!(matches!(e, AwmError::Conflict(_)));
        to(&st.task_id, "in_progress", &Actor::default())
            .await
            .unwrap();
    }
    // Also after the worker process has exited.
    f.workers.stopped(&st.agent_id, "bye").await.unwrap();
    assert!(to(&st.task_id, "done", &workers[0]).await.is_err());
    // Create takes the same rule.
    let create = async |status: &str, actor: &Actor| {
        f.tasks
            .create(
                serde_json::from_value(
                    json!({"projectId": st.project_id, "title": "x", "status": status}),
                )
                .unwrap(),
                actor,
                CreateOpts::default(),
            )
            .await
    };
    assert!(create("done", &workers[1]).await.is_err());
    assert!(create("in_review", &workers[1]).await.is_ok());
    // An interactive agent: as before.
    let other = f.new_task(&st.project_id, "other").await;
    let plain = Actor::agent(&plain.agent.id);
    assert!(to(&other, "in_review", &plain).await.is_err());
    assert_eq!(to(&other, "done", &plain).await.unwrap(), Status::Done);
    // The worker's own task, still assigned to it and with the gate off: the person in the UI approves it from review
    // or sets done directly, and an interactive agent with its own id follows the project flag.
    for (from, who) in [
        ("in_review", &Actor::default()),
        ("in_progress", &Actor::default()),
        ("in_review", &plain),
    ] {
        to(&st.task_id, "in_progress", &Actor::default())
            .await
            .unwrap();
        if from == "in_review" {
            to(&st.task_id, from, &workers[0]).await.unwrap();
        }
        let task = f
            .tasks
            .get(&st.task_id, Default::default())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            task.task.assigned_agent_id.as_deref(),
            Some(st.agent_id.as_str())
        );
        assert_eq!(to(&st.task_id, "done", who).await.unwrap(), Status::Done);
    }
}
