//! Ported from `services.test.ts` ("questions"), `users.test.ts` ("attribution to the request user", the question
//! part) and `http/questions-across.test.ts` (the service part of `GET /api/questions`). Vitest fake timers become
//! short real durations. Steps that need an unported service (subtasks.delete, projects.list / register counts) use
//! raw SQL or are left out (named in the case).

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::request_user::{RequestUser, run_as_user};
use crate::services::tasks::{CreateOpts, GetTaskOptions, TasksService};
use crate::services::users::UsersService;
use awm_db::Db;
use awm_shared::model_a::Status;
use awm_shared::model_c::AnswerQuestionInput;
use awm_shared::model_d::UserRole;
use std::future::pending;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<QuestionsService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    project_id: String,
    task_id: String,
    subtask_id: String,
    actor: Actor,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    let reg = services
        .get::<AgentsService>()
        .register(
            serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
            RegisterOptions::default(),
        )
        .await
        .unwrap();
    let mut f = Fx {
        svc: services.get::<QuestionsService>(),
        services,
        ctx,
        events,
        project_id: reg.project.id.clone(),
        task_id: String::new(),
        subtask_id: String::new(),
        actor: Actor::agent(reg.agent.id.clone()),
    };
    let t = f
        .create(json!({"title": "T", "subtasks": ["s1"], "agentId": reg.agent.id, "status": "in_progress"}))
        .await;
    f.task_id = t["id"].as_str().unwrap().into();
    f.subtask_id = t["subtasks"][0]["id"].as_str().unwrap().into();
    f.clear();
    f
}

fn ui() -> Actor {
    Actor::default()
}

fn ask_input(v: Value) -> AskHumanInput {
    serde_json::from_value(v).unwrap()
}

fn ans(a: &str) -> AnswerQuestionInput {
    serde_json::from_value(json!({ "answer": a })).unwrap()
}

fn msg(r: Result<impl std::fmt::Debug, AwmError>) -> AwmError {
    r.unwrap_err()
}

impl Fx {
    fn tasks(&self) -> Arc<TasksService> {
        self.services.get::<TasksService>()
    }

    async fn create(&self, mut v: Value) -> Value {
        v["projectId"] = json!(self.project_id);
        let d = self
            .tasks()
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        serde_json::to_value(d).unwrap()
    }

    async fn detail(&self, id: &str) -> Value {
        let d = self
            .tasks()
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap();
        serde_json::to_value(d).unwrap()
    }

    async fn ask(&self, v: Value) -> Question {
        self.svc
            .ask(&self.task_id, ask_input(v), &self.actor)
            .await
            .unwrap()
            .question
    }

    async fn activity(&self) -> Vec<Activity> {
        self.services
            .get::<ActivityService>()
            .list_for_task(&self.task_id, 50, None)
            .await
            .unwrap()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn has(&self, e: &ServerEvent) -> bool {
        self.events.lock().unwrap().contains(e)
    }

    fn changed(&self, qid: &str) -> ServerEvent {
        changed_event(&self.project_id, &self.task_id, qid)
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn wait(&self, id: &str, ms: u64) -> Result<WaitResult, AwmError> {
        self.svc
            .wait_for_answer(
                id,
                Duration::from_millis(ms),
                pending(),
                WAIT_FOR_ANSWER_POLL,
            )
            .await
    }
}

use awm_shared::model_a::Activity;

// Ported from services.test.ts "ask creates an open question, records question.asked, emits question.changed + task.changed"
#[tokio::test]
async fn ask_creates_an_open_question() {
    let f = fx().await;
    let q = f
        .ask(json!({"question": "Which DB?", "options": ["sqlite", "pg"], "subtaskId": f.subtask_id}))
        .await;
    assert_eq!(q.project_id, f.project_id);
    assert_eq!(q.task_id, f.task_id);
    assert_eq!(q.subtask_id.as_deref(), Some(f.subtask_id.as_str()));
    assert_eq!(q.asked_by_agent_id, f.actor.agent_id);
    assert_eq!(q.asked_by_name.as_deref(), Some("alice"));
    assert_eq!(q.question, "Which DB?");
    assert_eq!(q.options, Some(vec!["sqlite".into(), "pg".into()]));
    assert_eq!(q.status, QuestionStatus::Open);
    assert_eq!(
        (
            q.answer.clone(),
            q.answered_by_agent_id.clone(),
            q.answered_at.clone()
        ),
        (None, None, None)
    );
    assert!(f.has(&f.changed(&q.id)));
    let mut tc = ServerEvent::new(ServerEventType::TaskChanged, f.project_id.clone());
    tc.task_id = Some(f.task_id.clone());
    tc.status = Some(Status::InProgress);
    assert!(f.has(&tc));
    assert_eq!(f.detail(&f.task_id).await["status"], "in_progress");
    let a = &f.activity().await[0];
    assert_eq!(a.activity_type, ActivityType::QuestionAsked);
    assert_eq!(a.agent_id, f.actor.agent_id);
    assert_eq!(a.subtask_id.as_deref(), Some(f.subtask_id.as_str()));
    // Key order is the Node payload's.
    crate::assert_stored_eq!(
        serde_json::to_string(&a.payload).unwrap(),
        serde_json::to_string(
            &json!({"questionId": q.id, "question": "Which DB?", "options": ["sqlite", "pg"]})
        )
        .unwrap()
    );
}

// Ported from services.test.ts "ask stores the optional kind (null when omitted) and puts it in the question.asked payload"
#[tokio::test]
async fn ask_stores_the_optional_kind() {
    let f = fx().await;
    let with_kind = f
        .ask(json!({"question": "Ship it?", "kind": "approval"}))
        .await;
    assert_eq!(with_kind.kind, Some(QuestionKind::Approval));
    let plain = f.ask(json!({"question": "Plain?"})).await;
    assert_eq!(plain.kind, None);
    let list = f.svc.list_for_task(&f.task_id).await.unwrap();
    assert_eq!(
        list.iter().find(|q| q.id == with_kind.id).unwrap().kind,
        Some(QuestionKind::Approval)
    );
    assert_eq!(list.iter().find(|q| q.id == plain.id).unwrap().kind, None);
    let acts = f.activity().await;
    let payload = |id: &str| {
        acts.iter()
            .find(|a| a.payload.get("questionId") == Some(&json!(id)))
            .unwrap()
            .payload
            .clone()
    };
    assert_eq!(payload(&with_kind.id)["kind"], "approval");
    assert!(!payload(&plain.id).contains_key("kind"));
}

// Ported from services.test.ts "ask validates task, subtask ownership, done task (409) and the open-question cap"
#[tokio::test]
async fn ask_validates() {
    let f = fx().await;
    let r = f
        .svc
        .ask("nope", ask_input(json!({"question": "q"})), &f.actor)
        .await;
    assert!(matches!(msg(r), AwmError::NotFound(_)));
    let other = f.create(json!({"title": "O", "subtasks": ["x"]})).await;
    let r = f
        .svc
        .ask(
            &f.task_id,
            ask_input(json!({"question": "q", "subtaskId": other["subtasks"][0]["id"]})),
            &f.actor,
        )
        .await;
    assert!(msg(r).to_string().contains("Subtask not found"));
    let done = f.create(json!({"title": "D", "status": "done"})).await;
    let r = f
        .svc
        .ask(
            done["id"].as_str().unwrap(),
            ask_input(json!({"question": "q"})),
            &f.actor,
        )
        .await;
    assert_eq!(msg(r), AwmError::Conflict("Task is done".into()));
    for i in 0..5 {
        f.ask(json!({"question": format!("q{i}")})).await;
    }
    let r = f
        .svc
        .ask(
            &f.task_id,
            ask_input(json!({"question": "one too many"})),
            &f.actor,
        )
        .await;
    assert_eq!(
        msg(r),
        AwmError::Conflict(
            "Task already has 5 open questions; wait for answers or cancel one".into()
        )
    );
}

// Ported from services.test.ts "answer stores answer/answeredAt/answeredBy (null for UI) and rejects a second answer"
#[tokio::test]
async fn answer_stores_and_rejects_a_second_answer() {
    let f = fx().await;
    let q = f.ask(json!({"question": "Go?"})).await;
    f.clear();
    let a = f
        .tasks()
        .answer_question(&q.id, ans("yes"), &ui(), false)
        .await
        .unwrap();
    assert_eq!(a.status, QuestionStatus::Answered);
    assert_eq!(a.answer.as_deref(), Some("yes"));
    assert_eq!(a.answered_by_agent_id, None);
    assert!(a.answered_at.is_some());
    assert!(f.has(&f.changed(&q.id)));
    let act = &f.activity().await[0];
    assert_eq!(act.activity_type, ActivityType::QuestionAnswered);
    assert_eq!(act.agent_id, None);
    crate::assert_stored_eq!(
        serde_json::to_string(&act.payload).unwrap(),
        serde_json::to_string(&json!({"questionId": q.id, "answer": "yes"})).unwrap()
    );
    let r = f
        .tasks()
        .answer_question(&q.id, ans("again"), &ui(), false)
        .await;
    assert_eq!(
        msg(r),
        AwmError::Conflict("Question already answered".into())
    );
    let q2 = f.ask(json!({"question": "Other?"})).await;
    let a2 = f
        .tasks()
        .answer_question(&q2.id, ans("by agent"), &f.actor, false)
        .await
        .unwrap();
    assert_eq!(a2.answered_by_agent_id, f.actor.agent_id);
    assert!(matches!(
        msg(f
            .tasks()
            .answer_question("nope", ans("x"), &ui(), false)
            .await),
        AwmError::NotFound(_)
    ));
}

// Ported from services.test.ts "cancel with a reason stores it on the question and in the activity payload"
#[tokio::test]
async fn cancel_with_a_reason() {
    let f = fx().await;
    let text = "use X; decided by the user in the main chat";
    let q = f.ask(json!({"question": "Go?"})).await;
    let c = f
        .svc
        .cancel(&q.id, &f.actor, CancelReason::Cancelled, Some(text))
        .await
        .unwrap();
    assert_eq!(c.cancel_reason.as_deref(), Some(text));
    assert_eq!(
        f.svc.list_for_task(&f.task_id).await.unwrap()[0]
            .cancel_reason
            .as_deref(),
        Some(text)
    );
    let act = &f.activity().await[0];
    assert_eq!(act.activity_type, ActivityType::QuestionCancelled);
    crate::assert_stored_eq!(
        serde_json::to_string(&act.payload).unwrap(),
        serde_json::to_string(
            &json!({"questionId": q.id, "reason": "cancelled", "cancelReason": text})
        )
        .unwrap()
    );
    let p = f.ask(json!({"question": "No?"})).await;
    let plain = f
        .svc
        .cancel(&p.id, &f.actor, CancelReason::Cancelled, None)
        .await
        .unwrap();
    assert_eq!(plain.cancel_reason, None);
}

// Ported from services.test.ts "cancel marks cancelled; cancel after answer -> ConflictError"
#[tokio::test]
async fn cancel_marks_cancelled() {
    let f = fx().await;
    let q = f.ask(json!({"question": "Go?"})).await;
    let c = f
        .svc
        .cancel(&q.id, &f.actor, CancelReason::Cancelled, None)
        .await
        .unwrap();
    assert_eq!(
        (c.status, c.answer.clone()),
        (QuestionStatus::Cancelled, None)
    );
    assert!(c.answered_at.is_some());
    let act = &f.activity().await[0];
    assert_eq!(act.activity_type, ActivityType::QuestionCancelled);
    assert_eq!(act.payload["reason"], "cancelled");
    assert!(!act.payload.contains_key("cancelReason"));
    let q2 = f.ask(json!({"question": "Again?"})).await;
    f.tasks()
        .answer_question(&q2.id, ans("ok"), &ui(), false)
        .await
        .unwrap();
    let r = f
        .svc
        .cancel(&q2.id, &ui(), CancelReason::Cancelled, None)
        .await;
    assert_eq!(
        msg(r),
        AwmError::Conflict("Question already answered".into())
    );
}

// Ported from services.test.ts "openQuestions appears in tasks.list, tasks.get, projects.list and register
// claimableTasks" (tasks.get and the question lists; the list / projects / register counts belong to those services).
#[tokio::test]
async fn open_questions_count_and_lists() {
    let f = fx().await;
    let q = f.ask(json!({"question": "a"})).await;
    f.ask(json!({"question": "b"})).await;
    f.tasks()
        .answer_question(&q.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    assert_eq!(f.detail(&f.task_id).await["openQuestions"], 1);
    let texts = |v: Vec<Question>| v.into_iter().map(|q| q.question).collect::<Vec<_>>();
    assert_eq!(
        texts(f.svc.list_for_task(&f.task_id).await.unwrap()),
        ["b", "a"]
    );
    assert_eq!(
        texts(
            f.svc
                .list_for_project(&f.project_id, Some(QuestionStatus::Open))
                .await
                .unwrap()
        ),
        ["b"]
    );
    assert_eq!(
        texts(f.svc.list_for_project(&f.project_id, None).await.unwrap()),
        ["b", "a"]
    );
    assert!(matches!(
        msg(f.svc.list_for_project("nope", None).await),
        AwmError::NotFound(_)
    ));
}

// CONTRACT "Questions", "Task done": closing (and archiving) a task leaves its open questions open and answerable.
#[tokio::test]
async fn task_done_keeps_open_questions() {
    let f = fx().await;
    let q1 = f.ask(json!({"question": "a"})).await;
    let q2 = f.ask(json!({"question": "b"})).await;
    f.clear();
    let update = |v: Value| {
        let (tasks, id, actor) = (f.tasks(), f.task_id.clone(), f.actor.clone());
        async move {
            tasks
                .update(&id, serde_json::from_value(v).unwrap(), &actor)
                .await
                .unwrap()
        }
    };
    let done = update(json!({"status": "done"})).await;
    assert_eq!(done.task.open_questions, 2);
    let waiting = async || -> Vec<String> {
        let items = f.svc.waiting(&VisibleProjects::All).await.unwrap();
        items.into_iter().map(|i| i.id).collect()
    };
    assert_eq!(waiting().await, [q1.id.as_str(), q2.id.as_str()]);
    assert!(
        f.activity()
            .await
            .iter()
            .all(|a| a.activity_type != ActivityType::QuestionCancelled)
    );
    let again = f
        .svc
        .ask(&f.task_id, ask_input(json!({"question": "a"})), &f.actor)
        .await;
    assert_eq!(msg(again), AwmError::Conflict("Task is done".into()));

    update(json!({"archived": true})).await;
    assert_eq!(waiting().await, [q1.id.as_str(), q2.id.as_str()]);
    f.tasks()
        .answer_question(&q1.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    // The asking agent still gets the answer; the task stays done.
    let agent = f.actor.agent_id.as_deref().unwrap();
    let got = f.svc.list_answered_by(agent, None).await.unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].id, q1.id);
    f.svc
        .cancel(&q2.id, &f.actor, CancelReason::Cancelled, Some("moot"))
        .await
        .unwrap();
    assert!(waiting().await.is_empty());
    assert_eq!(f.detail(&f.task_id).await["status"], "done");
}

// Ported from services.test.ts "deleting the task keeps its questions (hidden) and emits question.changed for open ones"
#[tokio::test]
async fn deleting_the_task_hides_its_questions() {
    let f = fx().await;
    let q = f.ask(json!({"question": "a"})).await;
    f.clear();
    f.tasks().delete(&f.task_id, &ui()).await.unwrap();
    assert_eq!(
        f.svc.get(&q.id).await.unwrap().unwrap().status,
        QuestionStatus::Open
    );
    assert!(f.has(&f.changed(&q.id)));
    assert!(
        f.svc
            .list_for_project(&f.project_id, None)
            .await
            .unwrap()
            .is_empty()
    );
    let deleted = format!(
        "Task not found: {} (deleted; restore_task to undo)",
        f.task_id
    );
    assert_eq!(
        msg(f
            .tasks()
            .answer_question(&q.id, ans("x"), &ui(), false)
            .await),
        AwmError::NotFound(deleted.clone())
    );
    assert_eq!(
        msg(f
            .svc
            .cancel(&q.id, &ui(), CancelReason::Cancelled, None)
            .await),
        AwmError::NotFound(deleted.clone())
    );
    let r = f
        .svc
        .ask(&f.task_id, ask_input(json!({"question": "b"})), &f.actor)
        .await;
    assert_eq!(msg(r), AwmError::NotFound(deleted));
    f.tasks().restore(&f.task_id, &ui()).await.unwrap();
    let ids: Vec<_> = f
        .svc
        .list_for_project(&f.project_id, None)
        .await
        .unwrap()
        .into_iter()
        .map(|q| q.id)
        .collect();
    assert_eq!(ids, [q.id.as_str()]);
    assert_eq!(
        f.tasks()
            .answer_question(&q.id, ans("x"), &ui(), false)
            .await
            .unwrap()
            .status,
        QuestionStatus::Answered
    );
}

// The public replacement of the tasks stand-in `emit_open_questions`.
#[tokio::test]
async fn emit_open_for_task_queues_question_changed_for_open_ones() {
    let f = fx().await;
    let q1 = f.ask(json!({"question": "a"})).await;
    let q2 = f.ask(json!({"question": "b"})).await;
    f.tasks()
        .answer_question(&q1.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    f.clear();
    let (svc, tid, pid) = (f.svc.clone(), f.task_id.clone(), f.project_id.clone());
    f.ctx
        .mutate(|tx| Box::pin(async move { svc.emit_open_for_task(tx, &tid, &pid).await }))
        .await
        .unwrap();
    assert_eq!(*f.events.lock().unwrap(), [f.changed(&q2.id)]);
}

// Ported from services.test.ts "a trashed subtask keeps the question link; asking about it fails" (the subtask is
// trashed with raw SQL until the subtasks service is ported).
#[tokio::test]
async fn a_trashed_subtask_keeps_the_link() {
    let f = fx().await;
    let q = f
        .ask(json!({"question": "a", "subtaskId": f.subtask_id}))
        .await;
    f.sql(&format!(
        "UPDATE subtasks SET deleted_at = 'x' WHERE id = '{}'",
        f.subtask_id
    ))
    .await;
    let got = f.svc.get(&q.id).await.unwrap().unwrap();
    assert_eq!(
        (got.status, got.subtask_id.as_deref()),
        (QuestionStatus::Open, Some(f.subtask_id.as_str()))
    );
    let r = f
        .svc
        .ask(
            &f.task_id,
            ask_input(json!({"question": "b", "subtaskId": f.subtask_id})),
            &f.actor,
        )
        .await;
    assert_eq!(
        msg(r),
        AwmError::NotFound(format!(
            "Subtask not found: {} (deleted; restore_task with subtaskId to undo)",
            f.subtask_id
        ))
    );
}

// Ported from services.test.ts "waitForAnswer resolves immediately for answered/cancelled questions and polls with timeout 0"
#[tokio::test]
async fn wait_resolves_immediately() {
    let f = fx().await;
    let q = f.ask(json!({"question": "a"})).await;
    let r = f.wait(&q.id, 0).await.unwrap();
    assert!(r.timed_out);
    assert_eq!(r.question.status, QuestionStatus::Open);
    f.tasks()
        .answer_question(&q.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    let r = f.wait(&q.id, 60_000).await.unwrap();
    assert!(!r.timed_out);
    assert_eq!(r.question.answer.as_deref(), Some("x"));
    let q2 = f.ask(json!({"question": "b"})).await;
    f.svc
        .cancel(&q2.id, &ui(), CancelReason::Cancelled, None)
        .await
        .unwrap();
    assert_eq!(
        f.wait(&q2.id, 60_000).await.unwrap().question.status,
        QuestionStatus::Cancelled
    );
    assert!(matches!(
        f.wait("nope", 1000).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "waitForAnswer resolves on answer, times out with timedOut=true and unsubscribes"
#[tokio::test]
async fn wait_resolves_on_answer_times_out_and_unsubscribes() {
    let f = fx().await;
    let baseline = f.ctx.bus.listener_count();
    let q = f.ask(json!({"question": "a"})).await;
    let (svc, id) = (f.svc.clone(), q.id.clone());
    let pending_wait = tokio::spawn(async move {
        svc.wait_for_answer(
            &id,
            Duration::from_secs(10),
            pending(),
            WAIT_FOR_ANSWER_POLL,
        )
        .await
    });
    while f.ctx.bus.listener_count() == baseline {
        tokio::task::yield_now().await;
    }
    assert_eq!(f.ctx.bus.listener_count(), baseline + 1);
    f.tasks()
        .answer_question(&q.id, ans("go"), &ui(), false)
        .await
        .unwrap();
    let r = pending_wait.await.unwrap().unwrap();
    assert!(!r.timed_out);
    assert_eq!(r.question.answer.as_deref(), Some("go"));
    assert_eq!(f.ctx.bus.listener_count(), baseline);

    let q2 = f.ask(json!({"question": "b"})).await;
    let (svc, id) = (f.svc.clone(), q2.id.clone());
    let slow = tokio::spawn(async move {
        svc.wait_for_answer(
            &id,
            Duration::from_millis(300),
            pending(),
            WAIT_FOR_ANSWER_POLL,
        )
        .await
    });
    // Events for other questions do not resolve the wait.
    let c = f.ask(json!({"question": "c"})).await;
    f.svc
        .cancel(&c.id, &ui(), CancelReason::Cancelled, None)
        .await
        .unwrap();
    let r = slow.await.unwrap().unwrap();
    assert!(r.timed_out);
    assert_eq!(
        (r.question.id.as_str(), r.question.status),
        (q2.id.as_str(), QuestionStatus::Open)
    );
    assert_eq!(f.ctx.bus.listener_count(), baseline);

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let (svc, id) = (f.svc.clone(), q2.id.clone());
    let aborted = tokio::spawn(async move {
        let abort = async {
            let _ = rx.await;
        };
        svc.wait_for_answer(&id, Duration::from_secs(60), abort, WAIT_FOR_ANSWER_POLL)
            .await
    });
    tx.send(()).unwrap();
    assert!(aborted.await.unwrap().unwrap().timed_out);
    assert_eq!(f.ctx.bus.listener_count(), baseline);
}

// Ported from services.test.ts "waitForAnswer polls the row, so an answer written by another process (no bus event) wakes it"
#[tokio::test]
async fn wait_polls_the_row() {
    let f = fx().await;
    let baseline = f.ctx.bus.listener_count();
    let q = f.ask(json!({"question": "a"})).await;
    let (svc, id) = (f.svc.clone(), q.id.clone());
    let pending_wait = tokio::spawn(async move {
        svc.wait_for_answer(
            &id,
            Duration::from_secs(60),
            pending(),
            Duration::from_millis(50),
        )
        .await
    });
    // The other blue/green instance answers on the shared DB file: no event on this process's bus.
    f.sql(&format!(
        "UPDATE questions SET status = 'answered', answer = 'go' WHERE id = '{}'",
        q.id
    ))
    .await;
    let r = tokio::time::timeout(Duration::from_secs(5), pending_wait)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!r.timed_out);
    assert_eq!(r.question.answer.as_deref(), Some("go"));
    assert_eq!(f.ctx.bus.listener_count(), baseline);
}

// Ported from services.test.ts "waitForAnswer rejects with NotFoundError when the task is deleted while waiting"
#[tokio::test]
async fn wait_rejects_when_the_task_is_deleted() {
    let f = fx().await;
    let baseline = f.ctx.bus.listener_count();
    let q = f.ask(json!({"question": "a"})).await;
    let (svc, id) = (f.svc.clone(), q.id.clone());
    let pending_wait = tokio::spawn(async move {
        svc.wait_for_answer(
            &id,
            Duration::from_secs(10),
            pending(),
            WAIT_FOR_ANSWER_POLL,
        )
        .await
    });
    while f.ctx.bus.listener_count() == baseline {
        tokio::task::yield_now().await;
    }
    f.tasks().delete(&f.task_id, &ui()).await.unwrap();
    let err = pending_wait.await.unwrap().unwrap_err();
    assert_eq!(
        err,
        AwmError::NotFound(format!(
            "Task not found: {} (deleted; restore_task to undo)",
            f.task_id
        ))
    );
    assert_eq!(f.ctx.bus.listener_count(), baseline);
}

// Closing the task does not end a wait: the later answer does.
#[tokio::test]
async fn wait_outlives_task_done() {
    let f = fx().await;
    let baseline = f.ctx.bus.listener_count();
    let q = f.ask(json!({"question": "a"})).await;
    let (svc, id) = (f.svc.clone(), q.id.clone());
    let pending_wait = tokio::spawn(async move {
        svc.wait_for_answer(
            &id,
            Duration::from_secs(10),
            pending(),
            WAIT_FOR_ANSWER_POLL,
        )
        .await
    });
    while f.ctx.bus.listener_count() == baseline {
        tokio::task::yield_now().await;
    }
    f.tasks()
        .update(
            &f.task_id,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    f.tasks()
        .answer_question(&q.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    let r = pending_wait.await.unwrap().unwrap();
    assert!(!r.timed_out);
    assert_eq!(r.question.status, QuestionStatus::Answered);
}

// Ported from users.test.ts "activity, note entries, messages and answers of a human carry the user; agent writes do
// not" (the question part).
#[tokio::test]
async fn to_user_and_the_answering_user() {
    let f = fx().await;
    let user = f
        .services
        .get::<UsersService>()
        .create(serde_json::from_value(json!({"name": "Ola"})).unwrap())
        .await
        .unwrap()
        .user;
    let q = f.ask(json!({"question": "Which?", "toUser": "ola"})).await;
    assert_eq!(q.to_user_id.as_deref(), Some(user.id.as_str()));
    assert_eq!(q.to_user_name.as_deref(), Some("Ola"));
    assert_eq!(q.answered_by_user_id, None);
    let acts = f.activity().await;
    crate::assert_stored_eq!(
        serde_json::to_string(&acts[0].payload).unwrap(),
        serde_json::to_string(&json!({
            "questionId": q.id, "question": "Which?", "options": null, "toUserId": user.id, "toUserName": "Ola"
        }))
        .unwrap()
    );
    let r = f
        .svc
        .ask(
            &f.task_id,
            ask_input(json!({"question": "x", "toUser": "nobody"})),
            &f.actor,
        )
        .await;
    assert!(msg(r).to_string().contains("active users: Ola"));
    let ola = RequestUser {
        id: user.id.clone(),
        name: "Ola".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let answered = run_as_user(
        Some(ola),
        f.tasks().answer_question(&q.id, ans("A"), &ui(), false),
    )
    .await
    .unwrap();
    assert_eq!(answered.answered_by_agent_id, None);
    assert_eq!(
        answered.answered_by_user_id.as_deref(),
        Some(user.id.as_str())
    );
    assert_eq!(answered.answered_by_user_name.as_deref(), Some("Ola"));
    let row = f.activity().await;
    let a = row
        .iter()
        .find(|a| a.activity_type == ActivityType::QuestionAnswered)
        .unwrap();
    assert_eq!(a.user_name.as_deref(), Some("Ola"));
}

// Ported from questions-across.test.ts "lists questions of all projects with projectName, filtered by status, newest
// first, bounded by limit" and "leaves out questions of deleted tasks" (the service part).
#[tokio::test]
async fn list_across_projects() {
    let f = fx().await;
    let projects = f.services.get::<ProjectsService>();
    let mk = |name: &str| serde_json::from_value(json!({ "name": name })).unwrap();
    let a = projects.create(mk("alpha"), &ui()).await.unwrap();
    let b = projects.create(mk("beta"), &ui()).await.unwrap();
    let task = |pid: &str, title: &str| {
        let (tasks, pid, title) = (f.tasks(), pid.to_string(), title.to_string());
        async move {
            let v = json!({"projectId": pid, "title": title});
            tasks
                .create(
                    serde_json::from_value(v).unwrap(),
                    &ui(),
                    CreateOpts::default(),
                )
                .await
                .unwrap()
        }
    };
    let ta = task(&a.id, "ta").await;
    let tb = task(&b.id, "tb").await;
    let ask = |tid: String, text: &str| {
        let (svc, input) = (f.svc.clone(), ask_input(json!({ "question": text })));
        async move { svc.ask(&tid, input, &ui()).await.unwrap().question }
    };
    let q1 = ask(ta.task.id.clone(), "one").await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let q2 = ask(tb.task.id.clone(), "two").await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let q3 = ask(tb.task.id.clone(), "three").await;
    f.tasks()
        .answer_question(&q3.id, ans("yes"), &ui(), false)
        .await
        .unwrap();

    let all = VisibleProjects::All;
    let open = f
        .svc
        .list_across(AllQuestionsStatus::Open, 100, &all)
        .await
        .unwrap();
    let ids =
        |v: &[QuestionWithProject]| v.iter().map(|q| q.question.id.clone()).collect::<Vec<_>>();
    assert_eq!(ids(&open), [q2.id.clone(), q1.id.clone()]);
    assert_eq!(
        open.iter()
            .map(|q| q.project_name.as_str())
            .collect::<Vec<_>>(),
        ["beta", "alpha"]
    );
    assert_eq!(
        open.iter()
            .map(|q| q.task_title.as_str())
            .collect::<Vec<_>>(),
        ["tb", "ta"]
    );
    assert_eq!(open[0].task_key, tb.task.key);
    assert_eq!(open[1].task_key, ta.task.key);
    let answered = f
        .svc
        .list_across(AllQuestionsStatus::Answered, 100, &all)
        .await
        .unwrap();
    assert_eq!(ids(&answered), [q3.id.as_str()]);
    let limited = f
        .svc
        .list_across(AllQuestionsStatus::Open, 1, &all)
        .await
        .unwrap();
    assert_eq!(ids(&limited), [q2.id.as_str()]);
    let only_a = VisibleProjects::Some([a.id.clone()].into_iter().collect());
    assert_eq!(
        ids(&f
            .svc
            .list_across(AllQuestionsStatus::Open, 100, &only_a)
            .await
            .unwrap()),
        [q1.id.as_str()]
    );
    let none = VisibleProjects::Some(Default::default());
    assert!(
        f.svc
            .list_across(AllQuestionsStatus::Open, 100, &none)
            .await
            .unwrap()
            .is_empty()
    );

    f.tasks().delete(&tb.task.id, &ui()).await.unwrap();
    assert_eq!(
        ids(&f
            .svc
            .list_across(AllQuestionsStatus::Open, 100, &all)
            .await
            .unwrap()),
        [q1.id.as_str()]
    );
}

// `listAnsweredBy`: oldest answer first, `since` exclusive, deleted tasks left out.
#[tokio::test]
async fn list_answered_by() {
    let f = fx().await;
    let agent = f.actor.agent_id.clone().unwrap();
    let q1 = f.ask(json!({"question": "a"})).await;
    let q2 = f.ask(json!({"question": "b"})).await;
    f.ask(json!({"question": "c"})).await;
    let a2 = f
        .tasks()
        .answer_question(&q2.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    f.tasks()
        .answer_question(&q1.id, ans("y"), &ui(), false)
        .await
        .unwrap();
    let ids = |v: Vec<Question>| v.into_iter().map(|q| q.id).collect::<Vec<_>>();
    assert_eq!(
        ids(f.svc.list_answered_by(&agent, None).await.unwrap()),
        [q2.id.clone(), q1.id.clone()]
    );
    let since = a2.answered_at.unwrap();
    assert_eq!(
        ids(f.svc.list_answered_by(&agent, Some(&since)).await.unwrap()),
        [q1.id.as_str()]
    );
    f.tasks().delete(&f.task_id, &ui()).await.unwrap();
    assert!(
        f.svc
            .list_answered_by(&agent, None)
            .await
            .unwrap()
            .is_empty()
    );
}

// A subagent's answers reach every agent above it, not its siblings or the subagent's children's peers.
#[tokio::test]
async fn list_answered_by_includes_subagents() {
    let f = fx().await;
    let parent = f.actor.agent_id.clone().unwrap();
    let register = async |name: &str, under: &str| {
        let input = json!({"name": name, "project": "demo", "parentAgentId": under});
        f.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(input).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
            .id
    };
    let child = register("child", &parent).await;
    let grandchild = register("grandchild", &child).await;
    let q = f
        .svc
        .ask(
            &f.task_id,
            ask_input(json!({"question": "deep"})),
            &Actor::agent(grandchild.clone()),
        )
        .await
        .unwrap()
        .question;
    f.tasks()
        .answer_question(&q.id, ans("x"), &ui(), false)
        .await
        .unwrap();
    for (agent, found) in [(&parent, 1), (&child, 1), (&grandchild, 1)] {
        assert_eq!(
            f.svc.list_answered_by(agent, None).await.unwrap().len(),
            found
        );
    }
    let sibling = register("sibling", &parent).await;
    assert!(
        f.svc
            .list_answered_by(&sibling, None)
            .await
            .unwrap()
            .is_empty()
    );
}

// --- owner away (CONTRACT "Owner away")

impl Fx {
    async fn away(&self, v: Value) {
        self.services
            .get::<ProjectsService>()
            .update(
                &self.project_id,
                serde_json::from_value(json!({ "ownerAway": v })).unwrap(),
                &ui(),
                Default::default(),
            )
            .await
            .unwrap();
    }

    async fn ask_away(&self, v: Value) -> AskResult {
        self.svc
            .ask(&self.task_id, ask_input(v), &self.actor)
            .await
            .unwrap()
    }

    async fn answer(&self, id: &str, a: &str) -> Question {
        self.tasks()
            .answer_question(id, ans(a), &ui(), false)
            .await
            .unwrap()
    }
}

fn decision() -> Value {
    json!({"question": "Which DB?", "options": ["sqlite", "pg"], "kind": "decision", "recommended": "sqlite",
        "ifNoAnswer": " start with sqlite "})
}

/// The same decision about something else (a repeat of one text is a duplicate).
fn decision_about(question: &str) -> Value {
    let mut v = decision();
    v["question"] = json!(question);
    v
}

#[tokio::test]
async fn away_answers_with_the_recommended_option() {
    let f = fx().await;
    // Present: an ordinary open question that carries the advice.
    let r = f.ask_away(decision()).await;
    assert!(!r.away);
    assert_eq!(
        (r.question.status, r.question.provisional),
        (QuestionStatus::Open, None)
    );
    assert_eq!(r.question.recommended.as_deref(), Some("sqlite"));
    assert_eq!(
        r.question.if_no_answer.as_deref(),
        Some("start with sqlite")
    );

    f.away(json!({"until": null})).await;
    f.clear();
    let r = f.ask_away(decision_about("Which cache?")).await;
    let q = r.question;
    assert!(r.away);
    assert_eq!(q.status, QuestionStatus::Answered);
    assert_eq!(q.answer.as_deref(), Some("sqlite"));
    assert_eq!(q.provisional, Some(QuestionProvisional::Pending));
    assert_eq!(q.answered_at, None);
    // Still one open question (the first), the wait ends at once, and the asker gets no "answer" yet.
    assert_eq!(f.detail(&f.task_id).await["openQuestions"], 1);
    let w = f.wait(&q.id, 5_000).await.unwrap();
    assert!(!w.timed_out);
    let answers = |s: Option<&'static str>| {
        let (svc, a) = (f.svc.clone(), f.actor.agent_id.clone().unwrap());
        async move { svc.list_answered_by(&a, s).await.unwrap() }
    };
    assert!(answers(None).await.is_empty());
    // Activity says so, and the hint keeps notifications quiet.
    let act = f.activity().await;
    let p = &act[0].payload;
    assert_eq!(
        (&p["provisional"], &p["recommended"], &p["ifNoAnswer"]),
        (&json!(true), &json!("sqlite"), &json!("start with sqlite"))
    );
    let hints: Vec<_> = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| e.activity.clone())
        .map(|h| h.provisional)
        .collect();
    assert_eq!(hints, [Some(true)]);

    let across = |s| {
        let svc = f.svc.clone();
        async move {
            let rows = svc.list_across(s, 100, &VisibleProjects::All).await;
            rows.unwrap()
                .into_iter()
                .map(|r| r.question.id)
                .collect::<Vec<_>>()
        }
    };
    assert_eq!(
        across(AllQuestionsStatus::Provisional).await,
        std::slice::from_ref(&q.id)
    );
    f.answer(&q.id, "sqlite").await;
    assert!(across(AllQuestionsStatus::Provisional).await.is_empty());
    assert_eq!(answers(None).await.len(), 1);
}

#[tokio::test]
async fn away_does_not_proceed_without_an_explicit_kind_and_advice() {
    let f = fx().await;
    f.away(json!({"until": "2999-01-01T00:00:00Z"})).await;
    let without = |key: &str| {
        let mut v = decision();
        v.as_object_mut().unwrap().remove(key);
        v
    };
    let with_kind = |k: &str| {
        let mut v = decision();
        v["kind"] = json!(k);
        v
    };
    let mut n = 0;
    for v in [
        without("kind"),
        without("recommended"),
        with_kind("approval"),
        with_kind("blocker"),
    ] {
        let mut v = v;
        v["question"] = json!(format!("q{n}"));
        let r = f.ask_away(v.clone()).await;
        assert!(r.away);
        assert_eq!(r.question.status, QuestionStatus::Open, "{v}");
        n += 1;
    }
    assert_eq!(n, 4);
    f.ask_away(without("kind")).await;
    let mut sixth = without("kind");
    sixth["question"] = json!("One more?");
    // Five open: the limit holds for open questions, not for ones that proceed.
    let r = f.svc.ask(&f.task_id, ask_input(sixth), &f.actor).await;
    assert!(matches!(r, Err(AwmError::Conflict(_))));
    let mut info = with_kind("info");
    info["question"] = json!("Which region?");
    let r = f.ask_away(info).await;
    assert_eq!(r.question.provisional, Some(QuestionProvisional::Pending));

    // An expired setting means nothing.
    f.away(json!({"until": "2020-01-01T00:00:00Z"})).await;
    f.sql("DELETE FROM questions").await;
    let r = f.ask_away(decision()).await;
    assert_eq!((r.away, r.question.status), (false, QuestionStatus::Open));
}

#[tokio::test]
async fn confirming_a_provisional_decision_changes_nothing_on_the_task() {
    let f = fx().await;
    f.away(json!({"until": null})).await;
    let q1 = f.ask_away(decision()).await.question;
    let q2 = f.ask_away(decision_about("Which queue?")).await.question;
    let r = f
        .svc
        .cancel(&q1.id, &ui(), CancelReason::Cancelled, None)
        .await;
    assert_eq!(
        msg(r),
        AwmError::Conflict("Question already answered".into())
    );
    // It survives the task becoming done.
    f.tasks()
        .update(
            &f.task_id,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    let a = f.answer(&q1.id, "sqlite").await;
    assert_eq!(a.provisional, Some(QuestionProvisional::Confirmed));
    assert!(a.answered_at.is_some());
    let act = &f.activity().await[0];
    assert_eq!(act.payload["provisional"], "confirmed");
    let a = f.answer(&q2.id, "sqlite\n\nfine for now").await;
    assert_eq!(a.provisional, Some(QuestionProvisional::Confirmed));
    assert_eq!(a.answer.as_deref(), Some("sqlite\n\nfine for now"));
    let r = f
        .tasks()
        .answer_question(&q1.id, ans("pg"), &ui(), false)
        .await;
    assert_eq!(
        msg(r),
        AwmError::Conflict("Question already answered".into())
    );
    let t = f.detail(&f.task_id).await;
    assert_eq!(t["status"], "done");
    assert_eq!(t["subtasks"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn only_a_human_settles_a_provisional_decision() {
    let f = fx().await;
    f.away(json!({"until": null})).await;
    let q = f.ask_away(decision()).await.question;
    // The asking agent, another agent, and a request naming an unknown agent (the UI actor plus the flag).
    for (actor, agent_request) in [
        (f.actor.clone(), false),
        (Actor::agent("someone-else"), false),
        (ui(), true),
    ] {
        for a in ["sqlite", "pg"] {
            let r = f
                .tasks()
                .answer_question(&q.id, ans(a), &actor, agent_request)
                .await;
            assert_eq!(msg(r), AwmError::Forbidden(PROVISIONAL_FORBIDDEN.into()));
        }
    }
    let r = f
        .svc
        .cancel(&q.id, &f.actor, CancelReason::Cancelled, None)
        .await;
    assert!(matches!(msg(r), AwmError::Conflict(_)));
    assert_eq!(f.svc.must_get(&q.id).await.unwrap(), q);
    // An ordinary open question keeps its rule: an agent may answer it.
    f.away(Value::Null).await;
    let open = f.ask_away(decision()).await.question;
    let r = f
        .tasks()
        .answer_question(&open.id, ans("pg"), &f.actor, false)
        .await;
    assert_eq!(r.unwrap().provisional, None);
}

#[tokio::test]
async fn overturning_puts_the_work_back_on_the_task() {
    let f = fx().await;
    f.away(json!({"until": null})).await;
    let q1 = f.ask_away(decision()).await.question;
    let q2 = f.ask_away(decision_about("Which queue?")).await.question;
    f.clear();
    // "sqlite3" is another answer, not the recommended option with a note.
    let a = f.answer(&q1.id, "sqlite3").await;
    assert_eq!(a.provisional, Some(QuestionProvisional::Overturned));
    let t = f.detail(&f.task_id).await;
    assert_eq!(t["status"], "in_progress");
    let sub = &t["subtasks"][1];
    assert_eq!(
        sub["title"],
        "Owner overturned: do \"sqlite3\" instead of \"sqlite\""
    );
    assert_eq!(sub["status"], "todo");
    let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, f.project_id.clone());
    e.task_id = Some(f.task_id.clone());
    e.subtask_id = Some(sub["id"].as_str().unwrap().into());
    assert!(f.has(&e));

    // An archived done task comes back as todo.
    f.tasks()
        .update(
            &f.task_id,
            serde_json::from_value(json!({"status": "done", "archived": true})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    f.answer(&q2.id, &format!("pg\n\n{}", "x".repeat(300)))
        .await;
    let t = f.detail(&f.task_id).await;
    assert_eq!(
        (&t["status"], &t["archivedAt"]),
        (&json!("todo"), &Value::Null)
    );
    let sub = &t["subtasks"][2];
    assert!(sub["title"].as_str().unwrap().chars().count() <= 300);
    assert!(!sub["title"].as_str().unwrap().contains('\n'));
    let notes = sub["notes"].as_str().unwrap();
    assert!(notes.contains(&q2.id) && notes.contains(&"x".repeat(300)));
}

// Owner inbox (CONTRACT "Owner inbox"): `GET /api/waiting`, the `ownerAction` flag and `waitingCount`.
#[tokio::test]
async fn waiting_lists_open_questions_and_owner_tasks() {
    let f = fx().await;
    let update = |id: String, v: Value| {
        let tasks = f.tasks();
        async move {
            tasks
                .update(&id, serde_json::from_value(v).unwrap(), &ui())
                .await
                .unwrap()
        }
    };
    let id = |v: &Value| v["id"].as_str().unwrap().to_string();

    let owner = f
        .create(json!({"title": "buy a domain", "ownerAction": true}))
        .await;
    assert_eq!(owner["ownerAction"], true);
    let owner = id(&owner);
    let dep = id(&f
        .create(json!({"title": "deploy", "blockedBy": [owner]}))
        .await);
    let dep_done = id(&f
        .create(json!({"title": "old", "blockedBy": [owner]}))
        .await);
    update(dep_done, json!({"status": "done"})).await;
    let gone = id(&f.create(json!({"title": "g", "ownerAction": true})).await);
    update(gone.clone(), json!({"status": "done"})).await;
    let shelved = id(&f.create(json!({"title": "a", "ownerAction": true})).await);
    update(shelved.clone(), json!({"status": "done"})).await;
    update(shelved, json!({"archived": true})).await;
    let q = f.ask(json!({"question": "which?"})).await;
    let answered = f.ask(json!({"question": "old"})).await;
    f.answer(&answered.id, "x").await;
    // Fixed ages: the question is the oldest.
    f.sql("UPDATE questions SET created_at = '2026-01-01T00:00:00.000Z'")
        .await;

    let items = f.svc.waiting(&VisibleProjects::All).await.unwrap();
    let got: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(got, [q.id.as_str(), owner.as_str()]);
    let v = serde_json::to_value(&items).unwrap();
    assert_eq!(v[0]["kind"], "question");
    assert_eq!(v[0]["question"]["question"], "which?");
    assert_eq!(v[0]["blocks"], json!([]));
    assert_eq!(v[1]["kind"], "task");
    assert_eq!(v[1]["question"], Value::Null);
    assert_eq!(v[1]["taskId"], json!(owner));
    assert_eq!(v[1]["taskTitle"], "buy a domain");
    assert_eq!(v[1]["projectName"], "demo");
    assert_eq!(v[1]["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(v[1]["blocks"][0]["id"], json!(dep));

    let count = async || f.services.get::<ProjectsService>().list().await.unwrap()[0].waiting_count;
    assert_eq!(count().await, Some(2));

    let none = VisibleProjects::Some(Default::default());
    assert!(f.svc.waiting(&none).await.unwrap().is_empty());
    let other = VisibleProjects::Some(["other".to_string()].into_iter().collect());
    assert!(f.svc.waiting(&other).await.unwrap().is_empty());

    let off = update(owner.clone(), json!({"ownerAction": false})).await;
    assert!(!off.task.owner_action);
    assert_eq!(count().await, Some(1));
    let last = f
        .services
        .get::<ActivityService>()
        .list_for_task(&owner, 1, None)
        .await
        .unwrap();
    assert_eq!(last[0].payload["changed"], json!(["ownerAction"]));
}

#[tokio::test]
async fn waiting_lists_handoff_owner_actions_of_done_tasks() {
    if crate::on_pg() {
        return; // SQLite-only: stores invalid JSON, which jsonb refuses.
    }
    let f = fx().await;
    let update = |id: String, v: Value| {
        let tasks = f.tasks();
        async move {
            tasks
                .update(&id, serde_json::from_value(v).unwrap(), &ui())
                .await
                .unwrap()
        }
    };
    let task = f.create(json!({"title": "ship"})).await;
    let task = task["id"].as_str().unwrap().to_string();
    let actions = json!({"changed": "c", "ownerActions": [{"text": "buy"}, {"text": "sign"}]});
    update(task.clone(), json!({"status": "done", "summary": actions})).await;
    // A summary that is not JSON must not break the list.
    let broken = f.create(json!({"title": "b"})).await;
    f.sql(&format!(
        "UPDATE tasks SET status = 'done', summary = 'nope' WHERE id = '{}'",
        broken["id"].as_str().unwrap()
    ))
    .await;

    let count = async || f.services.get::<ProjectsService>().list().await.unwrap()[0].waiting_count;
    let items = f.svc.waiting(&VisibleProjects::All).await.unwrap();
    let v = serde_json::to_value(&items).unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(v[0]["kind"], "handoff");
    assert_eq!(v[0]["id"], json!(format!("{task}:0")));
    assert_eq!(v[0]["taskId"], json!(task));
    assert_eq!(v[0]["taskTitle"], "ship");
    assert_eq!(v[0]["text"], "buy");
    assert_eq!(v[1]["text"], "sign");
    assert_eq!(count().await, Some(2));
    let other = VisibleProjects::Some(["other".to_string()].into_iter().collect());
    assert!(f.svc.waiting(&other).await.unwrap().is_empty());

    // Replaced without one action, then archived.
    let one = json!({"changed": "c", "ownerActions": [{"text": "sign"}]});
    update(task.clone(), json!({"summary": one})).await;
    assert_eq!(count().await, Some(1));
    update(task, json!({"archived": true})).await;
    assert_eq!(count().await, Some(0));
    assert!(
        f.svc
            .waiting(&VisibleProjects::All)
            .await
            .unwrap()
            .is_empty()
    );
}

// --- duplicate questions (CONTRACT "Duplicate questions")

#[tokio::test]
async fn a_repeated_question_returns_the_open_one_and_writes_nothing() {
    let f = fx().await;
    let first = f
        .ask(json!({"question": "Delete the `users` table?", "options": ["yes", "no"]}))
        .await;
    let rows = f.activity().await.len();
    f.clear();
    // A child asking again, with the step named and other case, spacing and punctuation.
    let input = json!({"question": "delete  the users table", "subtaskId": f.subtask_id});
    let r = f
        .svc
        .ask(&f.task_id, ask_input(input), &f.actor)
        .await
        .unwrap();
    assert!(r.duplicate);
    assert_eq!(r.question.id, first.id);
    assert_eq!(f.activity().await.len(), rows);
    assert!(!f.events.lock().unwrap().iter().any(|e| {
        matches!(
            e.r#type,
            ServerEventType::QuestionChanged | ServerEventType::ActivityAdded
        )
    }));
    // At the limit a repeat still finds its question.
    for i in 0..MAX_OPEN_QUESTIONS_PER_TASK - 1 {
        f.ask(json!({"question": format!("q{i}")})).await;
    }
    assert_eq!(
        f.ask(json!({"question": "Delete the users table?"}))
            .await
            .id,
        first.id
    );
}

#[tokio::test]
async fn different_questions_are_not_duplicates() {
    let f = fx().await;
    for (a, b) in [
        ("delete table users?", "delete table orders?"),
        ("Merge PR #12?", "Merge PR #13?"),
        ("Use port 4000?", "Use port 4001?"),
        ("Should I deploy now?", "Should I not deploy now?"),
        ("Move it from staging?", "Move it to staging?"),
        ("Set x > 5?", "Set x < 5?"),
    ] {
        let q = f.ask(json!({"question": a})).await;
        let p = f.ask(json!({"question": b})).await;
        assert_ne!(q.id, p.id, "{a} / {b}");
        for id in [q.id, p.id] {
            f.svc
                .cancel(&id, &f.actor, CancelReason::Cancelled, None)
                .await
                .unwrap();
        }
    }
    let q = f
        .ask(json!({"question": "Which?", "options": ["a", "b"]}))
        .await;
    let p = f
        .ask(json!({"question": "Which?", "options": ["c", "d"]}))
        .await;
    assert_ne!(q.id, p.id);
    // A cancelled question is not repeated: asking again opens a new one.
    f.svc
        .cancel(&q.id, &f.actor, CancelReason::Cancelled, None)
        .await
        .unwrap();
    let again = f
        .ask(json!({"question": "Which?", "options": ["a", "b"]}))
        .await;
    assert_ne!(again.id, q.id);
}

#[tokio::test]
async fn concurrent_asks_create_one_question() {
    let f = fx().await;
    let ask = || {
        f.svc
            .ask(&f.task_id, ask_input(json!({"question": "Go?"})), &f.actor)
    };
    let (a, b) = tokio::join!(ask(), ask());
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.question.id, b.question.id);
    assert!(a.duplicate != b.duplicate);
}

#[tokio::test]
async fn a_repeated_provisional_decision_is_returned_while_it_would_proceed_again() {
    let f = fx().await;
    f.away(json!({"until": null})).await;
    let first = f.ask_away(decision()).await.question;
    let r = f.ask_away(decision()).await;
    assert!(r.duplicate);
    assert_eq!(r.question.id, first.id);
    // Other advice is another decision.
    let mut other = decision();
    other["recommended"] = other["options"][1].clone();
    assert!(!f.ask_away(other).await.duplicate);
    // With the owner back the same ask waits for an answer of its own.
    f.away(Value::Null).await;
    let open = f.ask_away(decision()).await;
    assert!(!open.duplicate);
    assert_eq!(open.question.status, QuestionStatus::Open);
}
