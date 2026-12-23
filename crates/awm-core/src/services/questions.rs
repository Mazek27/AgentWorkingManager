//! Human-in-the-loop questions (`services/questions.ts`, CONTRACT "Questions"). Asking never changes the task's
//! status; a task with `openQuestions > 0` needs human input. Writes record `question.*` activity and emit
//! `question.changed` (with `questionId`) plus `task.changed` (the task's openQuestions count changed).
//!
//! STAND-INs: the question reads of `task-queries.ts` (`queryQuestions`, `questionsOf`, `taskKeySql`) live in
//! `awm_db::repo::questions` (task_queries, AWM-728); `users.resolveActive` runs on the transaction's connection here
//! (`resolve_active_in`), because `UsersService::resolve_active` reads through the pool.

use super::access::VisibleProjects;
use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::decisions::live_grant_in;
use super::projects::{ProjectsService, owner_away_active};
use super::request_user::current_user;
use super::task_events::emit_task_changed;
use super::task_queries::task_ref;
use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::questions::{self as repo, Filter, QuestionView};
use awm_db::rows::QuestionsRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    ActivityType, MAX_OPEN_QUESTIONS_PER_TASK, Question, QuestionKind, QuestionProvisional,
    QuestionStatus, TaskRef,
};
use awm_shared::model_b::Decision;
use awm_shared::model_c::{
    AGENT_ANSWERS_LIMIT, AllQuestionsStatus, AskHumanInput, QuestionWithProject, WaitingItem,
    WaitingKind,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::DateTime;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

/// Max rows returned by `list_for_project`.
pub const PROJECT_QUESTIONS_LIMIT: i64 = 100;

/// How often `wait_for_answer` re-reads the row besides the bus wake-up: catches answers written by another process on
/// the same DB file (the other blue/green colour, an `awm` CLI), which never reach this process's bus.
pub const WAIT_FOR_ANSWER_POLL: Duration = Duration::from_millis(2_000);

/// An agent's further questions within this time of a notified one do not notify again (the inbox still lists them).
pub const QUESTION_NOTIFY_WINDOW_MINUTES: i64 = 5;

/// Whether a question asked at `now` falls in the window of the last one of `open` (oldest first) that notified: the
/// window starts at a notified question and does not slide with its follow-ups.
fn follows_up(open: &[String], now: &str) -> bool {
    let window = chrono::Duration::minutes(QUESTION_NOTIFY_WINDOW_MINUTES);
    let mut notified = None;
    for t in open
        .iter()
        .filter_map(|t| DateTime::parse_from_rfc3339(t).ok())
    {
        if notified.is_none_or(|n| t - n >= window) {
            notified = Some(t);
        }
    }
    match (notified, DateTime::parse_from_rfc3339(now)) {
        (Some(n), Ok(now)) => now - n < window,
        _ => false,
    }
}

/// The `project_ids` filter of `visible` (`Some(None)` = every project); `None` = the caller sees no project.
fn project_filter(visible: &VisibleProjects) -> Option<Option<Vec<String>>> {
    match visible {
        VisibleProjects::All => Some(None),
        VisibleProjects::Some(set) if set.is_empty() => None,
        VisibleProjects::Some(set) => Some(Some(set.iter().cloned().collect())),
    }
}

/// Adds `project_name`, `task_key` and `task_title` to the questions, keeping their order.
async fn with_project(
    conn: &mut SqliteConnection,
    rows: Vec<Question>,
) -> Result<Vec<QuestionWithProject>, AwmError> {
    let mut pids: Vec<String> = rows.iter().map(|q| q.project_id.clone()).collect();
    pids.sort();
    pids.dedup();
    let names: HashMap<String, String> = repo::project_names(conn, &pids)
        .await?
        .into_iter()
        .collect();
    let mut tids: Vec<String> = rows.iter().map(|q| q.task_id.clone()).collect();
    tids.sort();
    tids.dedup();
    let refs: HashMap<String, (Option<String>, String)> = repo::task_refs(conn, &tids)
        .await?
        .into_iter()
        .map(|(id, key, title)| (id, (key, title)))
        .collect();
    Ok(rows
        .into_iter()
        .map(|q| {
            let r = refs.get(&q.task_id);
            QuestionWithProject {
                project_name: names.get(&q.project_id).cloned().unwrap_or_default(),
                task_key: r.and_then(|r| r.0.clone()),
                task_title: r.map(|r| r.1.clone()).unwrap_or_default(),
                question: q,
            }
        })
        .collect())
}

/// Why a question was cancelled: withdrawn by an agent / the human. Old activity rows also hold `task_done`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelReason {
    Cancelled,
}

impl CancelReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
        }
    }
}

/// Message of the 403 for an agent settling a provisional decision (CONTRACT "Owner away").
pub const PROVISIONAL_FORBIDDEN: &str =
    "Only a human can confirm or overturn a provisional decision";

#[derive(Debug, Clone, PartialEq)]
pub struct AskResult {
    pub question: Question,
    /// The project's owner was away when it was asked.
    pub away: bool,
    /// Nothing was created: `question` is the one already asked on the task (CONTRACT "Duplicate questions").
    pub duplicate: bool,
}

/// The words of a question as compared for duplicates: lowercase, without the punctuation around each word. Not
/// `title_similarity`: it scores "delete table users?" against "... orders?" (or a negation) as near-identical, and a
/// false duplicate swallows a real question.
fn words(text: &str) -> Vec<String> {
    const OPEN: &[char] = &['"', '\'', '`', '(', '[', '{'];
    const CLOSE: &[char] = &['?', '!', '.', ',', ';', ':', '"', '\'', '`', ')', ']', '}'];
    text.to_lowercase()
        .split_whitespace()
        .map(|w| {
            w.trim_start_matches(OPEN)
                .trim_end_matches(CLOSE)
                .to_string()
        })
        .filter(|w| !w.is_empty())
        .collect()
}

/// `input` repeats `q`: same words, and no subtask, addressee, option list or topic that tells them apart (one that
/// only one side names does not).
fn repeats(q: &Question, input: &AskHumanInput, to_user_id: Option<&str>) -> bool {
    fn differ<T: PartialEq>(a: Option<T>, b: Option<T>) -> bool {
        matches!((a, b), (Some(a), Some(b)) if a != b)
    }
    let set = |o: &Vec<String>| o.iter().map(|s| words(s)).collect::<BTreeSet<_>>();
    words(&q.question) == words(&input.question)
        && !differ(q.subtask_id.as_deref(), input.subtask_id.as_deref())
        && !differ(q.to_user_id.as_deref(), to_user_id)
        && !differ(q.options.as_ref().map(set), input.options.as_ref().map(set))
        && !differ(q.topic.as_deref(), input.topic.as_deref().map(str::trim))
}

#[derive(Debug, Clone, PartialEq)]
pub enum AskOutcome {
    Asked(Box<AskResult>),
    /// A live standing grant covers the topic: nothing was asked.
    Granted(Box<Decision>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct WaitResult {
    pub question: Question,
    /// True when the wait ended (timeout or abort) while the question was still open.
    pub timed_out: bool,
}

#[derive(Clone)]
pub struct QuestionsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
}

impl Service for QuestionsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
        }
    }
}

/// The wire string of a string enum (`QuestionStatus`, `QuestionKind`).
macro_rules! str_of {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn to_question(v: QuestionView) -> Result<Question, AwmError> {
    let bad = |e: serde_json::Error| AwmError::Internal(format!("question {}: {e}", v.row.id));
    let r = &v.row;
    Ok(Question {
        id: r.id.clone(),
        project_id: r.project_id.clone(),
        task_id: r.task_id.clone(),
        subtask_id: r.subtask_id.clone(),
        asked_by_agent_id: r.asked_by_agent_id.clone(),
        asked_by_name: v.asked_by_name.clone(),
        question: r.question.clone(),
        options: r
            .options
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(bad)?,
        kind: r
            .kind
            .clone()
            .map(|k| serde_json::from_value::<QuestionKind>(Value::String(k)))
            .transpose()
            .map_err(bad)?,
        status: serde_json::from_value(Value::String(r.status.clone())).map_err(bad)?,
        answer: r.answer.clone(),
        to_user_id: r.to_user_id.clone(),
        to_user_name: v.to_user_name.clone(),
        answered_by_agent_id: r.answered_by_agent_id.clone(),
        answered_by_user_id: r.answered_by_user_id.clone(),
        answered_by_user_name: v.answered_by_user_name.clone(),
        answered_at: r.answered_at.clone(),
        cancel_reason: r.cancel_reason.clone(),
        recommended: r.recommended.clone(),
        if_no_answer: r.if_no_answer.clone(),
        provisional: r
            .provisional
            .clone()
            .map(|p| serde_json::from_value(Value::String(p)))
            .transpose()
            .map_err(bad)?,
        topic: r.topic.clone(),
        created_at: r.created_at.clone(),
        updated_at: r.updated_at.clone(),
    })
}

async fn query(conn: &mut SqliteConnection, f: &Filter<'_>) -> Result<Vec<Question>, AwmError> {
    repo::query(conn, f)
        .await?
        .into_iter()
        .map(to_question)
        .collect()
}

async fn get_in(conn: &mut SqliteConnection, id: &str) -> Result<Option<Question>, AwmError> {
    repo::get(conn, id).await?.map(to_question).transpose()
}

async fn must_get_in(conn: &mut SqliteConnection, id: &str) -> Result<Question, AwmError> {
    get_in(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Question", id, None))
}

/// Questions of a deleted task keep their rows (status unchanged) but are hidden: answering, cancelling and waiting
/// fail with the task's NotFound until the task is restored (CONTRACT "Soft delete").
async fn assert_task_live(conn: &mut SqliteConnection, task_id: &str) -> Result<(), AwmError> {
    if let Some(Some(_)) = awm_db::repo::tasks::deleted_at_of(conn, task_id).await? {
        return Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        ));
    }
    Ok(())
}

/// STAND-IN (users: `resolveActive` on the caller's connection): `(id, name)` of the active user named `name`.
async fn resolve_active_in(
    conn: &mut SqliteConnection,
    name: &str,
) -> Result<(String, String), AwmError> {
    match awm_db::repo::users::by_name(conn, name.trim()).await? {
        Some(r) if r.deactivated_at.is_none() => Ok((r.id, r.name)),
        _ => {
            let names = awm_db::repo::users::active_names(conn).await?;
            let hint = if names.is_empty() {
                "no named users on this board".to_string()
            } else {
                format!("active users: {}", names.join(", "))
            };
            Err(AwmError::not_found("User", name, Some(&hint)))
        }
    }
}

fn changed_event(project_id: &str, task_id: &str, question_id: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::QuestionChanged, project_id);
    e.task_id = Some(task_id.to_string());
    e.question_id = Some(question_id.to_string());
    e
}

async fn emit_changed(tx: &mut Tx<ServerEvent>, q: &Question) -> Result<(), AwmError> {
    tx.emit(changed_event(&q.project_id, &q.task_id, &q.id));
    emit_task_changed(tx, &q.project_id, &q.task_id, None, None).await
}

/// Unsubscribes when dropped, so a wait that is cancelled (its future dropped) leaves no listener behind.
pub(crate) struct Unsubscribe(pub(crate) Option<crate::events::Subscription>);

impl Drop for Unsubscribe {
    fn drop(&mut self) {
        if let Some(s) = self.0.take() {
            s.unsubscribe();
        }
    }
}

/// How `resolve` moves an open question on.
enum Resolution<'a> {
    Answer {
        answer: &'a str,
        by_agent: Option<&'a str>,
        by_user: Option<&'a str>,
        /// Set for a provisional question: `confirmed` | `overturned`.
        verdict: Option<QuestionProvisional>,
    },
    Cancel {
        text: Option<&'a str>,
    },
}

impl QuestionsService {
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    pub async fn get(&self, id: &str) -> Result<Option<Question>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        get_in(&mut c, id).await
    }

    pub async fn must_get(&self, id: &str) -> Result<Question, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_in(&mut c, id).await
    }

    /// Moves an open question to `answered` / `cancelled`, or settles a pending provisional one, inside the caller's
    /// transaction. Conflict otherwise.
    async fn resolve(
        &self,
        tx: &mut Tx<ServerEvent>,
        cur: &Question,
        how: Resolution<'_>,
        actor: &Actor,
        activity_type: ActivityType,
        payload: Map<String, Value>,
    ) -> Result<(), AwmError> {
        let settles = matches!(
            how,
            Resolution::Answer {
                verdict: Some(_),
                ..
            }
        );
        if cur.status != QuestionStatus::Open && !settles {
            return Err(AwmError::Conflict(format!(
                "Question already {}",
                str_of!(cur.status)
            )));
        }
        let ts = now();
        match how {
            Resolution::Answer {
                answer,
                by_agent,
                by_user,
                verdict,
            } => {
                let verdict = verdict.map(|v| str_of!(v));
                repo::answer(
                    tx.conn(),
                    &cur.id,
                    answer,
                    by_agent,
                    by_user,
                    verdict.as_deref(),
                    &ts,
                )
                .await?
            }
            Resolution::Cancel { text } => repo::cancel(tx.conn(), &cur.id, text, &ts).await?,
        }
        awm_db::repo::tasks::set_updated_at(tx.conn(), &cur.task_id, &ts).await?;
        let input = RecordActivityInput {
            task_id: Some(cur.task_id.clone()),
            subtask_id: cur.subtask_id.clone(),
            agent_id: actor.agent_id.clone(),
            ..RecordActivityInput::new(cur.project_id.clone(), activity_type, payload)
        };
        self.activity.record(tx, input, Default::default()).await?;
        emit_changed(tx, cur).await
    }

    async fn cancel_in_tx(
        &self,
        tx: &mut Tx<ServerEvent>,
        cur: &Question,
        actor: &Actor,
        reason: CancelReason,
        text: Option<&str>,
    ) -> Result<(), AwmError> {
        let text = text.filter(|t| !t.is_empty());
        let mut payload = obj(json!({"questionId": cur.id, "reason": reason.as_str()}));
        if let Some(t) = text {
            payload.insert("cancelReason".into(), json!(t));
        }
        let how = Resolution::Cancel { text };
        self.resolve(
            tx,
            cur,
            how,
            actor,
            ActivityType::QuestionCancelled,
            payload,
        )
        .await
    }

    /// Asks the human a question about a task. The task must exist and not be done; `subtask_id` must belong to it; at
    /// most MAX_OPEN_QUESTIONS_PER_TASK open questions per task; `to_user` must name an active user (NotFound listing
    /// the names). The task status is not changed. While the project's owner is away, a question of kind `decision` or
    /// `info` with a `recommended` option is answered with it at once, provisionally (CONTRACT "Owner away"); it is
    /// never open, so the limit does not apply. A repeat of an open question of the task creates nothing and returns it
    /// (`duplicate`); so does a repeat, with the same advice, of a pending provisional one when it would proceed again.
    pub async fn ask_or_grant(
        &self,
        task_id: &str,
        input: AskHumanInput,
        actor: &Actor,
    ) -> Result<AskOutcome, AwmError> {
        let (this, task_id, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let asked = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.ask_in(tx, &task_id, input, &actor_c).await }))
            .await?;
        self.touch(actor).await?;
        Ok(match asked {
            Ok((id, away, duplicate)) => AskOutcome::Asked(Box::new(AskResult {
                question: self.must_get(&id).await?,
                away,
                duplicate,
            })),
            Err(grant) => AskOutcome::Granted(grant),
        })
    }

    /// `ask_or_grant` for a caller that needs a question: Conflict when a grant covers the topic.
    pub async fn ask(
        &self,
        task_id: &str,
        input: AskHumanInput,
        actor: &Actor,
    ) -> Result<AskResult, AwmError> {
        match self.ask_or_grant(task_id, input, actor).await? {
            AskOutcome::Asked(r) => Ok(*r),
            AskOutcome::Granted(_) => Err(AwmError::Conflict(
                "A standing grant covers this topic".into(),
            )),
        }
    }

    async fn ask_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: AskHumanInput,
        actor: &Actor,
    ) -> Result<Result<(String, bool, bool), Box<Decision>>, AwmError> {
        let task = awm_db::repo::tasks::get(tx.conn(), task_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Task", task_id, None))?;
        if task.deleted_at.is_some() {
            return Err(AwmError::not_found(
                "Task",
                task_id,
                Some(DELETED_TASK_HINT),
            ));
        }
        if let Some(sid) = &input.subtask_id {
            match repo::subtask_owner(tx.conn(), sid).await? {
                Some((owner, deleted)) if owner == task_id => {
                    if deleted.is_some() {
                        return Err(AwmError::not_found(
                            "Subtask",
                            sid,
                            Some(DELETED_SUBTASK_HINT),
                        ));
                    }
                }
                _ => return Err(AwmError::not_found("Subtask", sid, None)),
            }
        }
        if task.status == "done" {
            return Err(AwmError::Conflict("Task is done".into()));
        }
        if let Some(topic) = &input.topic
            && let Some(grant) = live_grant_in(tx.conn(), &task.project_id, topic).await?
        {
            return Ok(Err(Box::new(grant)));
        }
        let project = ProjectsService::must_get_in(tx, &task.project_id).await?;
        let away = owner_away_active(&project, &now());
        // Only an explicit kind proceeds: approval, blocker and no kind wait for the owner.
        let proceeds = away
            && input.recommended.is_some()
            && matches!(
                input.kind,
                Some(QuestionKind::Decision | QuestionKind::Info)
            );
        let to_user = match &input.to_user {
            Some(name) => Some(resolve_active_in(tx.conn(), name).await?),
            None => None,
        };
        // Checked in this write transaction, so of two concurrent asks only one creates a row.
        let to_user_id = to_user.as_ref().map(|u| u.0.as_str());
        let mut earlier = self.open_of(tx.conn(), task_id).await?;
        if proceeds {
            let f = Filter {
                task_id: Some(task_id),
                provisional: Some("pending"),
                ..Filter::default()
            };
            let pending = query(tx.conn(), &f).await?;
            earlier.extend(
                pending
                    .into_iter()
                    .filter(|q| q.recommended == input.recommended),
            );
        }
        if let Some(q) = earlier.iter().find(|q| repeats(q, &input, to_user_id)) {
            return Ok(Ok((q.id.clone(), away, true)));
        }
        if !proceeds
            && repo::count_open(tx.conn(), task_id).await? >= MAX_OPEN_QUESTIONS_PER_TASK as i64
        {
            return Err(AwmError::Conflict(format!(
                "Task already has {MAX_OPEN_QUESTIONS_PER_TASK} open questions; wait for answers or cancel one"
            )));
        }
        let asked_by = match &actor.agent_id {
            Some(id) if awm_db::repo::agents::get(tx.conn(), id).await?.is_some() => {
                Some(id.clone())
            }
            _ => None,
        };
        let ts = now();
        // Before the insert, so the new question is not among them.
        let follow_up = match &asked_by {
            Some(id) if !proceeds => {
                follows_up(&repo::open_asked_at(tx.conn(), id, to_user_id).await?, &ts)
            }
            _ => false,
        };
        let row = QuestionsRow {
            id: new_id(),
            project_id: task.project_id.clone(),
            task_id: task_id.to_string(),
            subtask_id: input.subtask_id.clone(),
            asked_by_agent_id: asked_by.clone(),
            question: input.question.clone(),
            options: input
                .options
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(|e| AwmError::Internal(e.to_string()))?,
            status: if proceeds { "answered" } else { "open" }.into(),
            answer: input.recommended.clone().filter(|_| proceeds),
            answered_by_agent_id: None,
            answered_at: None,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            to_user_id: to_user.as_ref().map(|u| u.0.clone()),
            answered_by_user_id: None,
            kind: input.kind.map(|k| str_of!(k)),
            cancel_reason: None,
            recommended: input.recommended.clone(),
            if_no_answer: input.if_no_answer.as_deref().map(|s| s.trim().to_string()),
            provisional: proceeds.then(|| str_of!(QuestionProvisional::Pending)),
            topic: input.topic.as_deref().map(|s| s.trim().to_string()),
        };
        repo::insert(tx.conn(), &row).await?;
        awm_db::repo::tasks::set_updated_at(tx.conn(), task_id, &ts).await?;
        let mut payload = obj(json!({
            "questionId": row.id,
            "question": row.question,
            "options": input.options,
        }));
        if let Some(k) = &row.kind {
            payload.insert("kind".into(), json!(k));
        }
        if let Some((id, name)) = &to_user {
            payload.insert("toUserId".into(), json!(id));
            payload.insert("toUserName".into(), json!(name));
        }
        if let Some(r) = &row.recommended {
            payload.insert("recommended".into(), json!(r));
        }
        if let Some(t) = &row.if_no_answer {
            payload.insert("ifNoAnswer".into(), json!(t));
        }
        if let Some(t) = &row.topic {
            payload.insert("topic".into(), json!(t));
        }
        if proceeds {
            payload.insert("provisional".into(), json!(true));
        }
        if follow_up {
            payload.insert("followUp".into(), json!(true));
        }
        let rec = RecordActivityInput {
            task_id: Some(task_id.to_string()),
            subtask_id: row.subtask_id.clone(),
            agent_id: asked_by,
            ..RecordActivityInput::new(
                task.project_id.clone(),
                ActivityType::QuestionAsked,
                payload,
            )
        };
        self.activity.record(tx, rec, Default::default()).await?;
        tx.emit(changed_event(&row.project_id, task_id, &row.id));
        emit_task_changed(tx, &row.project_id, task_id, None, None).await?;
        Ok(Ok((row.id, away, false)))
    }

    /// Answers an open question, or confirms / overturns a pending provisional one, inside the caller's transaction
    /// (`answered_by_agent_id` = the agent actor, none for the UI; `answered_by_user_id` = the request's named user when
    /// no agent answers). A pending one is for a human only: Forbidden for an agent. Conflict otherwise. Returns the
    /// question as it was and whether the answer overturns it: the caller, `TasksService::answer_question`, then acts on
    /// the task.
    pub(crate) async fn answer_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        answer: &str,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<(Question, bool), AwmError> {
        let cur = must_get_in(tx.conn(), id).await?;
        assert_task_live(tx.conn(), &cur.task_id).await?;
        let pending = cur.provisional == Some(QuestionProvisional::Pending);
        // Else an agent could sign off its own recommendation.
        if pending && (actor.is_agent() || agent_request) {
            return Err(AwmError::Forbidden(PROVISIONAL_FORBIDDEN.into()));
        }
        let user = match actor.agent_id {
            Some(_) => None,
            None => current_user().map(|u| u.id),
        };
        let mut payload = obj(json!({"questionId": id, "answer": answer}));
        let verdict = pending.then(|| {
            let recommended = cur.recommended.as_deref().unwrap_or_default();
            // "<option>\n\n<note>" is what the Inbox sends for an option with a note.
            let confirms = answer
                .strip_prefix(recommended)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with("\n\n"));
            if confirms {
                QuestionProvisional::Confirmed
            } else {
                QuestionProvisional::Overturned
            }
        });
        if let Some(v) = verdict {
            payload.insert("provisional".into(), json!(v));
            payload.insert("recommended".into(), json!(cur.recommended));
        }
        let how = Resolution::Answer {
            answer,
            by_agent: actor.agent_id.as_deref(),
            by_user: user.as_deref(),
            verdict,
        };
        self.resolve(
            tx,
            &cur,
            how,
            actor,
            ActivityType::QuestionAnswered,
            payload,
        )
        .await?;
        Ok((cur, verdict == Some(QuestionProvisional::Overturned)))
    }

    /// Withdraws an open question, optionally with a reason text (who decided, where). Conflict when not open.
    pub async fn cancel(
        &self,
        id: &str,
        actor: &Actor,
        reason: CancelReason,
        text: Option<&str>,
    ) -> Result<Question, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let text = text.map(str::to_string);
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = must_get_in(tx.conn(), &id_c).await?;
                    assert_task_live(tx.conn(), &cur.task_id).await?;
                    this.cancel_in_tx(tx, &cur, &actor_c, reason, text.as_deref())
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        self.must_get(id).await
    }

    /// Queues `question.changed` for every open question of the task (wakes waiters when the task is moved to the trash
    /// or restored; the rows stay), inside the caller's transaction.
    pub async fn emit_open_for_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
    ) -> Result<(), AwmError> {
        for q in self.open_of(tx.conn(), task_id).await? {
            tx.emit(changed_event(project_id, task_id, &q.id));
        }
        Ok(())
    }

    async fn open_of(
        &self,
        conn: &mut SqliteConnection,
        task_id: &str,
    ) -> Result<Vec<Question>, AwmError> {
        let f = Filter {
            task_id: Some(task_id),
            status: Some("open"),
            ..Filter::default()
        };
        query(conn, &f).await
    }

    /// Newest first.
    pub async fn list_for_task(&self, task_id: &str) -> Result<Vec<Question>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let f = Filter {
            task_id: Some(task_id),
            ..Filter::default()
        };
        query(&mut c, &f).await
    }

    /// Newest first, at most PROJECT_QUESTIONS_LIMIT; questions of deleted tasks are left out. NotFound for an unknown
    /// project.
    pub async fn list_for_project(
        &self,
        project_id: &str,
        status: Option<QuestionStatus>,
    ) -> Result<Vec<Question>, AwmError> {
        self.projects.must_get(project_id).await?;
        let status = status.map(|s| str_of!(s));
        let mut c = self.ctx.db.pool().acquire().await?;
        let f = Filter {
            project_id: Some(project_id),
            status: status.as_deref(),
            live_task: true,
            limit: Some(PROJECT_QUESTIONS_LIMIT),
            ..Filter::default()
        };
        query(&mut c, &f).await
    }

    /// The questions `agent_id` or one of its subagents (any depth) asked that were answered after `since` (ISO, exclusive; `None` = all), oldest answer
    /// first, at most AGENT_ANSWERS_LIMIT; questions of deleted tasks are left out. Read-only.
    pub async fn list_answered_by(
        &self,
        agent_id: &str,
        since: Option<&str>,
    ) -> Result<Vec<Question>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let f = Filter {
            asked_by_or_under: Some(agent_id),
            status: Some("answered"),
            answered_after: since,
            live_task: true,
            ..Filter::default()
        };
        let mut rows = query(&mut c, &f).await?;
        // A provisional answer the owner has not reviewed yet is no answer to hand over.
        rows.retain(|q| q.answered_at.is_some());
        // Stable, like Array.prototype.sort.
        rows.sort_by(|a, b| a.answered_at.cmp(&b.answered_at));
        rows.truncate(AGENT_ANSWERS_LIMIT);
        Ok(rows)
    }

    /// The questions of every project in `visible` with `project_name`, `task_key` and `task_title`: `created_at` desc,
    /// then id (the Inbox order), at most `limit`; questions of deleted tasks are left out.
    pub async fn list_across(
        &self,
        status: AllQuestionsStatus,
        limit: i64,
        visible: &VisibleProjects,
    ) -> Result<Vec<QuestionWithProject>, AwmError> {
        let Some(ids) = project_filter(visible) else {
            return Ok(Vec::new());
        };
        let (status, provisional) = match status {
            AllQuestionsStatus::Open => (Some("open"), None),
            AllQuestionsStatus::Answered => (Some("answered"), None),
            AllQuestionsStatus::Provisional => (None, Some("pending")),
        };
        let mut c = self.ctx.db.pool().acquire().await?;
        let f = Filter {
            status,
            provisional,
            project_ids: ids.as_deref(),
            live_task: true,
            limit: Some(limit),
            ..Filter::default()
        };
        let rows = query(&mut c, &f).await?;
        let mut out = with_project(&mut c, rows).await?;
        out.sort_by(|a, b| {
            b.question
                .created_at
                .cmp(&a.question.created_at)
                .then_with(|| a.question.id.cmp(&b.question.id))
        });
        Ok(out)
    }

    /// `GET /api/waiting` (CONTRACT "Owner inbox"): every open question, owner-action task and handoff owner action
    /// of the projects in `visible`, oldest first, then id. No limit: the oldest rows are the ones that matter.
    pub async fn waiting(&self, visible: &VisibleProjects) -> Result<Vec<WaitingItem>, AwmError> {
        let Some(ids) = project_filter(visible) else {
            return Ok(Vec::new());
        };
        let mut c = self.ctx.db.pool().acquire().await?;
        let f = Filter {
            status: Some("open"),
            project_ids: ids.as_deref(),
            live_task: true,
            ..Filter::default()
        };
        let rows = query(&mut c, &f).await?;
        let questions = with_project(&mut c, rows).await?;
        let tasks = repo::owner_tasks(&mut c, ids.as_deref()).await?;

        let actions = repo::handoff_actions(&mut c, ids.as_deref()).await?;

        let mut pids: Vec<String> = tasks.iter().map(|t| t.1.clone()).collect();
        pids.extend(actions.iter().map(|a| a.1.clone()));
        pids.sort();
        pids.dedup();
        let names: HashMap<String, String> = repo::project_names(&mut c, &pids)
            .await?
            .into_iter()
            .collect();
        let owner_ids: Vec<String> = tasks.iter().map(|t| t.0.clone()).collect();
        let refs: HashMap<String, (Option<String>, String)> = repo::task_refs(&mut c, &owner_ids)
            .await?
            .into_iter()
            .map(|(id, key, title)| (id, (key, title)))
            .collect();

        let mut tids = owner_ids;
        tids.extend(questions.iter().map(|q| q.question.task_id.clone()));
        tids.sort();
        tids.dedup();
        let mut blocks: HashMap<String, Vec<TaskRef>> = HashMap::new();
        for (of, id, key, title, status) in repo::open_dependents(&mut c, &tids).await? {
            blocks
                .entry(of)
                .or_default()
                .push(task_ref((id, key, title, status))?);
        }
        let blocked = |task_id: &str| blocks.get(task_id).cloned().unwrap_or_default();

        let mut out: Vec<WaitingItem> = questions
            .into_iter()
            .map(|q| WaitingItem {
                kind: WaitingKind::Question,
                id: q.question.id.clone(),
                project_id: q.question.project_id.clone(),
                project_name: q.project_name.clone(),
                task_id: q.question.task_id.clone(),
                task_key: q.task_key.clone(),
                task_title: q.task_title.clone(),
                since: q.question.created_at.clone(),
                blocks: blocked(&q.question.task_id),
                question: Some(q),
                text: None,
            })
            .collect();
        out.extend(tasks.into_iter().map(|(id, project_id, since)| {
            let r = refs.get(&id);
            WaitingItem {
                kind: WaitingKind::Task,
                id: id.clone(),
                project_name: names.get(&project_id).cloned().unwrap_or_default(),
                project_id,
                task_key: r.and_then(|r| r.0.clone()),
                task_title: r.map(|r| r.1.clone()).unwrap_or_default(),
                since,
                blocks: blocked(&id),
                question: None,
                text: None,
                task_id: id,
            }
        }));
        // A done task blocks nothing, so `blocks` stays empty.
        out.extend(actions.into_iter().map(
            |(task_id, project_id, task_key, task_title, since, index, text)| WaitingItem {
                kind: WaitingKind::Handoff,
                id: format!("{task_id}:{index}"),
                project_name: names.get(&project_id).cloned().unwrap_or_default(),
                project_id,
                task_id,
                task_key,
                task_title,
                since,
                blocks: Vec::new(),
                question: None,
                text: Some(text),
            },
        ));
        out.sort_by(|a, b| a.since.cmp(&b.since).then_with(|| a.id.cmp(&b.id)));
        Ok(out)
    }

    /// Re-reads the question for a wait: `Some` settles it (`final_check` settles even while it is still open).
    async fn check(&self, id: &str, final_check: bool) -> Result<Option<WaitResult>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let q = must_get_in(&mut c, id).await?;
        assert_task_live(&mut c, &q.task_id).await?;
        let open = q.status == QuestionStatus::Open;
        Ok((!open || final_check).then_some(WaitResult {
            question: q,
            timed_out: open,
        }))
    }

    /// Waits until the question is no longer open, `timeout` passes or `abort` completes. Never holds a transaction:
    /// it subscribes to the bus before the first read (no event can be missed), then sleeps until a committed
    /// `question.changed` for this question arrives or `poll` passes, and re-reads the row. NotFound if the question
    /// (or its task) is gone or the task is moved to the trash. Pass `std::future::pending()` for no abort; dropping
    /// the future also ends the wait (the bus listener is removed either way).
    pub async fn wait_for_answer(
        &self,
        id: &str,
        timeout: Duration,
        abort: impl Future<Output = ()>,
        poll: Duration,
    ) -> Result<WaitResult, AwmError> {
        let notify = Arc::new(Notify::new());
        let (n, qid) = (notify.clone(), id.to_string());
        let _sub = Unsubscribe(Some(self.ctx.subscribe(move |e| {
            if e.r#type == ServerEventType::QuestionChanged
                && e.question_id.as_deref() == Some(qid.as_str())
            {
                n.notify_one();
            }
        })));
        if let Some(r) = self.check(id, timeout.is_zero()).await? {
            return Ok(r);
        }
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline, abort);
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + poll, poll);
        loop {
            let final_check = tokio::select! {
                () = &mut deadline => true,
                () = &mut abort => true,
                () = notify.notified() => false,
                _ = ticker.tick() => false,
            };
            if let Some(r) = self.check(id, final_check).await? {
                return Ok(r);
            }
        }
    }
}

#[cfg(test)]
mod tests;
