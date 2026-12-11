//! Time travel (`services/time-travel.ts`, CONTRACT "Time travel"): the board of a project at a past moment, rebuilt by
//! undoing the activity log backwards from the current database, and a restore that writes that state back. The pure
//! part (state, undo, plan, summary, preview) is in `time_travel/state.rs`; SQL in `awm_db::repo::time_travel`.

mod state;

pub use state::*;

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::links::diff_links;
use super::note_versions::{NoteTarget, NoteVersionsService, undo_data};
use super::projects::ProjectsService;
use super::questions::QuestionsService;
use super::request_user::current_user;
use super::task_events::emit_task_changed;
use super::task_fields::{
    FieldChange, apply_field_changes, decode_field_value, field_diff_payload, same_field_value,
    stored_field_values,
};
use super::task_queries::dependent_ids;
use super::tasks::{agent_of, dod_check_of};
use crate::errors::AwmError;
use crate::util::{iso, new_id, now};
use crate::webhooks::js::stringify;
use awm_db::Tx;
use awm_db::repo::task_fields::ValueCols;
use awm_db::repo::time_travel::{self as repo, Bind};
use awm_db::rows::{CustomFieldsRow, MessagesRow, SubtasksRow, TasksRow};
use awm_db::sqlx::{Connection, SqliteConnection};
use awm_shared::model_a::{
    ActivityType, CustomField, DOD_STATUSES, DodCheck, DodItem, FieldType, FieldValue, Links,
    MESSAGE_RETENTION_MAX_AGE_DAYS, MESSAGE_RETENTION_MAX_PER_PROJECT, Status, TaskLabelRef,
};
use awm_shared::model_c::{
    RestoreBoardResult, RestoreLiveTask, TIME_TRAVEL_UNRECOVERABLE_MAX, TimeTravelBoard,
    TimeTravelRestorePreview,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::{DateTime, Local, Utc};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

/// `REPLAY_MAX_AGE_MS` of `services/replay.ts` (the accept window of replayed hook writes; `awm_http::original_time`
/// holds the same value, which awm-core cannot import).
pub const REPLAY_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Tasks listed in one restore message; the rest are counted.
const MESSAGE_TASKS_MAX: usize = 10;

/// Activity payloads carry at most this many characters of a message text (`messages.MESSAGE_ACTIVITY_TEXT_MAX`).
const MESSAGE_ACTIVITY_TEXT_MAX: usize = super::messages::MESSAGE_ACTIVITY_TEXT_MAX;

#[derive(Debug, Clone, Default)]
pub struct RestoreOptions {
    /// Directory of the pre-restore copy (default `backup_dir(db path)`: `AWM_BACKUP_DIR` or `<db dir>/backups`).
    pub backup_dir: Option<PathBuf>,
}

#[derive(Clone)]
pub struct TimeTravelService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    note_versions: Arc<NoteVersionsService>,
    projects: Arc<ProjectsService>,
    questions: Arc<QuestionsService>,
}

impl Service for TimeTravelService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            note_versions: svc.get::<NoteVersionsService>(),
            projects: svc.get::<ProjectsService>(),
            questions: svc.get::<QuestionsService>(),
        }
    }
}

/// The project's state at a moment (target) and now (current), what a restore can point at, and the live fields.
struct States {
    target: BoardState,
    current: BoardState,
    refs: RestoreRefs,
    live_fields: Vec<CustomField>,
}

fn internal(e: impl std::fmt::Display) -> AwmError {
    AwmError::Internal(e.to_string())
}

fn json_list(text: &str) -> Vec<String> {
    strings(serde_json::from_str::<Value>(text).ok().as_ref())
}

/// A stored value as JSON the way `JSON.stringify` writes it (`3`, not `3.0`).
fn field_json(v: Option<FieldValue>) -> Value {
    match v {
        None => Value::Null,
        Some(FieldValue::Number(n)) if n.fract() == 0.0 && n.abs() < 1e15 => json!(n as i64),
        Some(v) => serde_json::to_value(v).unwrap_or(Value::Null),
    }
}

fn opt_json(v: &Option<String>) -> Value {
    v.clone().map_or(Value::Null, Value::String)
}

/// A JSON value as a column value (drizzle writes arrays / objects as JSON text).
fn bind(v: &Value) -> Bind {
    match v {
        Value::Null => Bind::Null,
        Value::String(s) => Bind::Text(s.clone()),
        Value::Bool(b) => Bind::Int(i64::from(*b)),
        Value::Number(n) => n
            .as_i64()
            .map_or(Bind::Real(n.as_f64().unwrap_or(0.0)), Bind::Int),
        other => Bind::Text(stringify(other)),
    }
}

fn list_bind(items: &[String]) -> Bind {
    Bind::Text(stringify(&json!(items)))
}

fn is_dod(status: &str) -> bool {
    DOD_STATUSES.contains(&status)
}

fn status_of(s: &str) -> Option<Status> {
    serde_json::from_value(Value::String(s.to_string())).ok()
}

/// STAND-IN (tasks: `dodOnStatusChange` lives in the private `tasks::update` module): the DoD check after a status
/// change from `cur_status` to `to` with no confirmations (the restore passes `[]`). `None` = unchanged, `Some(None)` =
/// clear.
fn dod_on_status_change(
    cur_status: &str,
    cur_check: Option<&DodCheck>,
    to: &str,
    dod: &[DodItem],
    ts: &str,
) -> Result<Option<Option<DodCheck>>, AwmError> {
    if is_dod(to) {
        if !dod.is_empty() {
            return Ok(Some(Some(dod_check_of(dod, &[], ts)?)));
        }
        return Ok(cur_check.is_some().then_some(None));
    }
    if is_dod(cur_status) && cur_check.is_some() {
        return Ok(Some(None));
    }
    Ok(None)
}

/// `dodSummary`: `dod {confirmed, total}` of a new DoD check (empty when there is none).
fn dod_summary(check: Option<&DodCheck>) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(c) = check {
        let confirmed = c.items.iter().filter(|i| i.confirmed).count();
        m.insert(
            "dod".into(),
            json!({"confirmed": confirmed, "total": c.items.len()}),
        );
    }
    m
}

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text` (UTF-16 units).
fn truncate(text: &str, max: usize) -> String {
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

fn to_field(r: CustomFieldsRow) -> Result<CustomField, AwmError> {
    Ok(CustomField {
        field_type: serde_json::from_value(Value::String(r.r#type.clone())).map_err(internal)?,
        options: serde_json::from_str(&r.options).map_err(internal)?,
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        on_card: r.on_card,
        in_list: r.in_list,
        filterable: r.filterable,
        required: r.required,
        position: r.position,
        archived_at: r.archived_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

/// STAND-IN (fields service, not ported yet: `fields.liveOf`): the project's live fields in position order.
async fn live_fields_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<CustomField>, AwmError> {
    repo::live_fields(conn, project_id)
        .await?
        .into_iter()
        .map(to_field)
        .collect()
}

fn task_state(t: TasksRow) -> TaskState {
    TaskState {
        archived: t.archived_at.is_some(),
        deleted: t.deleted_at.is_some(),
        files: json_list(&t.files),
        commits: json_list(&t.commits),
        prs: json_list(&t.prs),
        title: Value::String(t.title),
        description: opt_json(&t.description),
        status: t.status,
        assigned_agent_id: opt_json(&t.assigned_agent_id),
        notes: opt_json(&t.notes),
        position: json!(t.position),
        milestone_id: opt_json(&t.milestone_id),
        priority: Value::String(t.priority),
        blocked_by: vec![],
        labels: json!([]),
        fields: BTreeMap::new(),
        subtasks: BTreeMap::new(),
        unknown: Default::default(),
        id: t.id,
        created_at: t.created_at,
    }
}

fn subtask_state(s: SubtasksRow) -> SubtaskState {
    SubtaskState {
        deleted: s.deleted_at.is_some(),
        files: json_list(&s.files),
        commits: json_list(&s.commits),
        title: Value::String(s.title),
        status: s.status,
        notes: opt_json(&s.notes),
        position: json!(s.position),
        unknown: Default::default(),
        id: s.id,
        task_id: s.task_id,
        created_at: s.created_at,
    }
}

/// Reads the project's current state: the starting point of the undo, and "now" of every diff.
pub async fn load_board_state(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<BoardState, AwmError> {
    let mut state: BoardState = BoardState::new();
    for t in repo::project_tasks(conn, project_id).await? {
        state.insert(t.id.clone(), task_state(t));
    }
    for s in repo::project_subtasks(conn, project_id).await? {
        if let Some(t) = state.get_mut(&s.task_id) {
            t.subtasks.insert(s.id.clone(), subtask_state(s));
        }
    }
    let mut labels: HashMap<String, Vec<String>> = HashMap::new();
    for (task_id, depends_on) in repo::project_edges(conn, project_id).await? {
        if let Some(t) = state.get_mut(&task_id) {
            t.blocked_by.push(depends_on);
        }
    }
    for (task_id, label_id) in repo::project_task_labels(conn, project_id).await? {
        labels.entry(task_id).or_default().push(label_id);
    }
    // Values of live (not archived) fields only: archived fields hide their values, deleted ones took them along.
    for (task_id, field_id, ty, value_text, value_num, value_json) in
        repo::live_field_values(conn, project_id).await?
    {
        let Ok(ty) = serde_json::from_value::<FieldType>(Value::String(ty)) else {
            continue;
        };
        let cols = ValueCols {
            value_text,
            value_num,
            value_json,
        };
        if let (Some(t), Some(v)) = (state.get_mut(&task_id), decode_field_value(ty, &cols)) {
            t.fields.insert(field_id, field_json(Some(v)));
        }
    }
    for t in state.values_mut() {
        t.blocked_by = sorted(std::mem::take(&mut t.blocked_by));
        let ids = labels.remove(&t.id).unwrap_or_default();
        t.labels = json!(sorted(ids));
    }
    Ok(state)
}

/// The activity rows written after `at` that change tracked state, newest first by insertion. A row replayed from
/// the hook outbox is dated at its original time but carries `recordedAt` (when it was written, at most
/// REPLAY_MAX_AGE_MS later): its undo data describes that moment, so it counts and is undone by insertion order.
async fn rows_after(
    conn: &mut SqliteConnection,
    project_id: &str,
    at: &str,
) -> Result<Vec<UndoRow>, AwmError> {
    let at_ms = DateTime::parse_from_rfc3339(at)
        .map_err(|_| AwmError::Internal("Invalid time value".into()))?
        .timestamp_millis();
    let earliest =
        iso(DateTime::<Utc>::from_timestamp_millis(at_ms - REPLAY_MAX_AGE_MS).unwrap_or_default());
    repo::rows_after(conn, project_id, &earliest, at)
        .await?
        .into_iter()
        .map(|(r#type, task_id, subtask_id, agent_id, payload)| {
            Ok(UndoRow {
                r#type,
                task_id,
                subtask_id,
                agent_id,
                payload: serde_json::from_str(&payload).map_err(internal)?,
            })
        })
        .collect()
}

/// The project's state at `at` (target) and now (current), and what a restore can point at, read on one connection
/// (the caller's transaction).
async fn states(
    conn: &mut SqliteConnection,
    project_id: &str,
    at: &str,
) -> Result<States, AwmError> {
    let live_fields = live_fields_of(conn, project_id).await?;
    let current = load_board_state(conn, project_id).await?;
    let mut target = current.clone();
    let rows = rows_after(conn, project_id, at).await?;
    // `noteVersions.body` for the versions the rows reference, read on this connection.
    let mut bodies: HashMap<String, String> = HashMap::new();
    for r in &rows {
        if let Some(id) = r.payload.get("notesVersionId").and_then(Value::as_str)
            && !bodies.contains_key(id)
            && let Some(body) = repo::note_body(conn, id).await?
        {
            bodies.insert(id.to_string(), body);
        }
    }
    let live_ids: HashSet<String> = live_fields.iter().map(|f| f.id.clone()).collect();
    undo_activity(
        &mut target,
        &rows,
        &|id| bodies.get(id).cloned(),
        Some(&live_ids),
    );
    let project = super::tasks::standins::project_in(conn, project_id).await?;
    let refs = RestoreRefs {
        milestone_ids: repo::milestone_ids(conn, project_id)
            .await?
            .into_iter()
            .collect(),
        agent_ids: repo::agent_ids(conn).await?.into_iter().collect(),
        label_ids: repo::label_ids(conn, project_id)
            .await?
            .into_iter()
            .collect(),
        review_required: project.review_required,
        fields: Some(
            live_fields
                .iter()
                .map(|f| {
                    (
                        f.id.clone(),
                        LiveField {
                            field_type: f.field_type,
                            option_ids: f.options.iter().map(|o| o.id.clone()).collect(),
                        },
                    )
                })
                .collect(),
        ),
    };
    Ok(States {
        target,
        current,
        refs,
        live_fields,
    })
}

/// The task row as the camelCase record `undoData` reads.
fn task_record(t: &TasksRow) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("title".into(), json!(t.title));
    m.insert("description".into(), opt_json(&t.description));
    m.insert("notes".into(), opt_json(&t.notes));
    m.insert("assignedAgentId".into(), opt_json(&t.assigned_agent_id));
    m.insert("milestoneId".into(), opt_json(&t.milestone_id));
    m.insert("position".into(), json!(t.position));
    m.insert("priority".into(), json!(t.priority));
    m
}

fn subtask_record(s: &SubtasksRow) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("title".into(), json!(s.title));
    m.insert("notes".into(), opt_json(&s.notes));
    m.insert("position".into(), json!(s.position));
    m
}

/// The task column of an `UPDATED_TASK_FIELDS` field (`labels` lives in task_labels).
fn task_column(field: &str) -> Option<&'static str> {
    Some(match field {
        "title" => "title",
        "description" => "description",
        "notes" => "notes",
        "assignedAgentId" => "assigned_agent_id",
        "milestoneId" => "milestone_id",
        "position" => "position",
        "priority" => "priority",
        _ => return None,
    })
}

/// The link lists a change writes and its `links.changed` payload (with `before`); `None` when it writes no links.
fn links_write(
    cur_files: &[String],
    cur_commits: &[String],
    f: &Map<String, Value>,
) -> Option<(Links, Map<String, Value>)> {
    if f.get("files").is_none() && f.get("commits").is_none() {
        return None;
    }
    let prev = Links {
        files: cur_files.to_vec(),
        commits: cur_commits.to_vec(),
    };
    let next = Links {
        files: f
            .get("files")
            .map_or_else(|| prev.files.clone(), |v| strings(Some(v))),
        commits: f
            .get("commits")
            .map_or_else(|| prev.commits.clone(), |v| strings(Some(v))),
    };
    let (added, removed) = diff_links(&prev, &next);
    let mut payload = Map::new();
    payload.insert(
        "added".into(),
        serde_json::to_value(added).unwrap_or_default(),
    );
    payload.insert(
        "removed".into(),
        serde_json::to_value(removed).unwrap_or_default(),
    );
    payload.insert(
        "before".into(),
        serde_json::to_value(&prev).unwrap_or_default(),
    );
    Some((next, payload))
}

/// A task's PR list a change writes and its `links.changed` payload (task-level, with `before.prs`).
fn prs_write(cur: &[String], prs: Option<&Value>) -> Option<(Vec<String>, Map<String, Value>)> {
    let prs = strings(Some(prs?));
    let added: Vec<&String> = prs.iter().filter(|u| !cur.contains(u)).collect();
    let removed: Vec<&String> = cur.iter().filter(|u| !prs.contains(u)).collect();
    let side = |list: Vec<&String>| {
        let mut m = Map::new();
        m.insert("files".into(), json!([]));
        m.insert("commits".into(), json!([]));
        if !list.is_empty() {
            m.insert("prs".into(), json!(list));
        }
        Value::Object(m)
    };
    let mut payload = Map::new();
    payload.insert("added".into(), side(added));
    payload.insert("removed".into(), side(removed));
    payload.insert("before".into(), json!({"prs": cur}));
    Some((prs, payload))
}

/// Merges `extra` into `undo.before` (`undo.before = {...undo.before, ...extra}`; a new `before` goes last).
fn add_before(undo: &mut Map<String, Value>, key: &str, value: Value) {
    let mut before = undo
        .get("before")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    before.insert(key.into(), value);
    undo.insert("before".into(), Value::Object(before));
}

impl TimeTravelService {
    /// The board at `at` with its difference to now and the restore preview. NotFound for an unknown project.
    pub async fn board(&self, project_id: &str, at: &str) -> Result<TimeTravelBoard, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut read = conn.begin().await?;
        let st = states(&mut read, project_id, at).await?;
        let plan = plan_restore(at, &st.target, &st.current, &st.refs);
        let project_labels: Vec<TaskLabelRef> = repo::project_labels(&mut read, project_id)
            .await?
            .into_iter()
            .map(|(id, name, color)| {
                Ok(TaskLabelRef {
                    id,
                    name,
                    color: serde_json::from_value(Value::String(color)).map_err(internal)?,
                })
            })
            .collect::<Result<_, AwmError>>()?;
        let live_agent_tasks = self.live_agent_tasks(&mut read, &plan, &st.current).await?;
        read.rollback().await?;
        let (tasks, added) = board_view(&st.target, &st.current, &project_labels);
        Ok(TimeTravelBoard {
            project_id: project_id.to_string(),
            at: at.to_string(),
            now: now(),
            tasks,
            added,
            restore: TimeTravelRestorePreview {
                changes: plan.changes.len() as u64,
                tasks: plan.tasks as u64,
                subtasks: plan.subtasks as u64,
                token: plan.token.clone(),
                unrecoverable: plan
                    .unrecoverable
                    .iter()
                    .take(TIME_TRAVEL_UNRECOVERABLE_MAX)
                    .cloned()
                    .collect(),
                unrecoverable_total: plan.unrecoverable.len() as u64,
                live_agent_tasks,
            },
        })
    }

    /// The project's reconstructed state at `at`. NotFound for an unknown project.
    pub async fn reconstruct(&self, project_id: &str, at: &str) -> Result<BoardState, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut read = conn.begin().await?;
        let st = states(&mut read, project_id, at).await?;
        read.rollback().await?;
        Ok(st.target)
    }

    /// Restores the project's tasks and subtasks to `at` (CONTRACT "Time travel"). Nothing to restore, or a `token`
    /// that is not the current preview's -> Conflict, nothing written. Then writes a copy of the database
    /// (`awm-pre-restore-<ts>.db` in the backup directory; a failure is a Conflict, nothing written) and re-plans and
    /// writes in one IMMEDIATE transaction (a token that changed meanwhile rolls back): the planned writes with the
    /// regular services' activity rows (carrying the replaced values, plus `via: 'restore'`, emitting nothing), then
    /// `project.restored {at, backupPath, changes, tasks, subtasks, counts, affectedTasks, affectedTasksTotal}`, then
    /// the direct messages to live agents holding written tasks. Events after commit, like the regular services:
    /// `task.changed {taskId}` per written task (and per task of a written subtask, with `subtask.changed`), the
    /// waiters' `question.changed`, the dependents' `task.changed`, and one `activity.added`.
    pub async fn restore(
        &self,
        project_id: &str,
        at: &str,
        token: &str,
        opts: RestoreOptions,
    ) -> Result<RestoreBoardResult, AwmError> {
        self.projects.must_get(project_id).await?;
        let db_file = {
            let mut conn = self.ctx.db.pool().acquire().await?;
            let mut read = conn.begin().await?;
            let first = states(&mut read, project_id, at).await?;
            let file = repo::main_db_file(&mut read).await?;
            read.rollback().await?;
            check_plan(
                &plan_restore(at, &first.target, &first.current, &first.refs),
                token,
            )?;
            file
        };
        let Some(db_file) = db_file else {
            return Err(AwmError::Conflict(
                "Cannot back up an in-memory database; nothing was changed".into(),
            ));
        };
        let dir = opts.backup_dir.unwrap_or_else(|| {
            awm_db::backup::backup_dir(std::path::Path::new(&db_file), &awm_db::backup::process_env)
        });
        let backup_path = awm_db::backup::unique_path(&dir.join(format!(
            "awm-pre-restore-{}.db",
            awm_db::backup::timestamp_for_file(Local::now())
        )));
        if let Err(e) = awm_db::backup::backup_db(self.ctx.db.pool(), &backup_path, false).await {
            return Err(AwmError::Conflict(format!(
                "Cannot write the backup {}: {e}; nothing was changed",
                backup_path.display()
            )));
        }
        let backup_path = backup_path.to_string_lossy().to_string();

        let (this, project_id, at, token) = (
            self.clone(),
            project_id.to_string(),
            at.to_string(),
            token.to_string(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let st = states(tx.conn(), &project_id, &at).await?;
                    let plan = plan_restore(&at, &st.target, &st.current, &st.refs);
                    check_plan(&plan, &token)?;
                    let held = this.live_agent_tasks(tx.conn(), &plan, &st.current).await?;
                    let ts = now();
                    for change in &plan.changes {
                        match change.kind {
                            ChangeKind::Task => {
                                this.apply_task(tx, &project_id, change, &st.live_fields, &ts)
                                    .await?
                            }
                            ChangeKind::Subtask => {
                                this.apply_subtask(tx, &project_id, change, &ts).await?
                            }
                        }
                    }
                    // `backupPath` stays in the log (UI, REST); webhooks get the summary only.
                    let mut payload = Map::new();
                    payload.insert("at".into(), json!(at));
                    payload.insert("backupPath".into(), json!(backup_path));
                    payload.extend(restore_summary(&plan, &st.current));
                    this.activity
                        .record(
                            tx,
                            RecordActivityInput::new(
                                project_id.clone(),
                                ActivityType::ProjectRestored,
                                payload,
                            ),
                            RecordActivityOptions {
                                emit: false,
                                is_new: None,
                            },
                        )
                        .await?;
                    // After the restore's own row, so the log reads restore -> messages.
                    let notified_agent_ids =
                        this.notify_holders(tx, &project_id, &at, &held).await?;
                    // The per-entity task.changed / subtask.changed were queued by apply_task / apply_subtask.
                    tx.emit(ServerEvent::new(
                        ServerEventType::ActivityAdded,
                        project_id.clone(),
                    ));
                    Ok(RestoreBoardResult {
                        project_id: project_id.clone(),
                        at: at.clone(),
                        backup_path: backup_path.clone(),
                        changes: plan.changes.len() as u64,
                        tasks: plan.tasks as u64,
                        subtasks: plan.subtasks as u64,
                        notified_agent_ids,
                    })
                })
            })
            .await
    }

    /// Tasks `plan` writes (a task change, or a subtask change of it) whose current assignee is a live agent: not
    /// removed, not stale (`agents.is_stale`). In plan order, one entry per task.
    async fn live_agent_tasks(
        &self,
        conn: &mut SqliteConnection,
        plan: &RestorePlan,
        current: &BoardState,
    ) -> Result<Vec<RestoreLiveTask>, AwmError> {
        let mut task_ids: Vec<&str> = Vec::new();
        for c in &plan.changes {
            let id = c.owner_task_id();
            if !task_ids.contains(&id) {
                task_ids.push(id);
            }
        }
        let holder = |id: &str| {
            current
                .get(id)
                .and_then(|t| t.assigned_agent_id.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let mut holder_ids: Vec<String> = Vec::new();
        for id in &task_ids {
            if let Some(h) = holder(id)
                && !holder_ids.contains(&h)
            {
                holder_ids.push(h);
            }
        }
        if holder_ids.is_empty() {
            return Ok(vec![]);
        }
        let now_ms = Utc::now().timestamp_millis();
        let live: HashMap<String, (String, String)> =
            repo::agents_in(conn, &stringify(&json!(holder_ids)))
                .await?
                .into_iter()
                .map(agent_of)
                .filter(|a| a.removed_at.is_none() && !self.agents.is_stale(a, now_ms))
                .map(|a| (a.id.clone(), (a.id, a.name)))
                .collect();
        Ok(task_ids
            .into_iter()
            .filter_map(|id| {
                let (agent_id, agent_name) = live.get(&holder(id)?)?.clone();
                Some(RestoreLiveTask {
                    task_id: id.to_string(),
                    title: text_of(&current[id].title),
                    agent_id,
                    agent_name,
                })
            })
            .collect())
    }

    /// One direct message per live agent of `held` (from the human, inside the restore's transaction): which of its
    /// tasks the restore changed, and to re-read them. Returns the notified agent ids.
    async fn notify_holders(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        at: &str,
        held: &[RestoreLiveTask],
    ) -> Result<Vec<String>, AwmError> {
        let mut by_agent: Vec<(String, Vec<&RestoreLiveTask>)> = Vec::new();
        for h in held {
            match by_agent.iter_mut().find(|(id, _)| *id == h.agent_id) {
                Some((_, list)) => list.push(h),
                None => by_agent.push((h.agent_id.clone(), vec![h])),
            }
        }
        for (agent_id, list) in &by_agent {
            let shown: Vec<String> = list
                .iter()
                .take(MESSAGE_TASKS_MAX)
                .map(|h| format!("\"{}\" ({})", h.title, h.task_id))
                .collect();
            let more = list.len() - shown.len();
            let text = format!(
                "The board was restored to {at} (time travel). The restore changed {}: {}{}. Re-read them with get_task before you continue (status, assignment, subtasks or notes may differ).",
                if list.len() == 1 {
                    "a task you hold"
                } else {
                    "tasks you hold"
                },
                shown.join(", "),
                if more > 0 {
                    format!(" and {more} more")
                } else {
                    String::new()
                },
            );
            self.post_in(tx, project_id, agent_id, &text).await?;
        }
        Ok(by_agent.into_iter().map(|(id, _)| id).collect())
    }

    /// STAND-IN (messages: `post({projectId, toAgentId, text})` without an actor, inside the caller's transaction;
    /// `MessagesService::post` opens its own): a message from the request's human to `to_agent_id`, the retention
    /// prune, `message.posted` and `message.changed`.
    async fn post_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        to_agent_id: &str,
        text: &str,
    ) -> Result<(), AwmError> {
        let recipient = awm_db::repo::agents::get(tx.conn(), to_agent_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", to_agent_id, None))?;
        if recipient.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Recipient {} belongs to another project",
                recipient.id
            )));
        }
        let human = current_user();
        let row = awm_db::repo::messages::insert(
            tx.conn(),
            &MessagesRow {
                seq: 0,
                id: new_id(),
                project_id: project_id.to_string(),
                from_agent_id: None,
                from_name: human.as_ref().map(|h| h.name.clone()),
                to_agent_id: Some(recipient.id.clone()),
                to_name: Some(recipient.name.clone()),
                text: text.to_string(),
                created_at: now(),
                from_user_id: human.as_ref().map(|h| h.id.clone()),
            },
        )
        .await?;
        let cutoff_ms =
            Utc::now().timestamp_millis() - MESSAGE_RETENTION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
        let cutoff = iso(DateTime::<Utc>::from_timestamp_millis(cutoff_ms).unwrap_or_default());
        awm_db::repo::messages::delete_older(tx.conn(), project_id, &cutoff).await?;
        awm_db::repo::messages::delete_beyond_newest(
            tx.conn(),
            project_id,
            MESSAGE_RETENTION_MAX_PER_PROJECT,
        )
        .await?;
        let mut payload = Map::new();
        payload.insert("messageId".into(), json!(row.id));
        payload.insert("toAgentId".into(), json!(row.to_agent_id));
        payload.insert("toName".into(), json!(row.to_name));
        payload.insert(
            "text".into(),
            json!(truncate(&row.text, MESSAGE_ACTIVITY_TEXT_MAX)),
        );
        self.activity
            .record(
                tx,
                RecordActivityInput::new(project_id, ActivityType::MessagePosted, payload),
                RecordActivityOptions::default(),
            )
            .await?;
        tx.emit(ServerEvent::new(
            ServerEventType::MessageChanged,
            project_id,
        ));
        Ok(())
    }

    /// Records one restore row (`via: 'restore'` appended, no event).
    async fn rec(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: &str,
        subtask_id: Option<&str>,
        activity_type: ActivityType,
        mut payload: Map<String, Value>,
    ) -> Result<(), AwmError> {
        payload.insert("via".into(), json!("restore"));
        let mut input = RecordActivityInput::new(project_id, activity_type, payload);
        input.task_id = Some(task_id.to_string());
        input.subtask_id = subtask_id.map(str::to_string);
        self.activity
            .record(
                tx,
                input,
                RecordActivityOptions {
                    emit: false,
                    is_new: None,
                },
            )
            .await?;
        Ok(())
    }

    /// Replaces the task's label set with `ids`, like `tasks.update` does. Returns the added / removed label names
    /// (the `task.updated` payload's `labels`) and the replaced ids, sorted (its `before.labels`).
    async fn write_labels(
        &self,
        conn: &mut SqliteConnection,
        task_id: &str,
        ids: &[String],
        ts: &str,
    ) -> Result<(Vec<String>, Vec<String>, Vec<String>), AwmError> {
        let present = repo::task_labels_named(conn, task_id).await?;
        let removed: Vec<&(String, String)> =
            present.iter().filter(|(id, _)| !ids.contains(id)).collect();
        let added_ids: Vec<&String> = ids
            .iter()
            .filter(|id| !present.iter().any(|(p, _)| p == *id))
            .collect();
        if !removed.is_empty() {
            let gone: Vec<&String> = removed.iter().map(|(id, _)| id).collect();
            repo::delete_task_labels(conn, task_id, &stringify(&json!(gone))).await?;
        }
        for label_id in &added_ids {
            repo::insert_task_label(conn, task_id, label_id, ts).await?;
        }
        let names: HashMap<String, String> = if added_ids.is_empty() {
            HashMap::new()
        } else {
            repo::label_names(conn, &stringify(&json!(added_ids)))
                .await?
                .into_iter()
                .collect()
        };
        Ok((
            added_ids
                .iter()
                .map(|id| names.get(*id).cloned().unwrap_or_else(|| (*id).clone()))
                .collect(),
            removed.iter().map(|(_, name)| name.clone()).collect(),
            sorted(present.iter().map(|(id, _)| id.clone())),
        ))
    }

    /// The custom field value changes that make the task's values of the live fields equal `target` (stored form; a
    /// field missing from `target` is unset), written. Values of other fields are untouched.
    async fn write_field_values(
        &self,
        conn: &mut SqliteConnection,
        task_id: &str,
        target: &Map<String, Value>,
        live: &[CustomField],
        ts: &str,
    ) -> Result<Vec<FieldChange>, AwmError> {
        let ids: Vec<String> = live.iter().map(|f| f.id.clone()).collect();
        let stored = stored_field_values(conn, task_id, Some(&ids)).await?;
        let mut changes = Vec::new();
        for field in live {
            let from = stored
                .get(&field.id)
                .and_then(|row| decode_field_value(field.field_type, row));
            let to = target
                .get(&field.id)
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value::<FieldValue>(v.clone()).ok());
            if !same_field_value(from.as_ref(), to.as_ref()) {
                changes.push(FieldChange {
                    field: field.clone(),
                    from,
                    to,
                });
            }
        }
        apply_field_changes(conn, task_id, &changes, ts).await?;
        Ok(changes)
    }

    /// Writes one task change; see `restore`. Queues the events of the regular services: `task.changed` for the task,
    /// `question.changed` for its open questions when it goes to / comes back from the trash, and `task.changed` for
    /// the tasks waiting on it when it enters / leaves the trash or crosses `done`.
    async fn apply_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        change: &RestoreChange,
        live_fields: &[CustomField],
        ts: &str,
    ) -> Result<(), AwmError> {
        let f = &change.fields;
        let cur = repo::task_row(tx.conn(), &change.id)
            .await?
            .ok_or_else(|| AwmError::not_found("Task", &change.id, None))?;
        let cur_files = json_list(&cur.files);
        let cur_commits = json_list(&cur.commits);
        let cur_prs = json_list(&cur.prs);
        let mut set: Vec<(&'static str, Bind)> = Vec::new();
        let tid = cur.id.clone();
        let deleted = f.get("deleted").and_then(Value::as_bool);
        if deleted == Some(false) {
            set.push(("deleted_at", Bind::Null));
            self.rec(
                tx,
                project_id,
                &tid,
                None,
                ActivityType::TaskRestored,
                obj(json!({"title": cur.title})),
            )
            .await?;
        }
        let to_status = f
            .get("status")
            .map(|v| v.as_str().unwrap_or_default().to_string());
        if let Some(to) = &to_status {
            set.push(("status", Bind::Text(to.clone())));
            // Like a status change: leaving a DoD status (done, in_review) clears the DoD check, becoming one
            // snapshots it unconfirmed (plan_restore never targets in_review without the review gate).
            let dod = if is_dod(to) {
                super::tasks::standins::project_in(tx.conn(), project_id)
                    .await?
                    .definition_of_done
            } else {
                vec![]
            };
            let cur_check: Option<DodCheck> = match cur.dod_check.as_deref() {
                Some(d) => serde_json::from_str(d).map_err(internal)?,
                None => None,
            };
            let dod_check = dod_on_status_change(&cur.status, cur_check.as_ref(), to, &dod, ts)?;
            if let Some(next) = &dod_check {
                set.push((
                    "dod_check",
                    match next {
                        Some(c) => {
                            Bind::Text(stringify(&serde_json::to_value(c).map_err(internal)?))
                        }
                        None => Bind::Null,
                    },
                ));
            }
            let mut payload = obj(json!({"from": cur.status, "to": f["status"]}));
            payload.extend(dod_summary(dod_check.as_ref().and_then(Option::as_ref)));
            self.rec(
                tx,
                project_id,
                &tid,
                None,
                ActivityType::TaskStatusChanged,
                payload,
            )
            .await?;
        }
        let updated: Vec<&str> = UPDATED_TASK_FIELDS
            .iter()
            .copied()
            .filter(|k| f.contains_key(*k))
            .collect();
        // Custom field values, like a PATCH of `fieldValues`: in the same `task.updated` row (`'fields'`, display
        // diff, `before.fields`). No required-field check: a restore may clear a required value.
        let field_changes = match f.get("fields") {
            Some(v) => {
                let target = v.as_object().cloned().unwrap_or_default();
                self.write_field_values(tx.conn(), &tid, &target, live_fields, ts)
                    .await?
            }
            None => vec![],
        };
        if !updated.is_empty() || !field_changes.is_empty() {
            // Columns of the task row; the label set lives in task_labels (`write_labels`).
            let columns: Vec<&str> = updated.iter().copied().filter(|k| *k != "labels").collect();
            for k in &columns {
                if let Some(col) = task_column(k) {
                    set.push((col, bind(&f[*k])));
                }
            }
            let notes_version_id = if columns.contains(&"notes") {
                self.note_versions
                    .snapshot(
                        tx,
                        NoteTarget {
                            task_id: &tid,
                            subtask_id: None,
                        },
                        cur.notes.as_deref(),
                        &Actor::default(),
                    )
                    .await?
            } else {
                None
            };
            let mut undo = undo_data(&task_record(&cur), &columns, notes_version_id.as_deref());
            let mut payload = Map::new();
            let mut changed: Vec<Value> = updated.iter().map(|k| json!(k)).collect();
            if !field_changes.is_empty() {
                changed.push(json!("fields"));
            }
            payload.insert("changed".into(), Value::Array(changed));
            if let Some(labels) = f.get("labels") {
                let (added, removed, before) = self
                    .write_labels(tx.conn(), &tid, &strings(Some(labels)), ts)
                    .await?;
                payload.insert("labels".into(), json!({"added": added, "removed": removed}));
                add_before(&mut undo, "labels", json!(before));
            }
            if !field_changes.is_empty() {
                payload.insert(
                    "fields".into(),
                    Value::Object(field_diff_payload(&field_changes)),
                );
                let before: Map<String, Value> = field_changes
                    .iter()
                    .map(|c| (c.field.id.clone(), field_json(c.from.clone())))
                    .collect();
                add_before(&mut undo, "fields", Value::Object(before));
            }
            if let Some(to) = f.get("milestoneId") {
                payload.insert(
                    "milestoneId".into(),
                    json!({"from": cur.milestone_id, "to": to}),
                );
            }
            payload.extend(undo);
            self.rec(
                tx,
                project_id,
                &tid,
                None,
                ActivityType::TaskUpdated,
                payload,
            )
            .await?;
        }
        if let Some((next, payload)) = links_write(&cur_files, &cur_commits, f) {
            set.push(("files", list_bind(&next.files)));
            set.push(("commits", list_bind(&next.commits)));
            let mut p = obj(json!({"subtaskId": null}));
            p.extend(payload);
            self.rec(tx, project_id, &tid, None, ActivityType::LinksChanged, p)
                .await?;
        }
        if let Some((prs, payload)) = prs_write(&cur_prs, f.get("prs")) {
            set.push(("prs", list_bind(&prs)));
            let mut p = obj(json!({"subtaskId": null}));
            p.extend(payload);
            self.rec(tx, project_id, &tid, None, ActivityType::LinksChanged, p)
                .await?;
        }
        if let Some(archived) = f.get("archived") {
            let archived = archived.as_bool().unwrap_or(false);
            set.push((
                "archived_at",
                if archived {
                    Bind::Text(ts.to_string())
                } else {
                    Bind::Null
                },
            ));
            if archived {
                self.rec(
                    tx,
                    project_id,
                    &tid,
                    None,
                    ActivityType::TaskArchived,
                    obj(json!({"auto": false})),
                )
                .await?;
            } else {
                self.rec(
                    tx,
                    project_id,
                    &tid,
                    None,
                    ActivityType::TaskUnarchived,
                    obj(json!({"reason": "restore"})),
                )
                .await?;
            }
        }
        if let Some(blocked_by) = f.get("blockedBy") {
            let blocked_by = strings(Some(blocked_by));
            let present = repo::prerequisites(tx.conn(), &tid).await?;
            let added: Vec<&String> = blocked_by
                .iter()
                .filter(|id| !present.contains(id))
                .collect();
            let removed: Vec<&String> = present
                .iter()
                .filter(|id| !blocked_by.contains(id))
                .collect();
            if !removed.is_empty() {
                repo::delete_prerequisites(tx.conn(), &tid, &stringify(&json!(removed))).await?;
            }
            for id in &added {
                repo::insert_prerequisite(tx.conn(), &tid, id, ts).await?;
            }
            self.rec(
                tx,
                project_id,
                &tid,
                None,
                ActivityType::TaskDependenciesChanged,
                obj(json!({"added": added, "removed": removed})),
            )
            .await?;
        }
        if deleted == Some(true) {
            set.push(("deleted_at", Bind::Text(ts.to_string())));
            let title = f
                .get("title")
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(cur.title));
            self.rec(
                tx,
                project_id,
                &tid,
                None,
                ActivityType::TaskDeleted,
                obj(json!({"title": title})),
            )
            .await?;
        }
        repo::update_task(tx.conn(), &tid, ts, &set).await?;
        // Agent cleanup (CONTRACT "Agent cleanup"): a removed assignee that gets an open task back (assigned, reopened
        // from done / in_review, or back from the trash) is restored, like the regular services do. A task in review
        // is finished work waiting for the human. A restore never removes an agent.
        let assignee: Option<String> = match f.get("assignedAgentId") {
            Some(v) => v.as_str().map(str::to_string),
            None => cur.assigned_agent_id.clone(),
        };
        let gave_work = f.contains_key("assignedAgentId")
            || (to_status.is_some() && is_dod(&cur.status))
            || deleted == Some(false);
        let status_after = to_status.clone().unwrap_or_else(|| cur.status.clone());
        let open = !is_dod(&status_after) && deleted.map_or(cur.deleted_at.is_none(), |d| !d);
        if let Some(a) = assignee.filter(|a| !a.is_empty())
            && gave_work
            && open
        {
            self.agents.restore_if_working(tx, &a).await?;
        }

        emit_task_changed(
            tx,
            project_id,
            &tid,
            status_of(&status_after),
            status_of(&cur.status),
        )
        .await?;
        let trash_moved = f.contains_key("deleted");
        if trash_moved {
            self.questions
                .emit_open_for_task(tx, &tid, project_id)
                .await?;
        }
        if trash_moved || (to_status.is_some() && (cur.status == "done" || status_after == "done"))
        {
            for id in dependent_ids(tx.conn(), &tid).await? {
                emit_task_changed(tx, project_id, &id, None, None).await?;
            }
        }
        Ok(())
    }

    /// Writes one subtask change; see `restore`. Never promotes the parent. Queues `subtask.changed` + `task.changed`
    /// for its task.
    async fn apply_subtask(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        change: &RestoreChange,
        ts: &str,
    ) -> Result<(), AwmError> {
        let f = &change.fields;
        let task_id = change.owner_task_id().to_string();
        let cur = repo::subtask_row(tx.conn(), &change.id)
            .await?
            .ok_or_else(|| AwmError::not_found("Subtask", &change.id, None))?;
        let sid = cur.id.clone();
        let mut set: Vec<(&'static str, Bind)> = Vec::new();
        let deleted = f.get("deleted").and_then(Value::as_bool);
        if deleted == Some(false) {
            set.push(("deleted_at", Bind::Null));
            self.rec(
                tx,
                project_id,
                &task_id,
                Some(&sid),
                ActivityType::SubtaskRestored,
                obj(json!({"title": cur.title})),
            )
            .await?;
        }
        if let Some(to) = f.get("status") {
            set.push(("status", bind(to)));
            self.rec(
                tx,
                project_id,
                &task_id,
                Some(&sid),
                ActivityType::SubtaskStatusChanged,
                obj(json!({"from": cur.status, "to": to})),
            )
            .await?;
        }
        let updated: Vec<&str> = UPDATED_SUBTASK_FIELDS
            .iter()
            .copied()
            .filter(|k| f.contains_key(*k))
            .collect();
        if !updated.is_empty() {
            for k in &updated {
                let col = match *k {
                    "title" => "title",
                    "notes" => "notes",
                    _ => "position",
                };
                set.push((col, bind(&f[*k])));
            }
            let notes_version_id = if updated.contains(&"notes") {
                self.note_versions
                    .snapshot(
                        tx,
                        NoteTarget {
                            task_id: &task_id,
                            subtask_id: Some(&sid),
                        },
                        cur.notes.as_deref(),
                        &Actor::default(),
                    )
                    .await?
            } else {
                None
            };
            let mut payload = obj(json!({"changed": updated}));
            payload.extend(undo_data(
                &subtask_record(&cur),
                &updated,
                notes_version_id.as_deref(),
            ));
            self.rec(
                tx,
                project_id,
                &task_id,
                Some(&sid),
                ActivityType::SubtaskUpdated,
                payload,
            )
            .await?;
        }
        if let Some((next, payload)) =
            links_write(&json_list(&cur.files), &json_list(&cur.commits), f)
        {
            set.push(("files", list_bind(&next.files)));
            set.push(("commits", list_bind(&next.commits)));
            let mut p = obj(json!({"subtaskId": sid}));
            p.extend(payload);
            self.rec(
                tx,
                project_id,
                &task_id,
                Some(&sid),
                ActivityType::LinksChanged,
                p,
            )
            .await?;
        }
        if deleted == Some(true) {
            set.push(("deleted_at", Bind::Text(ts.to_string())));
            let title = f
                .get("title")
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(cur.title));
            self.rec(
                tx,
                project_id,
                &task_id,
                Some(&sid),
                ActivityType::SubtaskDeleted,
                obj(json!({"title": title})),
            )
            .await?;
        }
        repo::update_subtask(tx.conn(), &sid, ts, &set).await?;
        repo::update_task(tx.conn(), &task_id, ts, &[]).await?;
        let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, project_id);
        e.task_id = Some(task_id.clone());
        e.subtask_id = Some(sid);
        tx.emit(e);
        emit_task_changed(tx, project_id, &task_id, None, None).await?;
        Ok(())
    }
}

/// Nothing to restore, or a token that is not the current preview's -> Conflict.
fn check_plan(plan: &RestorePlan, token: &str) -> Result<(), AwmError> {
    if plan.changes.is_empty() {
        return Err(AwmError::Conflict(
            "Nothing to restore: the board already matches that moment".into(),
        ));
    }
    if plan.token != token {
        return Err(AwmError::Conflict(
            "The board changed since the preview; review the changes again before restoring".into(),
        ));
    }
    Ok(())
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => stringify(other),
    }
}

#[cfg(test)]
mod tests;
