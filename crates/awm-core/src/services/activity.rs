//! The activity log (`services/activity.ts`): the worked example of `docs/plans/rust-service-porting.md`.
//!
//! Every service records what it did with [`ActivityService::record`] inside its own `ctx.mutate`; the row and the
//! `activity.added` event commit (and publish) together. SQL lives in `awm_db::repo::activity`.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::human_user_columns;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::repo::activity::{self as repo, Scope};
use awm_db::rows::ActivityRow;
use awm_db::{BoxFut, Tx};
use awm_shared::model_a::{Activity, ActivityType, Status};
use awm_shared::model_b::COMMENT_EXCERPT_MAX;
use awm_shared::model_d::{
    ACTIVITY_HINT_TEXT_MAX, ActivityHint, HINTED_ACTIVITY_TYPES, ServerEvent, ServerEventType,
};
use serde_json::{Map, Value};
use std::sync::{Arc, Mutex};

/// Page size of a listing when the caller names none.
pub const DEFAULT_LIMIT: i64 = 50;

#[derive(Debug, Clone)]
pub struct RecordActivityInput {
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub activity_type: ActivityType,
    /// Insertion order is kept: it is the order of the JSON stored in the row (as `JSON.stringify` of the Node object).
    pub payload: Map<String, Value>,
    /// ISO time of the row; default now (a replayed hook write passes its original time).
    pub created_at: Option<String>,
}

impl RecordActivityInput {
    pub fn new(
        project_id: impl Into<String>,
        activity_type: ActivityType,
        payload: Map<String, Value>,
    ) -> Self {
        Self {
            project_id: project_id.into(),
            task_id: None,
            subtask_id: None,
            agent_id: None,
            activity_type,
            payload,
            created_at: None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RecordActivityOptions {
    /// false: insert only, no `activity.added` (bulk paths emit one project-level event instead).
    pub emit: bool,
    /// `agent.registered`: whether this registration created the agent (copied into the event hint).
    pub is_new: Option<bool>,
}

impl Default for RecordActivityOptions {
    fn default() -> Self {
        Self {
            emit: true,
            is_new: None,
        }
    }
}

/// Called by `record` right after the insert, inside the caller's transaction (e.g. the webhook outbox, auto-watch,
/// the notification router), in registration order. A hook that must never fail the caller's write has to guard
/// itself (run its work in `tx.nested` and swallow the error).
pub type ActivityRecordedHook = Arc<
    dyn for<'a> Fn(
            &'a mut Tx<ServerEvent>,
            &'a Activity,
            RecordActivityOptions,
        ) -> BoxFut<'a, Result<(), AwmError>>
        + Send
        + Sync,
>;

/// A cheap-clone handle (the state is shared): clone it into a `ctx.mutate` closure, which cannot borrow `&self`.
#[derive(Clone)]
pub struct ActivityService {
    ctx: ServiceContext,
    hooks: Arc<Mutex<Vec<ActivityRecordedHook>>>,
}

impl Service for ActivityService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            hooks: Arc::default(),
        }
    }
}

/// `payload` without the time-travel undo data (CONTRACT "Time travel": `before` = replaced values, `positions` = old
/// positions of a move, `notesVersionId` = the note version holding replaced notes). MCP results and webhook
/// envelopes never carry it: agents and receivers do not need it, and it can be long.
pub fn without_undo_data(payload: &Map<String, Value>) -> Map<String, Value> {
    let mut rest = payload.clone();
    for k in ["before", "positions", "notesVersionId"] {
        rest.shift_remove(k);
    }
    rest
}

fn type_str(t: ActivityType) -> String {
    serde_json::to_value(t)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn is_hinted(t: ActivityType) -> bool {
    HINTED_ACTIVITY_TYPES.contains(&type_str(t).as_str())
}

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text`; `length` counts UTF-16 code units.
fn clip(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut out = String::new();
    let mut units = 0;
    for c in text.chars() {
        units += c.len_utf16();
        if units > max - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

fn status_of(v: Option<&Value>) -> Option<Status> {
    serde_json::from_value(v?.clone()).ok()
}

fn to_activity(row: ActivityRow) -> Result<Activity, AwmError> {
    let bad = |what: &str, e: serde_json::Error| {
        AwmError::Internal(format!("activity {}: bad {what}: {e}", row.id))
    };
    let payload: serde_json::Map<String, Value> =
        serde_json::from_str(&row.payload).map_err(|e| bad("payload", e))?;
    let activity_type =
        serde_json::from_value(Value::String(row.r#type.clone())).map_err(|e| bad("type", e))?;
    Ok(Activity {
        id: row.id,
        project_id: row.project_id,
        task_id: row.task_id,
        subtask_id: row.subtask_id,
        agent_id: row.agent_id,
        agent_name: row.agent_name,
        user_id: row.user_id,
        user_name: row.user_name,
        activity_type,
        payload,
        created_at: row.created_at,
    })
}

impl ActivityService {
    /// Registers a hook run by every `record` after the insert, in the same transaction.
    pub fn on_recorded(&self, hook: ActivityRecordedHook) {
        self.hooks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(hook);
    }

    /// The `activity` hint of an `activity.added` event (HINTED_ACTIVITY_TYPES only; 1-2 indexed selects).
    async fn hint_for(
        tx: &mut Tx<ServerEvent>,
        row: &Activity,
        opts: RecordActivityOptions,
    ) -> Result<Option<ActivityHint>, AwmError> {
        if !is_hinted(row.activity_type) {
            return Ok(None);
        }
        let p = &row.payload;
        // No hint, no desktop / anonymous push notification.
        if p.get("followUp").and_then(Value::as_bool) == Some(true) {
            return Ok(None);
        }
        let text = |k: &str| p.get(k).and_then(Value::as_str);
        let mut hint = ActivityHint {
            id: row.id.clone(),
            r#type: row.activity_type,
            from: status_of(p.get("from")),
            status: status_of(p.get("to")),
            title: None,
            subtask_title: None,
            question: None,
            agent_name: row.agent_name.clone(),
            is_new: None,
            comment: None,
            mentioned_user_ids: None,
            provisional: None,
        };
        if let Some(id) = &row.task_id {
            hint.title = repo::task_title(tx.conn(), id)
                .await?
                .map(|t| clip(&t, ACTIVITY_HINT_TEXT_MAX));
        }
        if let Some(id) = &row.subtask_id {
            hint.subtask_title = repo::subtask_title(tx.conn(), id)
                .await?
                .map(|t| clip(&t, ACTIVITY_HINT_TEXT_MAX));
        }
        let kind = type_str(row.activity_type);
        if kind == "question.asked" {
            hint.question = text("question").map(|q| clip(q, ACTIVITY_HINT_TEXT_MAX));
            hint.provisional = p.get("provisional").and_then(Value::as_bool);
        }
        if kind == "agent.registered" {
            hint.is_new = opts.is_new;
        }
        if kind == "comment.mentioned" {
            hint.comment = text("excerpt").map(|c| clip(c, COMMENT_EXCERPT_MAX));
            let mentions = p
                .get("mentions")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            hint.mentioned_user_ids = Some(
                mentions
                    .iter()
                    .filter(|m| m.get("kind").and_then(Value::as_str) == Some("user"))
                    .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string))
                    .collect(),
            );
        }
        Ok(Some(hint))
    }

    /// Inserts an activity row and queues `activity.added` (unless `opts.emit` is false, used by bulk paths that emit
    /// one project-level event instead). The event carries `subtaskId` when the row has one and, for
    /// HINTED_ACTIVITY_TYPES, an `activity` hint. Call it inside the caller's `ctx.mutate` so it shares that
    /// transaction.
    pub async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: RecordActivityInput,
        opts: RecordActivityOptions,
    ) -> Result<Activity, AwmError> {
        let agent_name = match &input.agent_id {
            Some(id) => repo::agent_name(tx.conn(), id).await?,
            None => None,
        };
        let (user_id, user_name) = human_user_columns(input.agent_id.as_deref());
        let row = ActivityRow {
            id: new_id(),
            project_id: input.project_id,
            task_id: input.task_id,
            subtask_id: input.subtask_id,
            agent_id: input.agent_id,
            agent_name,
            r#type: type_str(input.activity_type),
            payload: serde_json::to_string(&input.payload)
                .map_err(|e| AwmError::Internal(e.to_string()))?,
            created_at: input.created_at.unwrap_or_else(now),
            user_id,
            user_name,
        };
        repo::insert(tx.conn(), &row).await?;
        let row = to_activity(row)?;
        let hooks = self.hooks.lock().unwrap_or_else(|p| p.into_inner()).clone();
        for hook in hooks {
            hook(tx, &row, opts).await?;
        }
        if opts.emit {
            let mut e = ServerEvent::new(ServerEventType::ActivityAdded, row.project_id.clone());
            e.task_id = row.task_id.clone();
            e.subtask_id = row.subtask_id.clone();
            e.activity = Self::hint_for(tx, &row, opts).await?;
            tx.emit(e);
        }
        Ok(row)
    }

    /// Records one system row (no task, agent or user) of `activity_type` in every project, in one transaction with
    /// `emit: false` per row, then one `activity.added {projectId}` per project after the commit. Returns the number
    /// of projects.
    pub async fn record_in_all_projects(
        &self,
        activity_type: ActivityType,
        payload: Map<String, Value>,
    ) -> Result<usize, AwmError> {
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let ids = repo::project_ids(tx.conn()).await?;
                    let quiet = RecordActivityOptions {
                        emit: false,
                        is_new: None,
                    };
                    for id in &ids {
                        let input =
                            RecordActivityInput::new(id.clone(), activity_type, payload.clone());
                        this.record(tx, input, quiet).await?;
                    }
                    for id in &ids {
                        tx.emit(ServerEvent::new(ServerEventType::ActivityAdded, id.clone()));
                    }
                    Ok(ids.len())
                })
            })
            .await
    }

    /// The task's activity (its subtasks' rows carry the task id too), newest first; `before`: only older rows.
    pub async fn list_for_task(
        &self,
        task_id: &str,
        limit: i64,
        before: Option<&str>,
    ) -> Result<Vec<Activity>, AwmError> {
        self.list(Scope::Task(task_id), limit, before).await
    }

    /// The project's activity, newest first; `before`: only older rows.
    pub async fn list_for_project(
        &self,
        project_id: &str,
        limit: i64,
        before: Option<&str>,
    ) -> Result<Vec<Activity>, AwmError> {
        self.list(Scope::Project(project_id), limit, before).await
    }

    /// Keyset pagination (CONTRACT "Pagination"): rows strictly older than activity `before` in newest-first order
    /// (`created_at`, then `rowid` for rows of one millisecond). `InvalidInput` (400) when `before` is not an
    /// activity row within the scope.
    async fn list(
        &self,
        scope: Scope<'_>,
        limit: i64,
        before: Option<&str>,
    ) -> Result<Vec<Activity>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let cursor =
            match before {
                None => None,
                Some(id) => Some(repo::cursor_of(&mut conn, scope, id).await?.ok_or_else(
                    || AwmError::InvalidInput(format!("Unknown activity id for before: {id}")),
                )?),
            };
        repo::list(&mut conn, scope, limit, cursor.as_ref())
            .await?
            .into_iter()
            .map(to_activity)
            .collect()
    }
}

#[cfg(test)]
mod tests;
