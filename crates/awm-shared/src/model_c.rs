//! Port of `packages/shared/src/index.ts` lines 4993-6761 (AWM-718, part C): pagination, workers, task/subtask/note/
//! question/message request types, global overview, metrics, session timeline, time travel, changelog export.
//!
//! Conventions: ids and timestamps are `String`; zod `.nullable()` = `Option<T>` (always serialized, `null`), zod
//! `.optional()` = `Option<T>` with `skip_serializing_if`, `.nullable().optional()` = `Option<Option<T>>` (absent vs
//! `null`, module `dopt`). Request schemas keep their zod limits in the `validate_*` functions (first issue, zod v4
//! message text). Query-string coercion (`z.coerce`, `stringbool`, `emptyAsAbsent`) is the HTTP layer's job: the query
//! structs here hold the already-coerced values. Pure functions of index.ts (`overviewGroupOf`, `resolve*Window`,
//! `subtaskSpecOf`, ...) live in `helpers.rs`.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

type Id = String;
type Timestamp = String;
type Obj = BTreeMap<String, Value>;
type R = Result<(), String>;

// ---- Types owned by other ranges. Aliases so the orchestrator wires each with one line. ----
// TODO(link): crate::model_a::Status
type Status = String;
// TODO(link): crate::model_a::Priority
type Priority = String;
// TODO(link): crate::model_a::SubtaskStatus
type SubtaskStatus = String;
// TODO(link): crate::model_a::SubtaskModel (opus | sonnet | haiku)
type SubtaskModel = String;
// TODO(link): crate::model_a::Estimate (S | M | L | XL | minutes)
type Estimate = Value;
// TODO(link): crate::model_b::Agent (flattened where zod `.extend`s it)
type Agent = Obj;
// TODO(link): crate::model_b::TaskWithCounts / TaskCard / TaskGraphNode / MilestoneWithCounts
type TaskWithCounts = Obj;
type TaskCard = Obj;
type TaskGraphNode = Obj;
type MilestoneWithCounts = Obj;
// TODO(link): crate::model_b::MilestoneForecastSummary
type MilestoneForecastSummary = Obj;
// TODO(link): crate::model_b::Question / NoteEntry / TaskAgentRef / SubtaskCounts / TaskLabelRef / FieldValue
type Question = Obj;
type NoteEntry = Value;
type TaskAgentRef = Value;
type SubtaskCounts = Value;
type TaskLabelRef = Value;
type FieldValue = Value;
// TODO(link): crate::model_b::HandoffFeedbackStats
type HandoffFeedbackStats = Value;
// TODO(link): crate::model_b::AgentCredentialFields (flattened)
type AgentCredentialFields = Obj;
// TODO(link): crate::model_b::{SummaryInput, CommitMetaInput, CriteriaTexts, TemplateParamValues, FieldValuesById,
// FieldValuesByName, EffortInput, PrMatchedIn, QuestionKind, QuestionStatus}; their own limits are enforced there.
type SummaryInput = Value;
type CommitMetaInput = Value;
type EffortInput = Value;

// Constants of other ranges that request validation here needs (single definition lives there).
const MAX_DEPENDENCIES: usize = 20; // TODO(link): crate::model_a::MAX_DEPENDENCIES
const MAX_DOD_ITEMS: usize = 20; // TODO(link)
const MAX_QUESTION_OPTIONS: usize = 6; // TODO(link)
const MAX_QUESTION_OPTION_LENGTH: usize = 80; // TODO(link)
const USER_NAME_MAX: usize = 40; // TODO(link)
const MESSAGE_TEXT_MAX: usize = 2000; // TODO(link)
const READ_MESSAGES_MAX_LIMIT: i64 = 100; // TODO(link)
const NOTE_ENTRIES_PAGE_DEFAULT: i64 = 50; // TODO(link)
const NOTE_ENTRIES_PAGE_MAX: i64 = 200; // TODO(link)
const LINK_FILES_PER_ENTITY: usize = 200; // TODO(link): LINK_LIMITS
const LINK_COMMITS_PER_ENTITY: usize = 100;
const LINK_PRS_PER_ENTITY: usize = 20;
const LINK_FILES_PER_CALL: usize = 100;
const LINK_COMMITS_PER_CALL: usize = 50;
const LINK_PRS_PER_CALL: usize = 20;

macro_rules! structs {
    ($($i:item)*) => { $(
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
        #[serde(rename_all = "camelCase")]
        $i
    )* };
}

/// `Option<Option<T>>` for zod `.nullable().optional()`: absent = `None`, `null` = `Some(None)`.
mod dopt {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    pub fn serialize<T: Serialize, S: Serializer>(
        v: &Option<Option<T>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        match v {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }
    pub fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

// ---- zod-style limit checks (message text of zod v4) ----
fn s_len(n: usize, min: usize, max: usize) -> R {
    if n < min {
        Err(format!(
            "Too small: expected string to have >={min} characters"
        ))
    } else if n > max {
        Err(format!(
            "Too big: expected string to have <={max} characters"
        ))
    } else {
        Ok(())
    }
}
fn a_len(n: usize, min: usize, max: usize) -> R {
    if n < min {
        Err(format!("Too small: expected array to have >={min} items"))
    } else if n > max {
        Err(format!("Too big: expected array to have <={max} items"))
    } else {
        Ok(())
    }
}
fn i_rng(n: i64, min: i64, max: i64) -> R {
    if n < min {
        Err(format!("Too small: expected number to be >={min}"))
    } else if n > max {
        Err(format!("Too big: expected number to be <={max}"))
    } else {
        Ok(())
    }
}
fn chars(s: &str) -> usize {
    s.chars().count()
}
fn trimmed(s: &str) -> usize {
    s.trim().chars().count()
}
fn opt_s(s: &Option<String>, min: usize, max: usize) -> R {
    s.as_deref().map_or(Ok(()), |s| s_len(chars(s), min, max))
}
fn opt_a<T>(a: &Option<Vec<T>>, min: usize, max: usize) -> R {
    a.as_ref().map_or(Ok(()), |a| a_len(a.len(), min, max))
}
fn dopt_s(s: &Option<Option<String>>, max: usize) -> R {
    match s {
        Some(Some(s)) => s_len(chars(s), 0, max),
        _ => Ok(()),
    }
}
fn sha_matches(a: &str, b: &str) -> bool {
    // TODO(link): crate::helpers::sha_matches
    let (x, y) = (a.trim().to_lowercase(), b.trim().to_lowercase());
    x.starts_with(&y) || y.starts_with(&x)
}
fn is_date(s: &str) -> bool {
    s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
}

// ===========================================================================
// Pagination
// ===========================================================================

pub const TASK_PAGE_DEFAULT_LIMIT: i64 = 50;
pub const TASK_PAGE_MAX_LIMIT: i64 = 200;
fn d_task_page_limit() -> i64 {
    TASK_PAGE_DEFAULT_LIMIT
}
fn d_position() -> String {
    "position".into()
}

structs! {
    /// `GET /api/projects/:id/tasks/page`: the task list filters (`filter`, TODO(link) TaskFilterBase fields) plus paging.
    pub struct TaskPageQuery {
        #[serde(flatten)]
        pub filter: Obj,
        #[serde(default = "d_task_page_limit")]
        pub limit: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub orphaned: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub needs_input: Option<bool>,
        /// `position` | `priority` | `due` | `field:<fieldId>`. TODO(link): TaskPageSort
        #[serde(default = "d_position")]
        pub sort: String,
        /// `card` | `graph`; absent = full items. TODO(link): TaskListView
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub view: Option<String>,
    }
    /// A task page for one item type (`items`, `nextCursor`, `total`).
    pub struct TaskPageOf<T> {
        pub items: Vec<T>,
        pub next_cursor: Option<String>,
        pub total: i64,
    }
    /// `GET /api/agents` and `GET /api/projects/:id/agents`.
    pub struct ListAgentsQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_removed: Option<bool>,
    }
}
pub type TaskPage = TaskPageOf<TaskWithCounts>;
pub type TaskCardPage = TaskPageOf<TaskCard>;
pub type TaskGraphPage = TaskPageOf<TaskGraphNode>;

pub fn validate_task_page_query(v: &TaskPageQuery) -> R {
    i_rng(v.limit, 1, TASK_PAGE_MAX_LIMIT)?;
    opt_s(&v.cursor, 0, 1000)
}

// ===========================================================================
// Workers
// ===========================================================================

pub const WORKER_PHASES: [&str; 9] = [
    "claim", "worktree", "agent", "gates", "push", "pr", "review", "waiting", "paused",
];
pub const WORKER_OUTCOMES: [&str; 7] = [
    "in_review",
    "failed",
    "timeout",
    "interrupted",
    "stopped",
    "usage_limit",
    "abandoned",
];
/// Outcomes that count as an attempt.
pub const WORKER_COUNTED_OUTCOMES: [&str; 3] = ["failed", "timeout", "abandoned"];
pub const WORKER_DEFAULT_LABEL: &str = "ready-for-agent";
pub const WORKER_DEFAULT_MAX_ATTEMPTS: i64 = 3;
pub const WORKER_DEFAULT_STEP_TIMEOUT_MIN: i64 = 30;
pub const WORKER_DEFAULT_RUN_TIMEOUT_MIN: i64 = 90;
pub const WORKER_DEFAULT_POLL_SEC: i64 = 30;
pub const WORKER_DEFAULT_SILENCE_WARN_MIN: i64 = 5;
pub const WORKER_DEFAULT_PERMISSION_MODE: &str = "auto";
pub const WORKER_MAX_CONCURRENCY: i64 = 8;
pub const WORKER_ERROR_MAX: usize = 2000;
pub const WORKER_RECENT_RUNS: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkerPhase {
    Claim,
    Worktree,
    Agent,
    Gates,
    Push,
    Pr,
    Review,
    Waiting,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkerOutcome {
    InReview,
    Failed,
    Timeout,
    Interrupted,
    Stopped,
    UsageLimit,
    Abandoned,
}

structs! {
    /// One attempt of a worker on a task (a `worker_runs` row).
    pub struct WorkerRun {
        pub id: Id,
        pub agent_id: Id,
        pub project_id: Id,
        pub task_id: Id,
        pub attempt: i64,
        pub phase: WorkerPhase,
        pub phase_at: Timestamp,
        pub last_output_at: Option<Timestamp>,
        pub branch: Option<String>,
        pub worktree: Option<String>,
        pub session_id: Option<String>,
        pub pr_url: Option<String>,
        pub outcome: Option<WorkerOutcome>,
        pub error: Option<String>,
        pub exit_code: Option<i64>,
        pub escalated: bool,
        pub started_at: Timestamp,
        pub finished_at: Option<Timestamp>,
    }
    /// A worker's run with its task title and key.
    pub struct WorkerCurrentRun {
        #[serde(flatten)]
        pub run: WorkerRun,
        pub task_title: String,
        pub task_key: Option<String>,
    }
    /// A worker slot as listed by `GET /api/workers`.
    pub struct Worker {
        pub agent: Agent,
        pub project_id: Id,
        pub host: String,
        pub slot: i64,
        pub pid: Option<i64>,
        pub version: String,
        pub label_id: Option<Id>,
        pub label_name: Option<String>,
        pub config: Obj,
        pub started_at: Timestamp,
        pub stopped_at: Option<Timestamp>,
        pub current_run: Option<WorkerCurrentRun>,
        #[serde(default)]
        pub recent_runs: Vec<WorkerCurrentRun>,
    }
    /// `POST /api/workers/register`.
    pub struct RegisterWorkerInput {
        pub project: String,
        pub host: String,
        pub slot: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub pid: Option<i64>,
        pub version: String,
        /// Marker label name. TODO(link): LabelName limits live with model_b.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub config: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub root_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub protocol_version: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub repo_url: Option<String>,
    }
    pub struct RegisterWorkerResult {
        pub agent_id: Id,
        pub agent_name: String,
        pub project_id: Id,
        pub review_required: bool,
        pub label_id: Option<Id>,
        #[serde(flatten)]
        pub credentials: AgentCredentialFields,
    }
    /// `POST /api/workers/:agentId/runs`.
    pub struct StartWorkerRunInput {
        pub task_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub worktree: Option<String>,
    }
    /// `PATCH /api/worker-runs/:id`: at least one field.
    pub struct UpdateWorkerRunInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub phase: Option<WorkerPhase>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub last_output_at: Option<Timestamp>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub worktree: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub pr_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub outcome: Option<WorkerOutcome>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub escalated: Option<bool>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<i64>")]
        pub exit_code: Option<Option<i64>>,
    }
    /// `POST /api/workers/:agentId/stopped`.
    pub struct WorkerStoppedInput {
        pub reason: String,
    }
    /// `GET /api/workers`.
    pub struct WorkersQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub project_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_stopped: Option<bool>,
    }
    /// `GET /api/projects/:id/tasks/index`.
    pub struct TaskIndexQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_archived: Option<bool>,
    }
    pub struct TaskIndexEntry {
        pub id: Id,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub key: Option<Option<String>>,
        pub title: String,
        pub status: Status,
        pub archived_at: Option<Timestamp>,
        pub priority: Priority,
        pub assigned_agent_id: Option<Id>,
        pub parent_id: Option<Id>,
        pub milestone_id: Option<Id>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub sprint_id: Option<Option<Id>>,
        pub label_ids: Vec<Id>,
        /// Values of live groupable custom fields (choice option id or boolean) by field id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<BTreeMap<Id, Value>>,
    }
    pub struct TaskIndexCounts {
        pub all: i64,
        pub todo: i64,
        #[serde(rename = "in_progress")]
        pub in_progress: i64,
        #[serde(rename = "in_review")]
        pub in_review: i64,
        pub blocked: i64,
        pub done: i64,
        pub orphaned: i64,
        pub needs_input: i64,
        pub archived: i64,
    }
    pub struct TaskIndex {
        pub tasks: Vec<TaskIndexEntry>,
        pub counts: TaskIndexCounts,
    }
    /// `GET /api/projects/:id/activity`.
    pub struct ProjectActivityQuery {
        #[serde(default = "d_50")]
        pub limit: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub before: Option<Id>,
    }
    /// `GET /api/tasks/:id/activity`.
    pub struct TaskActivityQuery {
        #[serde(default = "d_50")]
        pub limit: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub before: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_deleted: Option<bool>,
    }
    /// `GET /api/projects/:id/milestones/page`.
    pub struct MilestonesPageQuery {
        #[serde(default = "d_10")]
        pub limit: i64,
        #[serde(default)]
        pub offset: i64,
    }
    pub struct MilestonePageItem {
        #[serde(flatten)]
        pub milestone: MilestoneWithCounts,
        /// ETA / risk; null without a due date or open work. Optional for older servers.
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<MilestoneForecastSummary>")]
        pub forecast: Option<Option<MilestoneForecastSummary>>,
    }
    pub struct MilestonesPage {
        pub items: Vec<MilestonePageItem>,
        pub total: i64,
    }
}
fn d_50() -> i64 {
    50
}
fn d_10() -> i64 {
    10
}

pub fn validate_register_worker_input(v: &RegisterWorkerInput) -> R {
    s_len(chars(&v.project), 1, 200)?;
    s_len(trimmed(&v.host), 1, 100)?;
    i_rng(v.slot, 1, WORKER_MAX_CONCURRENCY)?;
    if let Some(p) = v.pid {
        i_rng(p, 0, i64::MAX)?;
    }
    s_len(chars(&v.version), 1, 100)?;
    opt_s(&v.root_path, 0, 1000)?;
    if let Some(p) = v.protocol_version {
        i_rng(p, 0, 1000)?;
    }
    v.repo_url
        .as_deref()
        .map_or(Ok(()), |s| s_len(trimmed(s), 0, 500))
}
pub fn validate_start_worker_run_input(v: &StartWorkerRunInput) -> R {
    opt_s(&v.branch, 1, 500)?;
    opt_s(&v.worktree, 1, 1000)
}
pub fn validate_update_worker_run_input(v: &UpdateWorkerRunInput) -> R {
    opt_s(&v.session_id, 1, 200)?;
    opt_s(&v.branch, 1, 500)?;
    opt_s(&v.worktree, 1, 1000)?;
    opt_s(&v.pr_url, 1, 500)?;
    opt_s(&v.error, 0, WORKER_ERROR_MAX)?;
    let any = v.phase.is_some()
        || v.last_output_at.is_some()
        || v.session_id.is_some()
        || v.branch.is_some()
        || v.worktree.is_some()
        || v.pr_url.is_some()
        || v.outcome.is_some()
        || v.error.is_some()
        || v.escalated.is_some()
        || v.exit_code.is_some();
    if any {
        Ok(())
    } else {
        Err("At least one field is required".into())
    }
}
pub fn validate_worker_stopped_input(v: &WorkerStoppedInput) -> R {
    s_len(chars(&v.reason), 1, 500)
}
pub fn validate_project_activity_query(v: &ProjectActivityQuery) -> R {
    i_rng(v.limit, 1, 500)
}
pub fn validate_task_activity_query(v: &TaskActivityQuery) -> R {
    i_rng(v.limit, 1, 200)
}
pub fn validate_milestones_page_query(v: &MilestonesPageQuery) -> R {
    i_rng(v.limit, 1, 100)?;
    i_rng(v.offset, 0, 9_007_199_254_740_991)
}

// ===========================================================================
// Task / subtask / note / question / message requests
// ===========================================================================

/// A step of a create input: its title, or `{title, estimate, model}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum SubtaskSpec {
    Title(String),
    Full(SubtaskSpecFull),
}

pub const MAX_BULK_TASKS: usize = 200;
pub const BULK_TASK_KEY_MAX: usize = 64;
pub const CLONE_TITLE_PREFIX: &str = "Copy: ";
pub const RETURN_COMMENT_MAX: usize = 2000;
pub const NOTE_VERSIONS_PER_TARGET: usize = 20;
pub const AGENT_ANSWERS_LIMIT: usize = 20;
pub const ALL_QUESTIONS_LIMIT_DEFAULT: i64 = 200;
pub const ALL_QUESTIONS_LIMIT_MAX: i64 = 500;
pub const READ_MESSAGES_MARK_READ_MODES: [&str; 2] = ["page", "all"];
pub const READ_MESSAGES_KINDS: [&str; 3] = ["direct", "broadcast", "all"];
pub const READ_MESSAGES_CURSOR_MAX: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReadMessagesMarkRead {
    Page,
    All,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReadMessagesKind {
    Direct,
    Broadcast,
    All,
}

/// `status` of `GET /api/questions`: `open` (default) | `answered`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AllQuestionsStatus {
    Open,
    Answered,
}

fn d_open() -> AllQuestionsStatus {
    AllQuestionsStatus::Open
}
fn d_all_q_limit() -> i64 {
    ALL_QUESTIONS_LIMIT_DEFAULT
}
fn d_note_limit() -> i64 {
    NOTE_ENTRIES_PAGE_DEFAULT
}
fn d_msg_limit() -> i64 {
    50
}

structs! {
    pub struct SubtaskSpecFull {
        pub title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub estimate: Option<Estimate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub model: Option<SubtaskModel>,
    }
    /// The fields of a create input shared by `CreateTaskInput` and a bulk item (`CreateTasksItem`).
    /// TODO(link): the inner limits of TemplateName / MilestoneName / SprintRef / Label* / AppTypeName / DueDate /
    /// BudgetUsd / CriteriaTexts are enforced with their types in model_a/model_b.
    pub struct CreateTaskFields {
        pub title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtasks: Option<Vec<SubtaskSpec>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub criteria: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub blocked_by: Option<Vec<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub template: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub template_params: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub milestone_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub milestone: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub sprint_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub sprint: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub priority: Option<Priority>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub label_ids: Option<Vec<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub app_type_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub app_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub field_values: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub estimate: Option<Estimate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub parent_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub due_date: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub budget_usd: Option<f64>,
    }
    pub struct CreateTaskInput {
        pub project_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub agent_id: Option<Id>,
        #[serde(flatten)]
        pub task: CreateTaskFields,
    }
    /// One task of a bulk create: `CreateTaskInput` without `projectId` / `agentId`, plus `key`.
    pub struct CreateTasksItem {
        /// Batch-local name other items can use in `blockedBy` / `parentId`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub key: Option<String>,
        #[serde(flatten)]
        pub task: CreateTaskFields,
    }
    pub struct CreateTasksInput {
        pub project_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub agent_id: Option<Id>,
        pub tasks: Vec<CreateTasksItem>,
    }
    /// `POST /api/projects/:id/tasks/bulk` body.
    pub struct CreateTasksBody {
        pub tasks: Vec<CreateTasksItem>,
    }
    pub struct CreatedTaskRef {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub key: Option<String>,
        pub id: Id,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub task_key: Option<Option<String>>,
        pub title: String,
        pub status: Status,
        pub position: i64,
        pub blocked_by: Vec<Id>,
        pub is_ready: bool,
        pub subtask_ids: Vec<Id>,
    }
    pub struct CreateTasksResult {
        pub tasks: Vec<CreatedTaskRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub model_warning: Option<String>,
    }
    /// `PATCH /api/tasks/:id` / MCP `update_task` (the MCP form only lifts the `summary` size limit, enforced with
    /// `SummaryInput` in model_b; `UpdateTaskMcpInput` is this type).
    pub struct UpdateTaskInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub title: Option<String>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub description: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub notes: Option<Option<String>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub assigned_agent_id: Option<Option<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub position: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub blocked_by: Option<Vec<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<SummaryInput>")]
        pub summary: Option<Option<SummaryInput>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub files: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commits: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub prs: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub dod_confirmed: Option<Vec<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub archived: Option<bool>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub milestone_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub milestone: Option<Option<String>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub sprint_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub sprint: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub priority: Option<Priority>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub label_ids: Option<Vec<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub app_type_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub app_type: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub field_values: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<Obj>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Estimate>")]
        pub estimate: Option<Option<Estimate>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub parent_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub due_date: Option<Option<String>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub budget_usd: Option<Option<f64>>,
    }
    /// Fields a bulk update sets on every selected task (omitted = unchanged).
    pub struct BulkTaskPatch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub priority: Option<Priority>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub assigned_agent_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub milestone_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub sprint_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Estimate>")]
        pub estimate: Option<Option<Estimate>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub due_date: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub add_label_ids: Option<Vec<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub remove_label_ids: Option<Vec<Id>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub field_values: Option<Obj>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<Obj>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub parent_id: Option<Option<Id>>,
    }
    /// `PATCH /api/projects/:id/tasks/bulk`.
    pub struct BulkUpdateTasksInput {
        pub ids: Vec<Id>,
        pub patch: BulkTaskPatch,
    }
    /// `POST /api/projects/:id/tasks/bulk-delete`.
    pub struct BulkDeleteTasksInput {
        pub ids: Vec<Id>,
    }
    pub struct BulkTasksResult {
        pub changed: Vec<Id>,
    }
    /// `POST /api/tasks/:id/clone`.
    pub struct CloneTaskInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub title: Option<String>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub milestone_id: Option<Option<Id>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub milestone: Option<Option<String>>,
    }
    pub struct AddSubtasksInput {
        pub titles: Vec<SubtaskSpec>,
    }
    pub struct UpdateSubtaskInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<SubtaskStatus>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub notes: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub position: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub files: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commits: Option<Vec<String>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<EffortInput>")]
        pub effort: Option<Option<EffortInput>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Estimate>")]
        pub estimate: Option<Option<Estimate>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<SubtaskModel>")]
        pub model: Option<Option<SubtaskModel>>,
    }
    /// `POST /api/tasks/:id/return`.
    pub struct ReturnTaskInput {
        pub comment: String,
    }
    /// `POST /api/tasks/:id/move`.
    pub struct MoveTaskInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub before_id: Option<Option<Id>>,
    }
    /// `POST /api/subtasks/:id/move`.
    pub struct MoveSubtaskInput {
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<Id>")]
        pub before_id: Option<Option<Id>>,
    }
    /// `POST /api/tasks/:id/links` only: `source` is the literal `plugin`.
    pub struct AddLinksPrSource {
        pub source: AddLinksSource,
        /// Matches `TASK_KEY_RE` (validated by `validate_add_links_input`).
        pub matched_key: String,
        /// TODO(link): crate::model_b::PrMatchedIn
        pub matched_in: String,
    }
    pub struct AddLinksInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub files: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commits: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub prs: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub pr_source: Option<AddLinksPrSource>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commit_meta: Option<Vec<CommitMetaInput>>,
    }
    /// `added` of a `LinksResult`: a `Links` plus `prs` when any were added.
    pub struct AddedLinks {
        pub files: Vec<String>,
        pub commits: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub prs: Option<Vec<String>>,
    }
    pub struct LinksResult {
        pub task_id: Id,
        pub subtask_id: Option<Id>,
        pub files: Vec<String>,
        pub commits: Vec<String>,
        pub prs: Vec<String>,
        pub added: AddedLinks,
        /// TODO(link): crate::model_b::OverlapWarning
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub warnings: Option<Vec<Value>>,
    }
    pub struct SyncSubtaskItem {
        pub title: String,
        pub status: SubtaskStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub model: Option<SubtaskModel>,
    }
    pub struct SyncSubtasksInput {
        pub items: Vec<SyncSubtaskItem>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub prune: Option<bool>,
    }
    pub struct AddNoteInput {
        pub text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
    }
    pub struct NoteVersion {
        pub id: Id,
        pub task_id: Id,
        pub subtask_id: Option<Id>,
        pub body: String,
        pub agent_id: Option<Id>,
        pub agent_name: Option<String>,
        pub user_id: Option<Id>,
        pub user_name: Option<String>,
        pub created_at: Timestamp,
    }
    pub struct ListNoteVersionsQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
    }
    /// `GET /api/tasks/:id/note-entries`.
    pub struct ListNoteEntriesQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub before: Option<Timestamp>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub before_id: Option<Id>,
        #[serde(default = "d_note_limit")]
        pub limit: i64,
    }
    pub struct NoteEntriesPage {
        pub entries: Vec<NoteEntry>,
        pub total: i64,
    }
    pub struct ListDocumentsQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
    }
    pub struct GetDocumentQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub version: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub raw: Option<bool>,
    }
    pub struct AskHumanInput {
        pub question: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub options: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub to_user: Option<String>,
        /// TODO(link): crate::model_b::QuestionKind
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub kind: Option<String>,
    }
    pub struct AnswerQuestionInput {
        pub answer: String,
    }
    pub struct CancelQuestionInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
    }
    pub struct WaitForAnswerInput {
        pub question_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub timeout_sec: Option<i64>,
    }
    pub struct ListQuestionsQuery {
        /// TODO(link): crate::model_b::QuestionStatus (open | answered | cancelled)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<String>,
    }
    pub struct AgentAnswersQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<Timestamp>,
    }
    pub struct AllQuestionsQuery {
        #[serde(default = "d_open")]
        pub status: AllQuestionsStatus,
        #[serde(default = "d_all_q_limit")]
        pub limit: i64,
    }
    /// A row of `GET /api/questions`: the question plus project name, task key and title.
    pub struct QuestionWithProject {
        #[serde(flatten)]
        pub question: Question,
        pub project_name: String,
        pub task_key: Option<String>,
        pub task_title: String,
    }
    pub struct PostMessageInput {
        pub project_id: Id,
        pub text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub to_agent_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub agent_id: Option<Id>,
    }
    pub struct ReadMessagesInput {
        pub agent_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<Timestamp>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub limit: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub mark_read: Option<ReadMessagesMarkRead>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub kind: Option<ReadMessagesKind>,
    }
    pub struct MarkMessagesReadInput {
        pub agent_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub up_to: Option<Id>,
    }
    pub struct MarkMessagesReadResult {
        pub marked: i64,
        pub unread: i64,
    }
    pub struct ListMessagesQuery {
        #[serde(default = "d_msg_limit")]
        pub limit: i64,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AddLinksSource {
    Plugin,
}

fn subtask_title(s: &str) -> R {
    s_len(chars(s), 1, 300)
}
fn spec_ok(s: &SubtaskSpec) -> R {
    match s {
        SubtaskSpec::Title(t) => subtask_title(t),
        SubtaskSpec::Full(f) => subtask_title(&f.title),
    }
}
fn specs_ok(a: &[SubtaskSpec], min: usize, max: usize) -> R {
    a_len(a.len(), min, max)?;
    a.iter().try_for_each(spec_ok)
}
fn deps_ok(a: &Option<Vec<Id>>) -> R {
    opt_a(a, 0, MAX_DEPENDENCIES)
}

pub fn validate_create_task_fields(v: &CreateTaskFields) -> R {
    s_len(chars(&v.title), 1, 300)?;
    opt_s(&v.description, 0, 10000)?;
    if let Some(s) = &v.subtasks {
        specs_ok(s, 0, 100)?;
    }
    deps_ok(&v.blocked_by)?;
    if matches!(v.budget_usd, Some(b) if !(b > 0.0 && b.is_finite())) {
        return Err("Too small: expected number to be >0".into());
    }
    Ok(())
}
pub fn validate_create_task_input(v: &CreateTaskInput) -> R {
    validate_create_task_fields(&v.task)
}
pub fn validate_create_tasks_input(v: &CreateTasksInput) -> R {
    validate_create_tasks_items(&v.tasks)
}
pub fn validate_create_tasks_body(v: &CreateTasksBody) -> R {
    validate_create_tasks_items(&v.tasks)
}
fn validate_create_tasks_items(items: &[CreateTasksItem]) -> R {
    a_len(items.len(), 1, MAX_BULK_TASKS)?;
    for i in items {
        opt_s(
            &i.key.as_ref().map(|k| k.trim().to_string()),
            1,
            BULK_TASK_KEY_MAX,
        )?;
        validate_create_tasks_item_task(&i.task)?;
    }
    let mut keys: Vec<&str> = items.iter().filter_map(|i| i.key.as_deref()).collect();
    let n = keys.len();
    keys.sort_unstable();
    keys.dedup();
    if keys.len() == n {
        Ok(())
    } else {
        Err("task keys must be unique within the batch".into())
    }
}
fn validate_create_tasks_item_task(t: &CreateTaskFields) -> R {
    validate_create_task_fields(t)
}
pub fn validate_update_task_input(v: &UpdateTaskInput) -> R {
    opt_s(&v.title, 1, 300)?;
    dopt_s(&v.description, 10000)?;
    dopt_s(&v.notes, 20000)?;
    deps_ok(&v.blocked_by)?;
    opt_a(&v.files, 0, LINK_FILES_PER_ENTITY)?;
    opt_a(&v.commits, 0, LINK_COMMITS_PER_ENTITY)?;
    opt_a(&v.prs, 0, LINK_PRS_PER_ENTITY)?;
    opt_a(&v.dod_confirmed, 0, MAX_DOD_ITEMS)?;
    if matches!(v.budget_usd, Some(Some(b)) if !(b > 0.0 && b.is_finite())) {
        return Err("Too small: expected number to be >0".into());
    }
    Ok(())
}
pub fn validate_bulk_task_patch(p: &BulkTaskPatch) -> R {
    let any = p.status.is_some()
        || p.priority.is_some()
        || p.assigned_agent_id.is_some()
        || p.milestone_id.is_some()
        || p.sprint_id.is_some()
        || p.estimate.is_some()
        || p.due_date.is_some()
        || p.archived.is_some()
        || p.add_label_ids.is_some()
        || p.remove_label_ids.is_some()
        || p.field_values.is_some()
        || p.fields.is_some()
        || p.parent_id.is_some();
    if !any {
        return Err("patch must set at least one field".into());
    }
    let (add, rem) = (
        p.add_label_ids.as_deref().unwrap_or(&[]),
        p.remove_label_ids.as_deref().unwrap_or(&[]),
    );
    if add.iter().any(|id| rem.contains(id)) {
        return Err("a label cannot be added and removed at once".into());
    }
    Ok(())
}
pub fn validate_bulk_update_tasks_input(v: &BulkUpdateTasksInput) -> R {
    a_len(v.ids.len(), 1, MAX_BULK_TASKS)?;
    validate_bulk_task_patch(&v.patch)
}
pub fn validate_bulk_delete_tasks_input(v: &BulkDeleteTasksInput) -> R {
    a_len(v.ids.len(), 1, MAX_BULK_TASKS)
}
pub fn validate_clone_task_input(v: &CloneTaskInput) -> R {
    opt_s(&v.title, 1, 300)
}
pub fn validate_add_subtasks_input(v: &AddSubtasksInput) -> R {
    specs_ok(&v.titles, 1, 100)
}
pub fn validate_update_subtask_input(v: &UpdateSubtaskInput) -> R {
    opt_s(&v.title, 1, 300)?;
    dopt_s(&v.notes, 20000)?;
    opt_a(&v.files, 0, LINK_FILES_PER_ENTITY)?;
    opt_a(&v.commits, 0, LINK_COMMITS_PER_ENTITY)
}
pub fn validate_return_task_input(v: &ReturnTaskInput) -> R {
    s_len(trimmed(&v.comment), 1, RETURN_COMMENT_MAX)
}
pub fn validate_add_links_input(v: &AddLinksInput) -> R {
    opt_a(&v.files, 0, LINK_FILES_PER_CALL)?;
    opt_a(&v.commits, 0, LINK_COMMITS_PER_CALL)?;
    opt_a(&v.prs, 0, LINK_PRS_PER_CALL)?;
    opt_a(&v.commit_meta, 0, LINK_COMMITS_PER_CALL)?;
    let n = |a: &Option<Vec<String>>| a.as_ref().map_or(0, Vec::len);
    if n(&v.files) + n(&v.commits) + n(&v.prs) == 0 {
        return Err("provide files, commits or prs".into());
    }
    if v.subtask_id.is_some() && n(&v.prs) > 0 {
        return Err("prs are task-level: omit subtaskId".into());
    }
    if let Some(src) = &v.pr_source {
        if n(&v.prs) != 1 {
            return Err("prSource needs exactly one PR".into());
        }
        let re = regex::Regex::new(r"(?i)^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$")
            .map_err(|e| e.to_string())?;
        if !re.is_match(&src.matched_key) {
            return Err("Invalid string: must match pattern".into());
        }
    }
    let commits = v.commits.as_deref().unwrap_or(&[]);
    for m in v.commit_meta.as_deref().unwrap_or(&[]) {
        let sha = m.get("sha").and_then(Value::as_str).unwrap_or("");
        if !commits.iter().any(|c| sha_matches(sha, c)) {
            return Err("every commitMeta sha must match one of commits".into());
        }
    }
    Ok(())
}
pub fn validate_sync_subtasks_input(v: &SyncSubtasksInput) -> R {
    a_len(v.items.len(), 0, 100)?;
    v.items.iter().try_for_each(|i| subtask_title(&i.title))
}
pub fn validate_add_note_input(v: &AddNoteInput) -> R {
    s_len(chars(&v.text), 1, 20000)
}
pub fn validate_list_note_entries_query(v: &ListNoteEntriesQuery) -> R {
    i_rng(v.limit, 1, NOTE_ENTRIES_PAGE_MAX)
}
pub fn validate_get_document_query(v: &GetDocumentQuery) -> R {
    v.version.map_or(Ok(()), |n| i_rng(n, 1, i64::MAX))
}
pub fn validate_ask_human_input(v: &AskHumanInput) -> R {
    s_len(chars(&v.question), 1, 2000)?;
    if let Some(o) = &v.options {
        a_len(o.len(), 1, MAX_QUESTION_OPTIONS)?;
        o.iter()
            .try_for_each(|s| s_len(chars(s), 1, MAX_QUESTION_OPTION_LENGTH))?;
    }
    v.to_user
        .as_deref()
        .map_or(Ok(()), |s| s_len(trimmed(s), 1, USER_NAME_MAX))
}
pub fn validate_answer_question_input(v: &AnswerQuestionInput) -> R {
    s_len(chars(&v.answer), 1, 10000)
}
pub fn validate_cancel_question_input(v: &CancelQuestionInput) -> R {
    v.reason
        .as_deref()
        .map_or(Ok(()), |s| s_len(trimmed(s), 1, 500))
}
pub fn validate_wait_for_answer_input(v: &WaitForAnswerInput) -> R {
    v.timeout_sec.map_or(Ok(()), |n| i_rng(n, 0, i64::MAX))
}
pub fn validate_all_questions_query(v: &AllQuestionsQuery) -> R {
    i_rng(v.limit, 1, ALL_QUESTIONS_LIMIT_MAX)
}
pub fn validate_post_message_input(v: &PostMessageInput) -> R {
    s_len(trimmed(&v.text), 1, MESSAGE_TEXT_MAX)
}
pub fn validate_read_messages_input(v: &ReadMessagesInput) -> R {
    v.limit
        .map_or(Ok(()), |n| i_rng(n, 1, READ_MESSAGES_MAX_LIMIT))?;
    opt_s(&v.cursor, 1, READ_MESSAGES_CURSOR_MAX)
}
pub fn validate_list_messages_query(v: &ListMessagesQuery) -> R {
    i_rng(v.limit, 1, 200)
}

// ===========================================================================
// Global overview
// ===========================================================================

/// Statuses that put a task on the global overview.
pub const OVERVIEW_STATUSES: [&str; 3] = ["in_review", "blocked", "in_progress"];
pub const OVERVIEW_GROUPS: [&str; 4] = ["needs_input", "in_review", "blocked", "in_progress"];
pub const METRICS_THROUGHPUT_WEEKS_DEFAULT: i64 = 8;
pub const METRICS_THROUGHPUT_WEEKS_MAX: i64 = 26;
pub const OVERVIEW_THROUGHPUT_DAYS: usize = 7;
pub const OVERVIEW_VIEWS: [&str; 1] = ["summary"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OverviewGroup {
    NeedsInput,
    InReview,
    Blocked,
    InProgress,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OverviewView {
    Summary,
}

structs! {
    /// Agent on the overview: an `Agent` plus its project name.
    pub struct OverviewAgent {
        #[serde(flatten)]
        pub agent: Agent,
        pub project_name: String,
    }
    /// A task list item without `description`, plus the project name.
    pub struct OverviewTask {
        #[serde(flatten)]
        pub task: TaskWithCounts,
        pub project_name: String,
    }
    /// A milestone whose forecast risk is not `ok`.
    pub struct OverviewMilestone {
        #[serde(flatten)]
        pub forecast: MilestoneForecastSummary,
        pub id: Id,
        pub project_id: Id,
        pub project_name: String,
        pub name: String,
        pub due_date: Option<String>,
        pub open: i64,
    }
    /// One ISO week (Monday 00:00 UTC) of created vs completed tasks.
    pub struct ThroughputWeek {
        pub week_start: String,
        pub created: u64,
        pub completed: u64,
        pub partial: bool,
    }
    pub struct ThroughputDay {
        pub date: String,
        pub completed: u64,
        pub partial: bool,
    }
    pub struct ProjectThroughput {
        pub weeks: i64,
        pub buckets: Vec<ThroughputWeek>,
    }
    pub struct AgentOpenDone {
        pub agent_id: Option<Id>,
        pub name: String,
        pub open: u64,
        pub done: u64,
    }
    /// `GET /api/overview`.
    pub struct Overview {
        pub at_risk_milestones: Vec<OverviewMilestone>,
        pub agents: Vec<OverviewAgent>,
        pub tasks: Vec<OverviewTask>,
        pub throughput: Vec<ThroughputWeek>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub throughput_daily: Option<Vec<ThroughputDay>>,
    }
    /// `GET /api/overview` query.
    pub struct OverviewQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub view: Option<OverviewView>,
    }
    pub struct OverviewSummaryTask {
        pub id: Id,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub key: Option<Option<String>>,
        pub project_id: Id,
        pub project_name: String,
        pub title: String,
        pub status: Status,
        pub assigned_agent_id: Option<Id>,
        pub assigned_agent: Option<TaskAgentRef>,
        pub open_questions: u64,
        pub orphaned: bool,
        pub updated_at: Timestamp,
        pub subtask_counts: SubtaskCounts,
    }
    pub struct OverviewCounts {
        pub needs_input: u64,
        #[serde(rename = "in_review")]
        pub in_review: u64,
        pub blocked: u64,
        #[serde(rename = "in_progress")]
        pub in_progress: u64,
    }
    /// `GET /api/overview?view=summary`.
    pub struct OverviewSummary {
        pub at_risk_milestones: Vec<OverviewMilestone>,
        pub agents: Vec<OverviewAgent>,
        pub counts: OverviewCounts,
        pub tasks: Vec<OverviewSummaryTask>,
    }
}

// ===========================================================================
// Metrics
// ===========================================================================

/// An agent's session ends after this long without any activity row of that agent.
pub const SESSION_GAP_MS: u64 = 30 * 60 * 1000;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
pub const METRICS_DEFAULT_WINDOW_MS: u64 = 30 * DAY_MS;
pub const METRICS_MAX_WINDOW_MS: u64 = 366 * DAY_MS;
pub const METRICS_TASKS_MAX: usize = 200;
pub const METRICS_UI_AGENT_NAME: &str = "You (UI)";
pub const METRICS_EFFORT_STEPS_MAX: usize = 100;

structs! {
    /// `GET /api/projects/:id/metrics` query (`from` / `to` ISO-8601, offset allowed).
    pub struct MetricsQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_subtasks: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub weeks: Option<i64>,
    }
    /// Milliseconds spent in each status within the window.
    pub struct StatusMs {
        pub todo: u64,
        #[serde(rename = "in_progress")]
        pub in_progress: u64,
        #[serde(rename = "in_review")]
        pub in_review: u64,
        pub done: u64,
        pub blocked: u64,
    }
    pub struct SubtaskMetrics {
        pub id: Id,
        pub title: String,
        pub status: SubtaskStatus,
        pub deleted: bool,
        pub status_ms: StatusMs,
    }
    pub struct TaskMetrics {
        pub id: Id,
        pub title: String,
        pub status: Status,
        pub deleted: bool,
        pub archived: bool,
        pub status_ms: StatusMs,
        pub last_activity_at: Timestamp,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtasks: Option<Vec<SubtaskMetrics>>,
    }
    pub struct AgentMetrics {
        pub agent_id: Option<Id>,
        pub name: String,
        pub sessions: u64,
        pub total_session_ms: u64,
        pub longest_session_ms: u64,
        pub tasks_completed: u64,
        pub subtasks_completed: u64,
        pub last_active_at: Option<Timestamp>,
    }
    pub struct StepEffort {
        pub title: String,
        pub count: u64,
        pub total_seconds: u64,
        pub avg_seconds: f64,
        pub avg_input_tokens: Option<f64>,
        pub avg_output_tokens: Option<f64>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        pub model: Option<Option<String>>,
    }
    pub struct AgentEffort {
        pub agent_id: Option<Id>,
        pub name: String,
        pub count: u64,
        pub total_seconds: u64,
        pub avg_seconds: f64,
        pub avg_input_tokens: Option<f64>,
        pub avg_output_tokens: Option<f64>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
    /// `GET /api/agents/effort` row.
    pub struct AgentCost {
        pub agent_id: Id,
        pub project_id: Id,
        pub entries: u64,
        pub seconds: u64,
        pub cost_usd: Option<f64>,
    }
    pub struct ModelEffort {
        pub model: Option<String>,
        pub count: u64,
        pub total_seconds: u64,
        pub avg_seconds: f64,
        pub with_tokens: u64,
        pub input_tokens: u64,
        pub output_tokens: u64,
        pub cache_read_tokens: u64,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
    /// Estimate error of one group; `buckets` counts per ESTIMATE_RATIO_BUCKETS entry.
    pub struct EstimateErrorGroup {
        pub key: Option<String>,
        pub name: String,
        pub count: u64,
        pub median_ratio: f64,
        pub estimate_minutes: u64,
        pub actual_minutes: u64,
        pub buckets: Vec<u64>,
    }
    /// Count, median and average of a duration (`cycleMs` / `leadMs`).
    pub struct DurationStats {
        pub count: u64,
        pub median_ms: Option<u64>,
        pub avg_ms: Option<u64>,
    }
    pub struct MetricsTotals {
        pub status_ms: StatusMs,
        pub tasks_completed: u64,
        pub subtasks_completed: u64,
        pub cycle_ms: DurationStats,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub lead_ms: Option<DurationStats>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub wip: Option<u64>,
        pub task_count: u64,
    }
    pub struct CostTask {
        pub task_id: Id,
        pub task_key: Option<String>,
        pub title: String,
        pub cost_usd: f64,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub budget_usd: Option<Option<f64>>,
    }
    pub struct CostPrice {
        pub model: String,
        pub input: f64,
        pub output: f64,
        pub cache_read: f64,
    }
    pub struct MetricsCost {
        pub total_usd: f64,
        pub priced_entries: u64,
        pub unpriced_entries: u64,
        pub tasks: Vec<CostTask>,
        pub prices: Vec<CostPrice>,
        pub source: CostSource,
    }
    pub struct MetricsEffort {
        pub steps: Vec<StepEffort>,
        pub agents: Vec<AgentEffort>,
        pub models: Vec<ModelEffort>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub cost: Option<MetricsCost>,
    }
    pub struct MetricsEstimates {
        pub total: EstimateErrorGroup,
        pub templates: Vec<EstimateErrorGroup>,
        pub agents: Vec<EstimateErrorGroup>,
    }
    /// `GET /api/projects/:id/metrics`.
    pub struct ProjectMetrics {
        pub project_id: Id,
        pub from: Timestamp,
        pub to: Timestamp,
        pub generated_at: Timestamp,
        pub totals: MetricsTotals,
        pub tasks: Vec<TaskMetrics>,
        pub agents: Vec<AgentMetrics>,
        pub effort: MetricsEffort,
        pub estimates: MetricsEstimates,
        pub throughput: ProjectThroughput,
        pub by_agent: Vec<AgentOpenDone>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub handoff_feedback: Option<HandoffFeedbackStats>,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CostSource {
    Default,
    Env,
}

pub fn validate_metrics_query(v: &MetricsQuery) -> R {
    v.weeks
        .map_or(Ok(()), |n| i_rng(n, 1, METRICS_THROUGHPUT_WEEKS_MAX))
}

// ===========================================================================
// Session timeline
// ===========================================================================

pub const TIMELINE_DEFAULT_WINDOW_MS: u64 = DAY_MS;
pub const TIMELINE_MAX_WINDOW_MS: u64 = 31 * DAY_MS;
pub const TIMELINE_MAX_ROWS: usize = 20_000;
pub const TIMELINE_GAP_MIN_MAX: i64 = 120;
pub const TIMELINE_SESSION_TASKS_MAX: usize = 10;
pub const TIMELINE_SESSION_SEGMENTS_MAX: usize = 50;
pub const TIMELINE_MARKER_KINDS: [&str; 4] = ["done", "blocked", "question", "in_review"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimelineMarkerKind {
    Done,
    Blocked,
    Question,
    InReview,
}

structs! {
    /// `GET /api/projects/:id/timeline` query.
    pub struct TimelineQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub gap_min: Option<i64>,
    }
    pub struct TimelineSegment {
        pub task_id: Option<Id>,
        pub start: Timestamp,
        pub end: Timestamp,
        pub event_count: u64,
    }
    pub struct TimelineSessionEffort {
        pub steps: u64,
        pub seconds: u64,
        pub input_tokens: u64,
        pub output_tokens: u64,
        pub cache_read_tokens: u64,
        pub model: Option<String>,
    }
    pub struct TimelineSession {
        pub start: Timestamp,
        pub end: Timestamp,
        pub open: bool,
        pub event_count: u64,
        pub task_ids: Vec<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub segments: Option<Vec<TimelineSegment>>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<TimelineSessionEffort>")]
        pub effort: Option<Option<TimelineSessionEffort>>,
    }
    pub struct TimelineMarker {
        pub at: Timestamp,
        pub kind: TimelineMarkerKind,
        pub task_id: Option<Id>,
        pub subtask_id: Option<Id>,
    }
    pub struct TimelineWaiting {
        pub question_id: Id,
        pub task_id: Id,
        pub subtask_id: Option<Id>,
        pub start: Timestamp,
        pub end: Option<Timestamp>,
    }
    pub struct TimelineLane {
        pub agent_id: Option<Id>,
        pub name: String,
        pub live: bool,
        pub last_seen_at: Option<Timestamp>,
        pub stale_at: Option<Timestamp>,
        pub event_count: u64,
        pub sessions: Vec<TimelineSession>,
        pub markers: Vec<TimelineMarker>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub waiting: Option<Vec<TimelineWaiting>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub waiting_on_human: Option<bool>,
    }
    /// `GET /api/projects/:id/timeline`.
    pub struct Timeline {
        pub project_id: Id,
        pub from: Timestamp,
        pub to: Timestamp,
        pub now: Timestamp,
        pub gap_ms: u64,
        pub truncated: bool,
        pub lanes: Vec<TimelineLane>,
    }
}

pub fn validate_timeline_query(v: &TimelineQuery) -> R {
    v.gap_min
        .map_or(Ok(()), |n| i_rng(n, 1, TIMELINE_GAP_MIN_MAX))
}

// ===========================================================================
// Time travel
// ===========================================================================

pub const TIME_TRAVEL_UNRECOVERABLE_MAX: usize = 50;
pub const TIME_TRAVEL_TASK_FIELDS: [&str; 16] = [
    "title",
    "description",
    "status",
    "assignedAgentId",
    "notes",
    "position",
    "milestoneId",
    "archived",
    "deleted",
    "files",
    "commits",
    "prs",
    "blockedBy",
    "priority",
    "labels",
    "fields",
];
pub const TIME_TRAVEL_SUBTASK_FIELDS: [&str; 7] = [
    "title", "status", "notes", "position", "deleted", "files", "commits",
];
pub const RESTORE_AFFECTED_TASKS_MAX: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimeTravelChange {
    Removed,
    Changed,
}

structs! {
    /// `at` is ISO-8601 (offset allowed), normalised to UTC by the HTTP layer.
    pub struct TimeTravelQuery {
        pub at: String,
    }
    pub struct TimeTravelTask {
        pub id: Id,
        pub title: String,
        pub status: String,
        pub position: i64,
        pub assigned_agent_id: Option<Id>,
        pub milestone_id: Option<Id>,
        pub archived: bool,
        pub priority: Priority,
        pub labels: Vec<TaskLabelRef>,
        pub deleted_labels: u64,
        pub subtask_counts: BTreeMap<String, u64>,
        pub change: Option<TimeTravelChange>,
        pub changed_fields: Vec<String>,
        pub unknown: Vec<String>,
    }
    pub struct TimeTravelAddedTask {
        pub id: Id,
        pub title: String,
        pub status: String,
    }
    pub struct TimeTravelUnrecoverable {
        pub task_id: Id,
        pub subtask_id: Option<Id>,
        pub title: String,
        pub fields: Vec<String>,
    }
    pub struct RestoreLiveTask {
        pub task_id: Id,
        pub title: String,
        pub agent_id: Id,
        pub agent_name: String,
    }
    pub struct TimeTravelRestorePreview {
        pub changes: u64,
        pub tasks: u64,
        pub subtasks: u64,
        pub token: String,
        pub unrecoverable: Vec<TimeTravelUnrecoverable>,
        pub unrecoverable_total: u64,
        pub live_agent_tasks: Vec<RestoreLiveTask>,
    }
    /// `GET /api/projects/:id/time-travel?at=`.
    pub struct TimeTravelBoard {
        pub project_id: Id,
        pub at: Timestamp,
        pub now: Timestamp,
        pub tasks: Vec<TimeTravelTask>,
        pub added: Vec<TimeTravelAddedTask>,
        pub restore: TimeTravelRestorePreview,
    }
    pub struct RestoreKindCounts {
        pub trashed: u64,
        pub restored: u64,
        pub updated: u64,
    }
    pub struct RestoreCounts {
        pub tasks: RestoreKindCounts,
        pub subtasks: RestoreKindCounts,
    }
    pub struct AffectedTask {
        pub id: Id,
        pub title: String,
    }
    /// `data` of a `project.restored` webhook delivery.
    pub struct ProjectRestoredWebhookData {
        pub at: Timestamp,
        pub changes: u64,
        pub tasks: u64,
        pub subtasks: u64,
        pub counts: RestoreCounts,
        pub affected_tasks: Vec<AffectedTask>,
        pub affected_tasks_total: u64,
    }
    /// `POST /api/projects/:id/restore?at=` body.
    pub struct RestoreBoardInput {
        pub token: String,
    }
    pub struct RestoreBoardResult {
        pub project_id: Id,
        pub at: Timestamp,
        pub backup_path: String,
        pub changes: u64,
        pub tasks: u64,
        pub subtasks: u64,
        pub notified_agent_ids: Vec<Id>,
    }
}

pub fn validate_restore_board_input(v: &RestoreBoardInput) -> R {
    s_len(chars(&v.token), 1, 200)
}

// ===========================================================================
// Changelog export
// ===========================================================================

pub const EXPORT_SUMMARY_MAX_CHARS: usize = 2000;
pub const EXPORT_FORMATS: [&str; 2] = ["json", "md"];
pub const CHANGELOG_SUMMARY_SOURCES: [&str; 2] = ["handoff", "notes"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Json,
    Md,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChangelogSummarySource {
    Handoff,
    Notes,
}

fn d_json() -> ExportFormat {
    ExportFormat::Json
}

structs! {
    /// `GET /api/projects/:id/export` query; `since` / `until`: `YYYY-MM-DD` or an ISO-8601 datetime.
    pub struct ExportQuery {
        #[serde(default = "d_json")]
        pub format: ExportFormat,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub until: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_subtasks: Option<bool>,
        /// Default true (archived done tasks are changelog material); the HTTP layer applies it when absent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_archived: Option<bool>,
    }
    pub struct ChangelogSubtask {
        pub title: String,
        pub status: SubtaskStatus,
    }
    /// One completed task.
    pub struct ChangelogEntry {
        pub task_id: Id,
        pub title: String,
        pub completed_at: Timestamp,
        pub completed_by: Option<String>,
        pub summary: Option<String>,
        pub summary_source: Option<ChangelogSummarySource>,
        pub remaining: String,
        pub commits: Vec<String>,
        pub files: Vec<String>,
        pub open_subtasks: u64,
        pub archived: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<BTreeMap<String, FieldValue>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtasks: Option<Vec<ChangelogSubtask>>,
        pub due_date: Option<String>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
    pub struct ChangelogProject {
        pub id: Id,
        pub name: String,
    }
    /// `GET /api/projects/:id/export?format=json`.
    pub struct ProjectChangelog {
        pub project: ChangelogProject,
        pub since: Option<Timestamp>,
        pub until: Option<Timestamp>,
        pub generated_at: Timestamp,
        pub total: u64,
        pub entries: Vec<ChangelogEntry>,
        #[serde(default, with = "dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
}

pub fn validate_export_query(v: &ExportQuery) -> R {
    for d in [&v.since, &v.until].into_iter().flatten() {
        // `YYYY-MM-DD` or an offset datetime; full datetime parsing is the HTTP layer's (chrono-free here).
        if !is_date(d) && !(d.len() >= 20 && d.contains('T')) {
            return Err("Invalid ISO datetime".into());
        }
    }
    if let (Some(s), Some(u)) = (&v.since, &v.until) {
        // Both date-only (or both UTC `Z` datetimes) compare lexicographically; mixed forms: the HTTP layer resolves.
        let (a, b) = (
            if is_date(s) {
                format!("{s}T00:00:00.000Z")
            } else {
                s.clone()
            },
            if is_date(u) {
                format!("{u}T23:59:59.999Z")
            } else {
                u.clone()
            },
        );
        if a.ends_with('Z') && b.ends_with('Z') && a > b {
            return Err("since must not be after until".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rt<T: Serialize + for<'a> Deserialize<'a> + PartialEq + std::fmt::Debug>(j: Value) -> T {
        let t: T = serde_json::from_value(j.clone()).unwrap();
        assert_eq!(serde_json::to_value(&t).unwrap(), j);
        t
    }

    #[test]
    fn pagination_defaults_and_limit() {
        let q: TaskPageQuery = serde_json::from_value(json!({"status": "todo"})).unwrap();
        assert_eq!((q.limit, q.sort.as_str()), (50, "position"));
        assert!(validate_task_page_query(&q).is_ok());
        let bad = TaskPageQuery { limit: 201, ..q };
        assert_eq!(
            validate_task_page_query(&bad).unwrap_err(),
            "Too big: expected number to be <=200"
        );
        rt::<TaskPage>(json!({"items": [{"id": "a"}], "nextCursor": null, "total": 1}));
    }

    #[test]
    fn worker_round_trip_and_limits() {
        let run = json!({"id":"r","agentId":"a","projectId":"p","taskId":"t","attempt":1,"phase":"gates","phaseAt":"2026-01-01T00:00:00.000Z",
            "lastOutputAt":null,"branch":null,"worktree":null,"sessionId":null,"prUrl":null,"outcome":"usage_limit","error":null,
            "exitCode":null,"escalated":false,"startedAt":"2026-01-01T00:00:00.000Z","finishedAt":null,"taskTitle":"T","taskKey":"AWM-1"});
        rt::<WorkerCurrentRun>(run);
        let mut r: RegisterWorkerInput =
            serde_json::from_value(json!({"project":"p","host":"h","slot":9,"version":"1"}))
                .unwrap();
        assert_eq!(
            validate_register_worker_input(&r).unwrap_err(),
            "Too big: expected number to be <=8"
        );
        r.slot = 1;
        assert!(validate_register_worker_input(&r).is_ok());
        let u: UpdateWorkerRunInput = serde_json::from_value(json!({})).unwrap();
        assert_eq!(
            validate_update_worker_run_input(&u).unwrap_err(),
            "At least one field is required"
        );
        let u: UpdateWorkerRunInput = serde_json::from_value(json!({"exitCode": null})).unwrap();
        assert_eq!(u.exit_code, Some(None));
        assert!(validate_update_worker_run_input(&u).is_ok());
    }

    #[test]
    fn task_inputs() {
        let t: UpdateTaskInput =
            serde_json::from_value(json!({"dueDate": null, "title": "x"})).unwrap();
        assert_eq!(t.due_date, Some(None));
        assert_eq!(
            serde_json::to_value(&t).unwrap(),
            json!({"title":"x","dueDate":null})
        );
        let c: CreateTasksInput = serde_json::from_value(json!({"projectId":"p","tasks":[
            {"title":"a","key":"k","subtasks":["s",{"title":"t","estimate":"M"}]},{"title":"b","key":"k"}]})).unwrap();
        assert_eq!(
            validate_create_tasks_input(&c).unwrap_err(),
            "task keys must be unique within the batch"
        );
        let c = CreateTasksInput { tasks: vec![], ..c };
        assert_eq!(
            validate_create_tasks_input(&c).unwrap_err(),
            "Too small: expected array to have >=1 items"
        );
        let p: BulkTaskPatch =
            serde_json::from_value(json!({"addLabelIds":["l"],"removeLabelIds":["l"]})).unwrap();
        assert_eq!(
            validate_bulk_task_patch(&p).unwrap_err(),
            "a label cannot be added and removed at once"
        );
        let l: AddLinksInput =
            serde_json::from_value(json!({"subtaskId":"s","prs":["u"]})).unwrap();
        assert_eq!(
            validate_add_links_input(&l).unwrap_err(),
            "prs are task-level: omit subtaskId"
        );
        let l: AddLinksInput =
            serde_json::from_value(json!({"commits":["abc1234"],"commitMeta":[{"sha":"zzzzzzz"}]}))
                .unwrap();
        assert!(validate_add_links_input(&l).is_err());
    }

    #[test]
    fn question_message_defaults() {
        let q: AllQuestionsQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!((q.status, q.limit), (AllQuestionsStatus::Open, 200));
        let l: ListNoteEntriesQuery = serde_json::from_value(json!({"limit": 500})).unwrap();
        assert!(validate_list_note_entries_query(&l).is_err());
        let a: AskHumanInput =
            serde_json::from_value(json!({"question":"q","options":[]})).unwrap();
        assert_eq!(
            validate_ask_human_input(&a).unwrap_err(),
            "Too small: expected array to have >=1 items"
        );
        let m: PostMessageInput =
            serde_json::from_value(json!({"projectId":"p","text":"  "})).unwrap();
        assert!(validate_post_message_input(&m).is_err());
    }

    #[test]
    fn overview_metrics_timeline() {
        rt::<TaskIndexCounts>(
            json!({"all":1,"todo":0,"in_progress":1,"in_review":0,"blocked":0,"done":0,"orphaned":0,"needsInput":0,"archived":0}),
        );
        rt::<OverviewCounts>(json!({"needsInput":1,"in_review":0,"blocked":0,"in_progress":2}));
        let ms = json!({"todo":1,"in_progress":2,"in_review":3,"done":4,"blocked":5});
        rt::<StatusMs>(ms.clone());
        rt::<ThroughputWeek>(
            json!({"weekStart":"2026-01-05","created":1,"completed":2,"partial":false}),
        );
        let m: MetricsQuery = serde_json::from_value(json!({"weeks": 27})).unwrap();
        assert_eq!(
            validate_metrics_query(&m).unwrap_err(),
            "Too big: expected number to be <=26"
        );
        rt::<TimelineMarker>(json!({"at":"t","kind":"in_review","taskId":null,"subtaskId":null}));
        let t: TimelineQuery = serde_json::from_value(json!({"gapMin": 0})).unwrap();
        assert!(validate_timeline_query(&t).is_err());
        assert_eq!(METRICS_MAX_WINDOW_MS, 366 * 86_400_000);
    }

    #[test]
    fn time_travel_and_export() {
        rt::<RestoreKindCounts>(json!({"trashed":1,"restored":2,"updated":3}));
        rt::<TimeTravelTask>(
            json!({"id":"t","title":"x","status":"done","position":1,"assignedAgentId":null,"milestoneId":null,
            "archived":false,"priority":"p2","labels":[],"deletedLabels":0,"subtaskCounts":{"done":1},"change":"changed",
            "changedFields":["title"],"unknown":[]}),
        );
        assert!(
            validate_restore_board_input(&RestoreBoardInput {
                token: String::new()
            })
            .is_err()
        );
        let e: ExportQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!(e.format, ExportFormat::Json);
        let bad = ExportQuery {
            since: Some("2026-02-01".into()),
            until: Some("2026-01-01".into()),
            ..e
        };
        assert_eq!(
            validate_export_query(&bad).unwrap_err(),
            "since must not be after until"
        );
        rt::<ChangelogEntry>(
            json!({"taskId":"t","title":"x","completedAt":"c","completedBy":null,"summary":null,"summarySource":null,
            "remaining":"","commits":[],"files":[],"openSubtasks":0,"archived":false,"dueDate":null}),
        );
    }
}
