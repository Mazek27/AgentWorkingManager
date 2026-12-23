//! Port of `packages/shared/src/index.ts` lines 4993-6761 (AWM-718, part C): pagination, workers, task/subtask/note/
//! question/message request types, global overview, metrics, session timeline, time travel, changelog export.
//!
//! Conventions: ids and timestamps are `String`; zod `.nullable()` = `Option<T>` (always serialized, `null`), zod
//! `.optional()` = `Option<T>` with `skip_serializing_if`, `.nullable().optional()` = `Option<Option<T>>` (absent vs
//! `null`, module `dopt`). Request schemas keep their zod limits in the `validate_*` functions (first issue, zod v4
//! message text). Query-string coercion (`z.coerce`, `stringbool`, `emptyAsAbsent`) is the HTTP layer's job: the query
//! structs here hold the already-coerced values. Pure functions of index.ts (`overviewGroupOf`, `resolve*Window`,
//! `subtaskSpecOf`, ...) live in `helpers.rs`.
use crate::errors::Issue;
use crate::issues::{
    Acc, Check, ValidationError, arr_len, custom, format_fail, int_range, invalid_type, received,
    regex_fail, str_len,
};
use regex::{Regex, RegexBuilder};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::LazyLock;

type Id = String;
type Timestamp = String;
type Obj = BTreeMap<String, Value>;

use crate::model_a::{
    Agent, CommitMetaInput, DodNotApplicable, EffortInput, Estimate, FieldValue, LINK_LIMITS,
    MAX_DEPENDENCIES, MAX_DOD_ITEMS, MAX_QUESTION_OPTION_LENGTH, MAX_QUESTION_OPTIONS,
    MESSAGE_TEXT_MAX, Priority, QUESTION_IF_NO_ANSWER_MAX, Question, QuestionKind, QuestionStatus,
    READ_MESSAGES_MAX_LIMIT, Status, SubtaskCounts, SubtaskModel, SubtaskStatus, TaskAgentRef,
    TaskCard, TaskGraphNode, TaskLabelRef, TaskPageSort, TaskRef, TaskSort, TaskWithCounts,
    TaskWithoutDescription, USER_NAME_MAX, validate_app_type_name, validate_budget_usd,
    validate_commit_meta_input, validate_commit_sha, validate_criteria_texts, validate_due_date,
    validate_effort_input, validate_field_values_by_id, validate_field_values_by_name,
    validate_file_path, validate_label_ids, validate_label_name, validate_label_names,
    validate_pr_url,
};
use crate::model_b::{
    AgentCredentialFields, HandoffFeedbackStats, MilestoneForecastSummary, MilestoneWithCounts,
    NOTE_ENTRIES_PAGE_DEFAULT, NOTE_ENTRIES_PAGE_MAX, NoteEntry, OverlapWarning, PrMatchedIn,
    SummaryInput, TaskFilter, TaskListView, TemplateParamValues, validate_milestone_name,
    validate_sprint_ref, validate_summary_input, validate_task_filter, validate_template_name,
    validate_template_param_values,
};
const LINK_FILES_PER_ENTITY: usize = LINK_LIMITS.files_per_entity;
const LINK_COMMITS_PER_ENTITY: usize = 100;
const LINK_PRS_PER_ENTITY: usize = 20;
const LINK_FILES_PER_CALL: usize = 100;
const LINK_COMMITS_PER_CALL: usize = 50;
const LINK_PRS_PER_CALL: usize = 20;

/// What a `WaitingItem` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum WaitingKind {
    Question,
    Task,
    Handoff,
}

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

// ---- zod-style limit checks: the issues come from `crate::issues` (path, code and extras as zod makes them) ----
const SAFE_INT_MAX: i64 = 9_007_199_254_740_991;

fn s_len(n: usize, min: usize, max: usize) -> Check {
    str_len(n, min, max)
}
fn a_len(n: usize, min: usize, max: usize) -> Check {
    arr_len(n, min, max)
}
/// `z.number().int()`: the safe integer range (`origin: "int"` issue with the zod note).
fn safe_int(n: i64) -> Check {
    let (code, key, lim, text) = if n > SAFE_INT_MAX {
        (
            "too_big",
            "maximum",
            SAFE_INT_MAX,
            "Too big: expected int to be <=",
        )
    } else if n < -SAFE_INT_MAX {
        (
            "too_small",
            "minimum",
            -SAFE_INT_MAX,
            "Too small: expected int to be >=",
        )
    } else {
        return Ok(());
    };
    let extra: Map<String, Value> = Map::from_iter([
        (key.to_string(), json!(lim)),
        (
            "note".to_string(),
            json!("Integers must be within the safe integer range."),
        ),
        ("origin".to_string(), json!("int")),
        ("inclusive".to_string(), json!(true)),
    ]);
    Err(ValidationError::one(Issue {
        code: code.to_string(),
        path: Vec::new(),
        message: format!("{text}{lim}"),
        extra,
    }))
}
/// `z.number().int().min(min).max(max)`; `max == i64::MAX` means no upper limit.
fn i_rng(n: i64, min: i64, max: i64) -> Check {
    let mut acc = Acc::new();
    acc.add_root(safe_int(n));
    acc.add_root(int_range(n, min, max));
    acc.finish()
}
/// JS `String.prototype.length`: UTF-16 units.
fn chars(s: &str) -> usize {
    s.encode_utf16().count()
}
/// JS `String.prototype.trim` (Rust also trims U+0085, JS also trims the BOM).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}
fn trimmed(s: &str) -> usize {
    chars(js_trim(s))
}
/// A one-field object: the check under `field`.
fn one(field: &str, c: Check) -> Check {
    let mut acc = Acc::new();
    acc.add(field, c);
    acc.finish()
}
fn opt<T>(v: &Option<T>, f: impl FnOnce(&T) -> Check) -> Check {
    v.as_ref().map_or(Ok(()), f)
}
fn dopt<T>(v: &Option<Option<T>>, f: impl FnOnce(&T) -> Check) -> Check {
    match v {
        Some(Some(x)) => f(x),
        _ => Ok(()),
    }
}
fn opt_s(s: &Option<String>, min: usize, max: usize) -> Check {
    opt(s, |s| s_len(chars(s), min, max))
}
fn dopt_s(s: &Option<Option<String>>, max: usize) -> Check {
    dopt(s, |s| s_len(chars(s), 0, max))
}
/// `Id`: a non-empty string.
fn id(s: &str) -> Check {
    s_len(chars(s), 1, usize::MAX)
}
fn opt_id(s: &Option<String>) -> Check {
    opt(s, |s| id(s))
}
fn dopt_id(s: &Option<Option<String>>) -> Check {
    dopt(s, |s| id(s))
}
/// The element checks of an array, each under its index (zod reports them before the array's own length).
fn each<T>(items: &[T], f: impl Fn(&T) -> Check) -> Check {
    let mut acc = Acc::new();
    for (i, x) in items.iter().enumerate() {
        acc.add(i as u64, f(x));
    }
    acc.finish()
}
/// `z.array(item).min(min).max(max)`.
fn arr_of<T>(items: &[T], min: usize, max: usize, f: impl Fn(&T) -> Check) -> Check {
    let mut acc = Acc::new();
    acc.add_root(each(items, f));
    acc.add_root(a_len(items.len(), min, max));
    acc.finish()
}
fn opt_arr<T>(a: &Option<Vec<T>>, min: usize, max: usize, f: impl Fn(&T) -> Check) -> Check {
    opt(a, |a| arr_of(a, min, max, f))
}
fn strs(a: &Option<Vec<String>>, min: usize, max: usize, f: fn(&str) -> Check) -> Check {
    opt_arr(a, min, max, |s| f(s))
}
/// zod's `invalid_union` issue: the issues of every alternative.
fn union_fail(errors: Vec<Vec<Issue>>) -> ValidationError {
    ValidationError::one(Issue {
        code: "invalid_union".into(),
        path: Vec::new(),
        message: "Invalid input".into(),
        extra: Map::from_iter([("errors".to_string(), json!(errors))]),
    })
}

// `z.iso.datetime()` pattern: zod's date pattern, `T`, the time and the offset (`Z` only without `offset: true`).
const DATE_PAT: &str = r"(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))";
const TIME_PAT: &str = r"(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?";
const OFFSET_PAT: &str = r"(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d))";
const UTC_PAT: &str = r"(?:Z)";
static DATETIME_RX: LazyLock<[(String, Regex); 2]> = LazyLock::new(|| {
    [OFFSET_PAT, UTC_PAT].map(|off| {
        let pat = format!("^{DATE_PAT}T(?:{TIME_PAT}{off})$");
        let rx = RegexBuilder::new(&pat)
            .unicode(false)
            .build()
            .expect("valid datetime pattern");
        (format!("/{pat}/"), rx)
    })
});
/// `z.iso.datetime({ offset })`.
pub(crate) fn iso_datetime(s: &str, offset: bool) -> Check {
    let (source, rx) = &DATETIME_RX[usize::from(!offset)];
    if rx.is_match(s) {
        Ok(())
    } else {
        Err(format_fail(
            "datetime",
            "Invalid ISO datetime",
            json!({"origin": "string", "pattern": source}),
        ))
    }
}
/// A datetime field after `preprocess(emptyAsAbsent, ..)`: blank = absent.
fn pre_datetime(s: &Option<String>) -> Check {
    opt(s, |s| {
        if s.trim().is_empty() {
            Ok(())
        } else {
            iso_datetime(s, true)
        }
    })
}
use crate::helpers::commit_meta::sha_matches;

// ===========================================================================
// Pagination
// ===========================================================================

pub const TASK_PAGE_DEFAULT_LIMIT: i64 = 50;
pub const TASK_PAGE_MAX_LIMIT: i64 = 200;
fn d_task_page_limit() -> i64 {
    TASK_PAGE_DEFAULT_LIMIT
}
fn d_position() -> TaskPageSort {
    TaskPageSort::Builtin(TaskSort::Position)
}

/// A live groupable custom field value on a task index entry: a choice option id or a boolean.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum GroupableFieldValue {
    Bool(bool),
    Text(String),
}

structs! {
    /// `GET /api/projects/:id/tasks/page`: the task list filters (`filter`) plus paging.
    pub struct TaskPageQuery {
        #[serde(flatten)]
        pub filter: TaskFilter,
        #[serde(default = "d_task_page_limit")]
        pub limit: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub orphaned: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub needs_input: Option<bool>,
        /// `position` | `priority` | `due` | `field:<fieldId>`.
        #[serde(default = "d_position")]
        pub sort: TaskPageSort,
        /// `card` | `graph`; absent = full items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub view: Option<TaskListView>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub removed_relatives: Option<bool>,
    }
}
pub type TaskPage = TaskPageOf<TaskWithCounts>;
pub type TaskCardPage = TaskPageOf<TaskCard>;
pub type TaskGraphPage = TaskPageOf<TaskGraphNode>;

pub fn validate_task_page_query(v: &TaskPageQuery) -> Check {
    let mut acc = Acc::new();
    acc.add_root(validate_task_filter(&v.filter));
    acc.add("limit", i_rng(v.limit, 1, TASK_PAGE_MAX_LIMIT));
    acc.add("cursor", opt_s(&v.cursor, 0, 1000));
    acc.finish()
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
        /// Marker label name. Limits live with `LabelName` (model_b).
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
        pub fields: Option<BTreeMap<Id, GroupableFieldValue>>,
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

pub fn validate_register_worker_input(v: &RegisterWorkerInput) -> Check {
    let mut acc = Acc::new();
    acc.add("project", s_len(chars(&v.project), 1, 200));
    acc.add("host", s_len(trimmed(&v.host), 1, 100));
    acc.add("slot", i_rng(v.slot, 1, WORKER_MAX_CONCURRENCY));
    acc.add("pid", opt(&v.pid, |p| i_rng(*p, 0, i64::MAX)));
    acc.add("version", s_len(chars(&v.version), 1, 100));
    acc.add("label", opt(&v.label, |s| validate_label_name(s)));
    acc.add("rootPath", opt_s(&v.root_path, 0, 1000));
    acc.add(
        "protocolVersion",
        opt(&v.protocol_version, |p| i_rng(*p, 0, 1000)),
    );
    acc.add("repoUrl", opt(&v.repo_url, |s| s_len(trimmed(s), 0, 500)));
    acc.finish()
}
pub fn validate_start_worker_run_input(v: &StartWorkerRunInput) -> Check {
    let mut acc = Acc::new();
    acc.add("taskId", id(&v.task_id));
    acc.add("branch", opt_s(&v.branch, 1, 500));
    acc.add("worktree", opt_s(&v.worktree, 1, 1000));
    acc.finish()
}
pub fn validate_update_worker_run_input(v: &UpdateWorkerRunInput) -> Check {
    let mut acc = Acc::new();
    acc.add("sessionId", opt_s(&v.session_id, 1, 200));
    acc.add("branch", opt_s(&v.branch, 1, 500));
    acc.add("worktree", opt_s(&v.worktree, 1, 1000));
    acc.add("prUrl", opt_s(&v.pr_url, 1, 500));
    acc.add("error", opt_s(&v.error, 0, WORKER_ERROR_MAX));
    acc.add("exitCode", dopt(&v.exit_code, |n| safe_int(*n)));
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
    if !any && acc.is_empty() {
        acc.add_root(Err(custom("At least one field is required")));
    }
    acc.finish()
}
pub fn validate_worker_stopped_input(v: &WorkerStoppedInput) -> Check {
    one("reason", s_len(chars(&v.reason), 1, 500))
}
pub fn validate_project_activity_query(v: &ProjectActivityQuery) -> Check {
    one("limit", i_rng(v.limit, 1, 500))
}
pub fn validate_task_activity_query(v: &TaskActivityQuery) -> Check {
    one("limit", i_rng(v.limit, 1, 200))
}
pub fn validate_milestones_page_query(v: &MilestonesPageQuery) -> Check {
    let mut acc = Acc::new();
    acc.add("limit", i_rng(v.limit, 1, 100));
    acc.add("offset", i_rng(v.offset, 0, SAFE_INT_MAX));
    acc.finish()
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

/// `status` of `GET /api/questions`: `open` (default) | `answered` | `provisional` (provisional answers to review).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AllQuestionsStatus {
    Open,
    Answered,
    Provisional,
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
    /// The inner limits of TemplateName / MilestoneName / SprintRef / Label* / AppTypeName / DueDate /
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
        #[serde(serialize_with = "crate::js_num::opt")]
        pub budget_usd: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub owner_action: Option<bool>,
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
        pub dod_not_applicable: Option<Vec<DodNotApplicable>>,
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
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub budget_usd: Option<Option<f64>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub owner_action: Option<bool>,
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
        pub matched_in: PrMatchedIn,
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
        /// Overlap warnings.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub warnings: Option<Vec<OverlapWarning>>,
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
        /// Question kind.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub kind: Option<QuestionKind>,
        /// The advised option; must be one of `options`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub recommended: Option<String>,
        /// What the agent does meanwhile.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub if_no_answer: Option<String>,
        /// Topic a standing grant can answer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub topic: Option<String>,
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
        /// open | answered | cancelled.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<QuestionStatus>,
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
    /// A row of `GET /api/waiting`: an open question, an owner-action task or a handoff owner action.
    pub struct WaitingItem {
        pub kind: WaitingKind,
        /// Question id, task id, or `<task id>:<index>` of a handoff action, by `kind`.
        pub id: Id,
        pub project_id: Id,
        pub project_name: String,
        pub task_id: Id,
        pub task_key: Option<String>,
        pub task_title: String,
        pub since: Timestamp,
        pub blocks: Vec<TaskRef>,
        pub question: Option<QuestionWithProject>,
        /// The action, for `kind: handoff` only.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub text: Option<String>,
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

fn subtask_title(s: &str) -> Check {
    s_len(chars(s), 1, 300)
}
/// `SubtaskSpecSchema` = `z.union([SubtaskTitle, z.object({ title, estimate, model })])`.
fn spec_ok(s: &SubtaskSpec) -> Check {
    match s {
        SubtaskSpec::Title(t) => subtask_title(t)
            .map_err(|e| union_fail(vec![e.issues, invalid_type("object", "string").issues])),
        SubtaskSpec::Full(f) => one("title", subtask_title(&f.title))
            .map_err(|e| union_fail(vec![invalid_type("string", "object").issues, e.issues])),
    }
}
fn specs_ok(a: &[SubtaskSpec], min: usize, max: usize) -> Check {
    arr_of(a, min, max, spec_ok)
}
fn deps_ok(a: &Option<Vec<Id>>) -> Check {
    opt_arr(a, 0, MAX_DEPENDENCIES, |s| id(s))
}
fn file_paths(a: &Option<Vec<String>>, max: usize) -> Check {
    strs(a, 0, max, validate_file_path)
}
fn commit_shas(a: &Option<Vec<String>>, max: usize) -> Check {
    strs(a, 0, max, validate_commit_sha)
}
fn pr_urls(a: &Option<Vec<String>>, max: usize) -> Check {
    strs(a, 0, max, validate_pr_url)
}
fn id_list(a: &Option<Vec<String>>, min: usize, max: usize) -> Check {
    strs(a, min, max, id)
}
/// `templateParams` is a string to string record (`TemplateParamValues`).
fn template_params(p: &Obj) -> Check {
    let mut acc = Acc::new();
    let mut values = TemplateParamValues::new();
    for (k, v) in p {
        match v {
            Value::String(s) => {
                values.insert(k.clone(), s.clone());
            }
            _ => acc.add(k.as_str(), Err(invalid_type("string", received(Some(v))))),
        }
    }
    acc.add_root(validate_template_param_values(&values));
    acc.finish()
}

/// The leading fields of `CreateTaskInput` (up to `criteria`), then `agentId`, then the rest: `CreateTaskInput` has
/// `agentId` between the two halves, a bulk item has `key` after them.
fn create_head(acc: &mut Acc, v: &CreateTaskFields) {
    acc.add("title", s_len(chars(&v.title), 1, 300));
    acc.add("description", opt_s(&v.description, 0, 10000));
    acc.add("subtasks", opt(&v.subtasks, |s| specs_ok(s, 0, 100)));
    acc.add("criteria", opt(&v.criteria, |c| validate_criteria_texts(c)));
}
fn create_tail(acc: &mut Acc, v: &CreateTaskFields) {
    acc.add("blockedBy", deps_ok(&v.blocked_by));
    acc.add("template", opt(&v.template, |s| validate_template_name(s)));
    acc.add("templateParams", opt(&v.template_params, template_params));
    acc.add("milestoneId", opt_id(&v.milestone_id));
    acc.add(
        "milestone",
        opt(&v.milestone, |s| validate_milestone_name(s)),
    );
    acc.add("sprintId", opt_id(&v.sprint_id));
    acc.add("sprint", opt(&v.sprint, |s| validate_sprint_ref(s)));
    acc.add("labels", opt(&v.labels, |l| validate_label_names(l)));
    acc.add("labelIds", opt(&v.label_ids, |l| validate_label_ids(l)));
    acc.add("appTypeId", opt_id(&v.app_type_id));
    acc.add("appType", opt(&v.app_type, |s| validate_app_type_name(s)));
    acc.add(
        "fieldValues",
        opt(&v.field_values, validate_field_values_by_id),
    );
    acc.add("fields", opt(&v.fields, validate_field_values_by_name));
    acc.add("parentId", opt_id(&v.parent_id));
    acc.add("dueDate", opt(&v.due_date, |s| validate_due_date(s)));
    acc.add("budgetUsd", opt(&v.budget_usd, |b| validate_budget_usd(*b)));
}

pub fn validate_create_task_fields(v: &CreateTaskFields) -> Check {
    let mut acc = Acc::new();
    create_head(&mut acc, v);
    create_tail(&mut acc, v);
    acc.finish()
}
pub fn validate_create_task_input(v: &CreateTaskInput) -> Check {
    let mut acc = Acc::new();
    acc.add("projectId", id(&v.project_id));
    create_head(&mut acc, &v.task);
    acc.add("agentId", opt_id(&v.agent_id));
    create_tail(&mut acc, &v.task);
    acc.finish()
}
pub fn validate_create_tasks_input(v: &CreateTasksInput) -> Check {
    let mut acc = Acc::new();
    acc.add("projectId", id(&v.project_id));
    acc.add("agentId", opt_id(&v.agent_id));
    acc.add("tasks", validate_create_tasks_items(&v.tasks));
    acc.finish()
}
pub fn validate_create_tasks_body(v: &CreateTasksBody) -> Check {
    one("tasks", validate_create_tasks_items(&v.tasks))
}
/// The `tasks` array of a bulk create: items, length, then the unique-keys `.refine`.
fn validate_create_tasks_items(items: &[CreateTasksItem]) -> Check {
    let mut acc = Acc::new();
    acc.add_root(each(items, |i| {
        let mut acc = Acc::new();
        create_head(&mut acc, &i.task);
        create_tail(&mut acc, &i.task);
        acc.add(
            "key",
            opt(&i.key, |k| s_len(trimmed(k), 1, BULK_TASK_KEY_MAX)),
        );
        acc.finish()
    }));
    acc.add_root(a_len(items.len(), 1, MAX_BULK_TASKS));
    let mut keys: Vec<&str> = items.iter().filter_map(|i| i.key.as_deref()).collect();
    let n = keys.len();
    keys.sort_unstable();
    keys.dedup();
    if keys.len() != n && acc.is_empty() {
        acc.add_root(Err(custom("task keys must be unique within the batch")));
    }
    acc.finish()
}
pub fn validate_agent_answers_query(v: &AgentAnswersQuery) -> Check {
    let mut acc = Acc::new();
    acc.add("since", opt(&v.since, |s| iso_datetime(s, false)));
    acc.finish()
}
const DOD_NA_REASON_MAX: usize = 500;
fn validate_dod_na(v: &DodNotApplicable) -> Check {
    let mut acc = Acc::new();
    acc.add("id", id(&v.id));
    acc.add(
        "reason",
        s_len(chars(v.reason.trim()), 1, DOD_NA_REASON_MAX),
    );
    acc.finish()
}
pub fn validate_update_task_input(v: &UpdateTaskInput) -> Check {
    let mut acc = Acc::new();
    acc.add("title", opt_s(&v.title, 1, 300));
    acc.add("description", dopt_s(&v.description, 10000));
    acc.add("notes", dopt_s(&v.notes, 20000));
    acc.add("assignedAgentId", dopt_id(&v.assigned_agent_id));
    acc.add("position", opt(&v.position, |n| safe_int(*n)));
    acc.add("blockedBy", deps_ok(&v.blocked_by));
    acc.add("summary", dopt(&v.summary, validate_summary_input));
    acc.add("files", file_paths(&v.files, LINK_FILES_PER_ENTITY));
    acc.add("commits", commit_shas(&v.commits, LINK_COMMITS_PER_ENTITY));
    acc.add("prs", pr_urls(&v.prs, LINK_PRS_PER_ENTITY));
    acc.add("dodConfirmed", id_list(&v.dod_confirmed, 0, MAX_DOD_ITEMS));
    acc.add(
        "dodNotApplicable",
        opt_arr(&v.dod_not_applicable, 0, MAX_DOD_ITEMS, validate_dod_na),
    );
    acc.add("milestoneId", dopt_id(&v.milestone_id));
    acc.add(
        "milestone",
        dopt(&v.milestone, |s| validate_milestone_name(s)),
    );
    acc.add("sprintId", dopt_id(&v.sprint_id));
    acc.add("sprint", dopt(&v.sprint, |s| validate_sprint_ref(s)));
    acc.add("labels", opt(&v.labels, |l| validate_label_names(l)));
    acc.add("labelIds", opt(&v.label_ids, |l| validate_label_ids(l)));
    acc.add("appTypeId", dopt_id(&v.app_type_id));
    acc.add("appType", dopt(&v.app_type, |s| validate_app_type_name(s)));
    acc.add(
        "fieldValues",
        opt(&v.field_values, validate_field_values_by_id),
    );
    acc.add("fields", opt(&v.fields, validate_field_values_by_name));
    acc.add("parentId", dopt_id(&v.parent_id));
    acc.add("dueDate", dopt(&v.due_date, |s| validate_due_date(s)));
    acc.add(
        "budgetUsd",
        dopt(&v.budget_usd, |b| validate_budget_usd(*b)),
    );
    acc.finish()
}
pub fn validate_bulk_task_patch(p: &BulkTaskPatch) -> Check {
    let mut acc = Acc::new();
    acc.add("assignedAgentId", dopt_id(&p.assigned_agent_id));
    acc.add("milestoneId", dopt_id(&p.milestone_id));
    acc.add("sprintId", dopt_id(&p.sprint_id));
    acc.add("dueDate", dopt(&p.due_date, |s| validate_due_date(s)));
    acc.add(
        "addLabelIds",
        opt(&p.add_label_ids, |l| validate_label_ids(l)),
    );
    acc.add(
        "removeLabelIds",
        opt(&p.remove_label_ids, |l| validate_label_ids(l)),
    );
    acc.add(
        "fieldValues",
        opt(&p.field_values, validate_field_values_by_id),
    );
    acc.add("fields", opt(&p.fields, validate_field_values_by_name));
    acc.add("parentId", dopt_id(&p.parent_id));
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
    // the `.refine`s only run when every field passed (zod skips them after a field issue)
    let fields_ok = acc.is_empty();
    if !any && fields_ok {
        acc.add_root(Err(custom("patch must set at least one field")));
    }
    let (add, rem) = (
        p.add_label_ids.as_deref().unwrap_or(&[]),
        p.remove_label_ids.as_deref().unwrap_or(&[]),
    );
    if fields_ok && add.iter().any(|id| rem.contains(id)) {
        acc.add_root(Err(custom("a label cannot be added and removed at once")));
    }
    acc.finish()
}
pub fn validate_bulk_update_tasks_input(v: &BulkUpdateTasksInput) -> Check {
    let mut acc = Acc::new();
    acc.add("ids", arr_of(&v.ids, 1, MAX_BULK_TASKS, |s| id(s)));
    acc.add("patch", validate_bulk_task_patch(&v.patch));
    acc.finish()
}
pub fn validate_bulk_delete_tasks_input(v: &BulkDeleteTasksInput) -> Check {
    one("ids", arr_of(&v.ids, 1, MAX_BULK_TASKS, |s| id(s)))
}
pub fn validate_clone_task_input(v: &CloneTaskInput) -> Check {
    let mut acc = Acc::new();
    acc.add("title", opt_s(&v.title, 1, 300));
    acc.add("milestoneId", dopt_id(&v.milestone_id));
    acc.add(
        "milestone",
        dopt(&v.milestone, |s| validate_milestone_name(s)),
    );
    acc.finish()
}
pub fn validate_add_subtasks_input(v: &AddSubtasksInput) -> Check {
    one("titles", specs_ok(&v.titles, 1, 100))
}
pub fn validate_update_subtask_input(v: &UpdateSubtaskInput) -> Check {
    let mut acc = Acc::new();
    acc.add("title", opt_s(&v.title, 1, 300));
    acc.add("notes", dopt_s(&v.notes, 20000));
    acc.add("position", opt(&v.position, |n| safe_int(*n)));
    acc.add("files", file_paths(&v.files, LINK_FILES_PER_ENTITY));
    acc.add("commits", commit_shas(&v.commits, LINK_COMMITS_PER_ENTITY));
    acc.add("effort", dopt(&v.effort, validate_effort_input));
    acc.finish()
}
pub fn validate_return_task_input(v: &ReturnTaskInput) -> Check {
    one("comment", s_len(trimmed(&v.comment), 1, RETURN_COMMENT_MAX))
}
pub fn validate_move_task_input(v: &MoveTaskInput) -> Check {
    one("beforeId", dopt_id(&v.before_id))
}
pub fn validate_move_subtask_input(v: &MoveSubtaskInput) -> Check {
    one("beforeId", dopt_id(&v.before_id))
}
pub fn validate_move_criterion_input(v: &crate::model_a::MoveCriterionInput) -> Check {
    one("beforeId", dopt_id(&v.before_id))
}
pub fn validate_add_links_input(v: &AddLinksInput) -> Check {
    let mut acc = Acc::new();
    acc.add("subtaskId", opt_id(&v.subtask_id));
    acc.add("files", file_paths(&v.files, LINK_FILES_PER_CALL));
    acc.add("commits", commit_shas(&v.commits, LINK_COMMITS_PER_CALL));
    acc.add("prs", pr_urls(&v.prs, LINK_PRS_PER_CALL));
    if let Some(src) = &v.pr_source {
        acc.add(
            "prSource",
            one(
                "matchedKey",
                if TASK_KEY_RX.is_match(&src.matched_key) {
                    Ok(())
                } else {
                    Err(regex_fail(TASK_KEY_SOURCE))
                },
            ),
        );
    }
    acc.add(
        "commitMeta",
        opt_arr(
            &v.commit_meta,
            0,
            LINK_COMMITS_PER_CALL,
            validate_commit_meta_input,
        ),
    );
    // the object level `.refine`s, in schema order; zod skips them after a field issue
    if !acc.is_empty() {
        return acc.finish();
    }
    let n = |a: &Option<Vec<String>>| a.as_ref().map_or(0, Vec::len);
    if n(&v.files) + n(&v.commits) + n(&v.prs) == 0 {
        acc.add_root(Err(custom("provide files, commits or prs")));
    }
    if v.subtask_id.as_deref().is_some_and(|s| !s.is_empty()) && n(&v.prs) > 0 {
        acc.add("prs", Err(custom("prs are task-level: omit subtaskId")));
    }
    if v.pr_source.is_some() && n(&v.prs) != 1 {
        acc.add("prSource", Err(custom("prSource needs exactly one PR")));
    }
    let commits = v.commits.as_deref().unwrap_or(&[]);
    if v.commit_meta
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .any(|m| !commits.iter().any(|c| sha_matches(&m.sha, c)))
    {
        acc.add(
            "commitMeta",
            Err(custom("every commitMeta sha must match one of commits")),
        );
    }
    acc.finish()
}
const TASK_KEY_SOURCE: &str = "/^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$/i";
static TASK_KEY_RX: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(r"^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$")
        .case_insensitive(true)
        .unicode(false)
        .build()
        .expect("valid task key pattern")
});
pub fn validate_sync_subtasks_input(v: &SyncSubtasksInput) -> Check {
    one(
        "items",
        arr_of(&v.items, 0, 100, |i| one("title", subtask_title(&i.title))),
    )
}
pub fn validate_add_note_input(v: &AddNoteInput) -> Check {
    let mut acc = Acc::new();
    acc.add("text", s_len(chars(&v.text), 1, 20000));
    acc.add("subtaskId", opt_id(&v.subtask_id));
    acc.finish()
}
pub fn validate_list_note_versions_query(v: &ListNoteVersionsQuery) -> Check {
    one("subtaskId", opt_id(&v.subtask_id))
}
pub fn validate_list_documents_query(v: &ListDocumentsQuery) -> Check {
    one("subtaskId", opt_id(&v.subtask_id))
}
pub fn validate_list_note_entries_query(v: &ListNoteEntriesQuery) -> Check {
    let mut acc = Acc::new();
    acc.add("subtaskId", opt_id(&v.subtask_id));
    acc.add("before", opt(&v.before, |s| iso_datetime(s, true)));
    acc.add("beforeId", opt_id(&v.before_id));
    acc.add("limit", i_rng(v.limit, 1, NOTE_ENTRIES_PAGE_MAX));
    acc.finish()
}
pub fn validate_get_document_query(v: &GetDocumentQuery) -> Check {
    one("version", opt(&v.version, |n| i_rng(*n, 1, i64::MAX)))
}
pub fn validate_ask_human_input(v: &AskHumanInput) -> Check {
    let mut acc = Acc::new();
    acc.add("question", s_len(chars(&v.question), 1, 2000));
    acc.add("subtaskId", opt_id(&v.subtask_id));
    acc.add(
        "options",
        opt(&v.options, |o| {
            arr_of(o, 1, MAX_QUESTION_OPTIONS, |s| {
                s_len(chars(s), 1, MAX_QUESTION_OPTION_LENGTH)
            })
        }),
    );
    acc.add(
        "toUser",
        opt(&v.to_user, |s| s_len(trimmed(s), 1, USER_NAME_MAX)),
    );
    acc.add(
        "recommended",
        opt(&v.recommended, |s| {
            s_len(chars(s), 1, MAX_QUESTION_OPTION_LENGTH)
        }),
    );
    acc.add(
        "ifNoAnswer",
        opt(&v.if_no_answer, |s| {
            s_len(trimmed(s), 1, QUESTION_IF_NO_ANSWER_MAX)
        }),
    );
    acc.add(
        "topic",
        opt(&v.topic, |s| {
            s_len(trimmed(s), 1, crate::model_b::GRANT_TOPIC_MAX)
        }),
    );
    if acc.is_empty()
        && let Some(r) = &v.recommended
        && !v.options.iter().flatten().any(|o| o == r)
    {
        acc.add(
            "recommended",
            Err(custom("recommended must be one of options")),
        );
    }
    acc.finish()
}
pub fn validate_answer_question_input(v: &AnswerQuestionInput) -> Check {
    one("answer", s_len(chars(&v.answer), 1, 10000))
}
pub fn validate_cancel_question_input(v: &CancelQuestionInput) -> Check {
    one("reason", opt(&v.reason, |s| s_len(trimmed(s), 1, 500)))
}
pub fn validate_wait_for_answer_input(v: &WaitForAnswerInput) -> Check {
    let mut acc = Acc::new();
    acc.add("questionId", id(&v.question_id));
    acc.add(
        "timeoutSec",
        opt(&v.timeout_sec, |n| i_rng(*n, 0, i64::MAX)),
    );
    acc.finish()
}
pub fn validate_all_questions_query(v: &AllQuestionsQuery) -> Check {
    one("limit", i_rng(v.limit, 1, ALL_QUESTIONS_LIMIT_MAX))
}
pub fn validate_post_message_input(v: &PostMessageInput) -> Check {
    let mut acc = Acc::new();
    acc.add("projectId", id(&v.project_id));
    acc.add("text", s_len(trimmed(&v.text), 1, MESSAGE_TEXT_MAX));
    acc.add("toAgentId", opt_id(&v.to_agent_id));
    acc.add("agentId", opt_id(&v.agent_id));
    acc.finish()
}
pub fn validate_read_messages_input(v: &ReadMessagesInput) -> Check {
    let mut acc = Acc::new();
    acc.add("agentId", id(&v.agent_id));
    acc.add("since", opt(&v.since, |s| iso_datetime(s, false)));
    acc.add(
        "limit",
        opt(&v.limit, |n| i_rng(*n, 1, READ_MESSAGES_MAX_LIMIT)),
    );
    acc.add("cursor", opt_s(&v.cursor, 1, READ_MESSAGES_CURSOR_MAX));
    acc.finish()
}
pub fn validate_mark_messages_read_input(v: &MarkMessagesReadInput) -> Check {
    let mut acc = Acc::new();
    acc.add("agentId", id(&v.agent_id));
    acc.add("upTo", opt_id(&v.up_to));
    acc.finish()
}
pub fn validate_list_messages_query(v: &ListMessagesQuery) -> Check {
    one("limit", i_rng(v.limit, 1, 200))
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
        pub task: TaskWithoutDescription,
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
        pub claimed_at: Option<Timestamp>,
        pub subtask_counts: SubtaskCounts,
    }
    pub struct OverviewCounts {
        #[serde(rename = "needs_input")]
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
        #[serde(serialize_with = "crate::js_num::f64")]
        pub avg_seconds: f64,
        #[serde(serialize_with = "crate::js_num::opt")]
        pub avg_input_tokens: Option<f64>,
        #[serde(serialize_with = "crate::js_num::opt")]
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
        #[serde(serialize_with = "crate::js_num::f64")]
        pub avg_seconds: f64,
        #[serde(serialize_with = "crate::js_num::opt")]
        pub avg_input_tokens: Option<f64>,
        #[serde(serialize_with = "crate::js_num::opt")]
        pub avg_output_tokens: Option<f64>,
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
    /// `GET /api/agents/effort` row.
    pub struct AgentCost {
        pub agent_id: Id,
        pub project_id: Id,
        pub entries: u64,
        pub seconds: u64,
        #[serde(serialize_with = "crate::js_num::opt")]
        pub cost_usd: Option<f64>,
    }
    pub struct ModelEffort {
        pub model: Option<String>,
        pub count: u64,
        pub total_seconds: u64,
        #[serde(serialize_with = "crate::js_num::f64")]
        pub avg_seconds: f64,
        pub with_tokens: u64,
        pub input_tokens: u64,
        pub output_tokens: u64,
        pub cache_read_tokens: u64,
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
    /// Estimate error of one group; `buckets` counts per ESTIMATE_RATIO_BUCKETS entry.
    pub struct EstimateErrorGroup {
        pub key: Option<String>,
        pub name: String,
        pub count: u64,
        #[serde(serialize_with = "crate::js_num::f64")]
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
        #[serde(serialize_with = "crate::js_num::f64")]
        pub cost_usd: f64,
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub budget_usd: Option<Option<f64>>,
    }
    pub struct CostPrice {
        pub model: String,
        #[serde(serialize_with = "crate::js_num::f64")]
        pub input: f64,
        #[serde(serialize_with = "crate::js_num::f64")]
        pub output: f64,
        #[serde(serialize_with = "crate::js_num::f64")]
        pub cache_read: f64,
    }
    pub struct MetricsCost {
        #[serde(serialize_with = "crate::js_num::f64")]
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

pub fn validate_metrics_query(v: &MetricsQuery) -> Check {
    let mut acc = Acc::new();
    acc.add("from", pre_datetime(&v.from));
    acc.add("to", pre_datetime(&v.to));
    acc.add(
        "weeks",
        opt(&v.weeks, |n| i_rng(*n, 1, METRICS_THROUGHPUT_WEEKS_MAX)),
    );
    acc.finish()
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

pub fn validate_timeline_query(v: &TimelineQuery) -> Check {
    let mut acc = Acc::new();
    acc.add("from", pre_datetime(&v.from));
    acc.add("to", pre_datetime(&v.to));
    acc.add(
        "gapMin",
        opt(&v.gap_min, |n| i_rng(*n, 1, TIMELINE_GAP_MIN_MAX)),
    );
    acc.finish()
}
pub fn validate_time_travel_query(v: &TimeTravelQuery) -> Check {
    one("at", iso_datetime(&v.at, true))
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

pub fn validate_restore_board_input(v: &RestoreBoardInput) -> Check {
    one("token", s_len(chars(&v.token), 1, 200))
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
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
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
        #[serde(default, with = "crate::js_num::dopt", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<f64>")]
        pub cost_usd: Option<Option<f64>>,
    }
}

/// `DateOrDatetime` = `z.union([z.iso.date(), z.iso.datetime({ offset: true })])`, after `emptyAsAbsent`.
fn date_or_datetime(s: &Option<String>) -> Check {
    opt(s, |s| {
        if s.trim().is_empty() {
            return Ok(());
        }
        match (validate_due_date(s), iso_datetime(s, true)) {
            (Err(d), Err(t)) => Err(union_fail(vec![d.issues, t.issues])),
            _ => Ok(()),
        }
    })
}

pub fn validate_export_query(v: &ExportQuery) -> Check {
    validate_since_until(&v.since, &v.until)
}

/// `since` / `until` as `DateOrDatetime` plus "since must not be after until" (export and digest queries).
pub fn validate_since_until(since: &Option<String>, until: &Option<String>) -> Check {
    let mut acc = Acc::new();
    acc.add("since", date_or_datetime(since));
    acc.add("until", date_or_datetime(until));
    if !acc.is_empty() {
        return acc.finish();
    }
    if let (Some(s), Some(u)) = (since, until) {
        // shortcut: both date-only (or both UTC `Z` datetimes) compare lexicographically; a mixed form with an offset
        // is not compared here (needs date arithmetic), the HTTP layer resolves it.
        let day = |d: &String| validate_due_date(d).is_ok();
        let (a, b) = (
            if day(s) {
                format!("{s}T00:00:00.000Z")
            } else {
                s.clone()
            },
            if day(u) {
                format!("{u}T23:59:59.999Z")
            } else {
                u.clone()
            },
        );
        if a.ends_with('Z') && b.ends_with('Z') && a > b {
            acc.add("since", Err(custom("since must not be after until")));
        }
    }
    acc.finish()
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
        let q: TaskPageQuery = serde_json::from_value(json!({"status": ["todo"]})).unwrap();
        assert_eq!(
            (q.limit, q.sort.clone()),
            (50, TaskPageSort::Builtin(TaskSort::Position))
        );
        assert!(validate_task_page_query(&q).is_ok());
        let bad = TaskPageQuery { limit: 201, ..q };
        assert_eq!(
            validate_task_page_query(&bad).unwrap_err().to_string(),
            "Too big: expected number to be <=200"
        );
        rt::<TaskPage>(json!({"items": [], "nextCursor": null, "total": 0}));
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
            validate_register_worker_input(&r).unwrap_err().to_string(),
            "Too big: expected number to be <=8"
        );
        r.slot = 1;
        assert!(validate_register_worker_input(&r).is_ok());
        let u: UpdateWorkerRunInput = serde_json::from_value(json!({})).unwrap();
        assert_eq!(
            validate_update_worker_run_input(&u)
                .unwrap_err()
                .to_string(),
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
            validate_create_tasks_input(&c).unwrap_err().to_string(),
            "task keys must be unique within the batch"
        );
        let c = CreateTasksInput { tasks: vec![], ..c };
        assert_eq!(
            validate_create_tasks_input(&c).unwrap_err().to_string(),
            "Too small: expected array to have >=1 items"
        );
        let p: BulkTaskPatch =
            serde_json::from_value(json!({"addLabelIds":["l"],"removeLabelIds":["l"]})).unwrap();
        assert_eq!(
            validate_bulk_task_patch(&p).unwrap_err().to_string(),
            "a label cannot be added and removed at once"
        );
        let l: AddLinksInput =
            serde_json::from_value(json!({"subtaskId":"s","prs":["https://e.x/1"]})).unwrap();
        assert_eq!(
            validate_add_links_input(&l).unwrap_err().to_string(),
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
            validate_ask_human_input(&a).unwrap_err().to_string(),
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
        rt::<OverviewCounts>(json!({"needs_input":1,"in_review":0,"blocked":0,"in_progress":2}));
        let ms = json!({"todo":1,"in_progress":2,"in_review":3,"done":4,"blocked":5});
        rt::<StatusMs>(ms.clone());
        rt::<ThroughputWeek>(
            json!({"weekStart":"2026-01-05","created":1,"completed":2,"partial":false}),
        );
        let m: MetricsQuery = serde_json::from_value(json!({"weeks": 27})).unwrap();
        assert_eq!(
            validate_metrics_query(&m).unwrap_err().to_string(),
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
            validate_export_query(&bad).unwrap_err().to_string(),
            "since must not be after until"
        );
        rt::<ChangelogEntry>(
            json!({"taskId":"t","title":"x","completedAt":"c","completedBy":null,"summary":null,"summarySource":null,
            "remaining":"","commits":[],"files":[],"openSubtasks":0,"archived":false,"dueDate":null}),
        );
    }
}
