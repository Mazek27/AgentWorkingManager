//! The normalised import draft (`services/project-import/draft.ts`). Contract between the source parsers and the
//! import service:
//!
//! * A parser is pure: `(content, options) -> ImportDraft` (+ preview extras), no DB access. A file it cannot read at
//!   all is `AwmError::InvalidInput` (400, Node `InvalidInputError`). Row-level problems go into `errors` /
//!   `warnings` with the 1-based `row` and the parser keeps going.
//! * Every `DraftTask` value is already an AWM value; text is not trimmed to the limits (the service truncates with a
//!   warning). `ref` is the task's id in the file and `blocked_by` lists refs of other draft tasks.
//! * Labels and milestones are referenced by NAME (case-insensitive).
//! * `skipped` counts source rows left out on purpose; `rows` counts every source row considered.
//! * `ignored_fields` counts fields the parser recognised but cannot import (name -> number of tasks, in first-seen
//!   order: Node relies on object insertion order for the "Ignored fields: ..." message).
//! * Duplicate titles, the caps, `skipDuplicateTitles`, `createLabels` / `createMilestones` and the review gate are
//!   the service's job.

use awm_shared::model_a::{Estimate, LabelColor, Priority, Status, SubtaskModel, SubtaskStatus};
use awm_shared::model_b::HandoffLists;
use awm_shared::model_d::ImportIssue;
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct DraftSubtask {
    pub title: String,
    pub status: SubtaskStatus,
    pub estimate: Option<Estimate>,
    pub model: Option<SubtaskModel>,
    pub notes: Option<String>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftComment {
    pub body: String,
    /// Original author name; None = unknown.
    pub author: Option<String>,
    /// Original ISO-8601 time; None = unknown.
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftNoteEntry {
    pub body: String,
    /// Original author name; None = the importing actor.
    pub author: Option<String>,
    /// Index into the task's `subtasks`; None = a task-level entry.
    pub subtask_index: Option<usize>,
}

/// What the file said that AWM does not store as is (the `task.created` payload `imported`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DraftOriginal {
    pub created_at: Option<String>,
    pub completed_at: Option<String>,
    pub external_ref: Option<String>,
    pub assignee: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftOption {
    pub name: String,
    pub color: Option<LabelColor>,
}

/// A custom field definition of the file; `kind` (`type` in Node) is unchecked (an unknown one is dropped).
#[derive(Debug, Clone, PartialEq)]
pub struct DraftFieldDef {
    pub name: String,
    pub kind: String,
    pub options: Vec<DraftOption>,
    pub required: bool,
    pub on_card: bool,
    pub in_list: bool,
    pub filterable: bool,
    pub archived: bool,
}

/// A sprint of the file; `state` is unchecked (the importer always creates it planned).
#[derive(Debug, Clone, PartialEq)]
pub struct DraftSprint {
    pub name: String,
    pub goal: Option<String>,
    pub start_date: String,
    pub end_date: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftSummary {
    pub changed: String,
    pub remaining: String,
    pub lists: HandoffLists,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct DraftLinks {
    pub files: Vec<String>,
    pub commits: Vec<String>,
    pub prs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftCriterion {
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftDocument {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftTask {
    /// 1-based source row for issues (CSV file line, JSON task / card index + 1).
    pub row: i64,
    /// The task's id in the file (for `blocked_by`); None = none.
    pub r#ref: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: Status,
    pub priority: Priority,
    pub estimate: Option<Estimate>,
    /// Archived (applied to done tasks only).
    pub archived: bool,
    pub labels: Vec<String>,
    pub milestone: Option<String>,
    /// Sprint name; None = backlog.
    pub sprint: Option<String>,
    /// The task's own app type name (awm-json only); missing types are created.
    pub app_type: Option<String>,
    pub blocked_by: Vec<String>,
    /// Ref of the parent draft task; None = none. Unknown ref = warning, dropped.
    pub parent_ref: Option<String>,
    /// Due date `YYYY-MM-DD`; None = none.
    pub due_date: Option<String>,
    pub notes: Option<String>,
    pub note_entries: Vec<DraftNoteEntry>,
    /// Task comments (awm-json only), oldest first.
    pub comments: Vec<DraftComment>,
    pub summary: Option<DraftSummary>,
    pub links: DraftLinks,
    pub subtasks: Vec<DraftSubtask>,
    pub criteria: Vec<DraftCriterion>,
    pub documents: Vec<DraftDocument>,
    /// Custom field values by field NAME, raw (awm-json: typed values; CSV: the cell text, see `field_cells`).
    pub fields: Map<String, Value>,
    pub original: DraftOriginal,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftLabel {
    pub name: String,
    /// Unknown / invalid colours are dropped (the next unused palette colour is used).
    pub color: Option<LabelColor>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct DraftMilestone {
    pub name: String,
    pub description: Option<String>,
    /// `YYYY-MM-DD`; anything else is dropped with a warning.
    pub due_date: Option<String>,
    /// App type name of a milestone the import creates (awm-json only).
    pub app_type: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelationKind {
    Relates,
    Duplicates,
}

/// A non-blocking relation between two draft tasks, by ref.
#[derive(Debug, Clone, PartialEq)]
pub struct DraftRelation {
    pub from: String,
    pub to: String,
    pub kind: RelationKind,
}

/// CSV only: how task field values (raw cell strings) are read. `Awm` = an AWM export (lists `; `-joined with
/// escapes, `split_list`), `Loose` = any other CSV (lists split on `,` / `;`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldCells {
    Awm,
    Loose,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ImportDraft {
    pub tasks: Vec<DraftTask>,
    pub relations: Vec<DraftRelation>,
    pub labels: Vec<DraftLabel>,
    pub milestones: Vec<DraftMilestone>,
    pub sprints: Vec<DraftSprint>,
    /// App types of the file (awm-json, `{name, color}` like labels); None = the file has none.
    pub app_types: Option<Vec<DraftLabel>>,
    pub field_defs: Vec<DraftFieldDef>,
    /// None = values are typed (awm-json).
    pub field_cells: Option<FieldCells>,
    pub warnings: Vec<ImportIssue>,
    pub errors: Vec<ImportIssue>,
    /// Field name -> number of tasks carrying it, in first-seen order.
    pub ignored_fields: Vec<(String, usize)>,
    /// Source rows / items considered (tasks + skipped).
    pub rows: usize,
    /// Rows the parser left out on purpose (with a warning each).
    pub skipped: usize,
}

/// An empty draft to fill.
pub fn empty_draft() -> ImportDraft {
    ImportDraft::default()
}

/// A draft task with the defaults (todo, p2, no estimate, nothing linked); override with struct update syntax.
pub fn draft_task(row: i64, title: impl Into<String>) -> DraftTask {
    DraftTask {
        row,
        r#ref: None,
        title: title.into(),
        description: None,
        status: Status::Todo,
        priority: Priority::P2,
        estimate: None,
        archived: false,
        labels: vec![],
        milestone: None,
        sprint: None,
        app_type: None,
        blocked_by: vec![],
        parent_ref: None,
        due_date: None,
        notes: None,
        note_entries: vec![],
        comments: vec![],
        summary: None,
        links: DraftLinks::default(),
        subtasks: vec![],
        criteria: vec![],
        documents: vec![],
        fields: Map::new(),
        original: DraftOriginal::default(),
    }
}

/// A draft subtask with the defaults (todo, no estimate / model / notes / links).
pub fn draft_subtask(title: impl Into<String>) -> DraftSubtask {
    DraftSubtask {
        title: title.into(),
        status: SubtaskStatus::Todo,
        estimate: None,
        model: None,
        notes: None,
        files: vec![],
        commits: vec![],
    }
}

fn issue(message: &str, row: Option<i64>) -> ImportIssue {
    ImportIssue {
        row,
        message: message.to_string(),
    }
}

/// Adds a warning.
pub fn warn(draft: &mut ImportDraft, message: &str, row: Option<i64>) {
    draft.warnings.push(issue(message, row));
}

/// Adds an error.
pub fn fail(draft: &mut ImportDraft, message: &str, row: Option<i64>) {
    draft.errors.push(issue(message, row));
}

/// Counts `n` tasks carrying the ignored field `name`.
pub fn ignore_field(draft: &mut ImportDraft, name: &str, n: usize) {
    match draft.ignored_fields.iter_mut().find(|(k, _)| k == name) {
        Some((_, c)) => *c += n,
        None => draft.ignored_fields.push((name.to_string(), n)),
    }
}
