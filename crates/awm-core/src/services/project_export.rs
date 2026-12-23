//! Read-only full task export (`services/project-export.ts`, CONTRACT "Export and import"): no activity rows, no
//! events. The export file is a format users keep: JSON and CSV are byte-for-byte what the Node server wrote
//! (goldens recorded by `crates/awm-core/golden/record-project-export.mjs`).
//!
//! The output tasks are [`ExportedTask`], not `awm_shared::ExportTask`: the contract type is the lenient READ side
//! (`None` is skipped when serialising) while the export writes explicit `null`s in a fixed key order.
//! SQL lives in `awm_db::repo::project_export`.

mod json;

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::csv::{CsvDelimiter, guard_cell, join_list, stringify_csv};
use super::projects::ProjectsService;
use super::task_fields::{decode_field_value, format_field_value};
use super::task_queries::parse_summary;
use crate::errors::AwmError;
use crate::util::{SERVER_VERSION, iso};
use awm_db::repo::project_export::{self as repo, Scope};
use awm_db::repo::task_fields::ValueCols;
use awm_shared::model_a::{AWM_PROTOCOL_VERSION, FieldDef, FieldOption, FieldType, FieldValue};
use awm_shared::model_b::TaskSummary;
use awm_shared::model_d::{EXPORT_FORMAT, EXPORT_VERSION, ExportScope, ExportTaskFormat};
use json::{js_number_string, to_pretty, write_json};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};

/// Tasks read per keyset page.
pub const EXPORT_PAGE_SIZE: usize = 200;

#[derive(Debug, Clone)]
pub struct ProjectExportOptions {
    /// Default `all`.
    pub scope: ExportScope,
    /// Default true.
    pub include_archived: bool,
    /// Default false: include the latest version of each task-level document.
    pub documents: bool,
}

impl Default for ProjectExportOptions {
    fn default() -> Self {
        Self {
            scope: ExportScope::All,
            include_archived: true,
            documents: false,
        }
    }
}

impl ProjectExportOptions {
    fn repo_scope(&self) -> Scope {
        match self.scope {
            ExportScope::All => Scope::All,
            ExportScope::Open => Scope::Open,
            ExportScope::Done => Scope::Done,
        }
    }

    fn scope_name(&self) -> &'static str {
        match self.scope {
            ExportScope::All => "all",
            ExportScope::Open => "open",
            ExportScope::Done => "done",
        }
    }
}

// ---------------------------------------------------------------------------
// One task of the export
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct SourceNoteEntry {
    pub body: String,
    pub author: Option<String>,
    pub created_at: String,
    pub subtask_index: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SourceComment {
    pub body: String,
    pub author: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SourceSubtask {
    pub title: String,
    pub status: String,
    /// `"M"` or a number of minutes.
    pub estimate: Option<Value>,
    pub model: Option<String>,
    pub notes: Option<String>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
}

/// Everything [`build_export_task`] needs for one task (already batch-loaded, no DB access).
#[derive(Debug, Clone, PartialEq)]
pub struct ExportTaskSource {
    pub id: String,
    /// `AWM-12`; None when the project has no key (or the task no number yet).
    pub key: Option<String>,
    /// Ref of the parent when it is in the export's scope, else None.
    pub parent_ref: Option<String>,
    pub due_date: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    pub estimate: Option<Value>,
    pub archived_at: Option<String>,
    pub labels: Vec<String>,
    pub milestone: Option<String>,
    /// Refs of other exported tasks only.
    pub blocked_by: Vec<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub assignee: Option<String>,
    pub notes: Option<String>,
    pub note_entries: Vec<SourceNoteEntry>,
    pub comments: Vec<SourceComment>,
    /// Raw handoff JSON text of the `summary` column.
    pub summary: Option<String>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    pub prs: Vec<String>,
    pub external_ref: Option<String>,
    pub subtasks: Vec<SourceSubtask>,
    /// Acceptance criteria in position order.
    pub criteria: Vec<(String, bool)>,
    /// Custom field values by field name (portable form); set (possibly empty) only when the project has fields.
    pub fields: Option<Map<String, Value>>,
    /// Name of the task's sprint (None inside = backlog); set only when the project has sprints.
    pub sprint: Option<Option<String>>,
    /// Name of the task's own app type; written only when set.
    pub app_type: Option<String>,
    /// Present only when documents were requested.
    pub documents: Option<Vec<(String, String)>>,
}

/// The export shape of one task: the same fields, in the order they are written.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportedTask {
    pub r#ref: String,
    pub key: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    pub estimate: Option<Value>,
    pub archived: bool,
    pub labels: Vec<String>,
    pub milestone: Option<String>,
    pub blocked_by: Vec<String>,
    pub parent_ref: Option<String>,
    pub due_date: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub assignee: Option<String>,
    pub notes: Option<String>,
    pub note_entries: Vec<SourceNoteEntry>,
    pub comments: Vec<SourceComment>,
    pub summary: Option<TaskSummary>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    pub prs: Vec<String>,
    pub external_ref: Option<String>,
    pub subtasks: Vec<SourceSubtask>,
    pub criteria: Vec<(String, bool)>,
    pub fields: Option<Map<String, Value>>,
    pub sprint: Option<Option<String>>,
    pub app_type: Option<String>,
    pub documents: Option<Vec<(String, String)>>,
}

fn s_or_null(v: &Option<String>) -> Value {
    v.as_ref().map_or(Value::Null, |s| Value::String(s.clone()))
}

fn strings(v: &[String]) -> Value {
    Value::Array(v.iter().cloned().map(Value::String).collect())
}

impl ExportedTask {
    /// The JSON object of the task, keys in the fixed export order (a later ticket adds its field with one line here
    /// and a CSV column in [`EXPORT_CSV_COLUMNS`] / [`export_csv_row`]).
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("ref".into(), json!(self.r#ref));
        m.insert("key".into(), s_or_null(&self.key));
        m.insert("title".into(), json!(self.title));
        m.insert("description".into(), s_or_null(&self.description));
        m.insert("status".into(), json!(self.status));
        m.insert("priority".into(), json!(self.priority));
        m.insert(
            "estimate".into(),
            self.estimate.clone().unwrap_or(Value::Null),
        );
        m.insert("archived".into(), json!(self.archived));
        m.insert("labels".into(), strings(&self.labels));
        m.insert("milestone".into(), s_or_null(&self.milestone));
        m.insert("blockedBy".into(), strings(&self.blocked_by));
        m.insert("parentRef".into(), s_or_null(&self.parent_ref));
        m.insert("dueDate".into(), s_or_null(&self.due_date));
        m.insert("position".into(), json!(self.position));
        m.insert("createdAt".into(), json!(self.created_at));
        m.insert("updatedAt".into(), json!(self.updated_at));
        m.insert("completedAt".into(), s_or_null(&self.completed_at));
        m.insert("assignee".into(), s_or_null(&self.assignee));
        m.insert("notes".into(), s_or_null(&self.notes));
        let entries = self.note_entries.iter().map(|e| {
            let mut o = Map::new();
            o.insert("body".into(), json!(e.body));
            o.insert("author".into(), s_or_null(&e.author));
            o.insert("createdAt".into(), json!(e.created_at));
            if let Some(i) = e.subtask_index {
                o.insert("subtaskIndex".into(), json!(i));
            }
            Value::Object(o)
        });
        m.insert("noteEntries".into(), Value::Array(entries.collect()));
        let comments = self.comments.iter().map(
            |c| json!({"body": c.body, "author": s_or_null(&c.author), "createdAt": c.created_at}),
        );
        m.insert("comments".into(), Value::Array(comments.collect()));
        m.insert(
            "summary".into(),
            self.summary.as_ref().map_or(Value::Null, |s| {
                let mut o = json!({"changed": s.changed, "remaining": s.remaining});
                if let (Some(o), Ok(Value::Object(lists))) =
                    (o.as_object_mut(), serde_json::to_value(&s.lists))
                {
                    o.extend(lists);
                }
                o
            }),
        );
        m.insert(
            "links".into(),
            json!({"files": self.files, "commits": self.commits, "prs": self.prs}),
        );
        m.insert("externalRef".into(), s_or_null(&self.external_ref));
        let subtasks = self.subtasks.iter().map(|s| {
            json!({
                "title": s.title,
                "status": s.status,
                "estimate": s.estimate.clone().unwrap_or(Value::Null),
                "model": s_or_null(&s.model),
                "notes": s_or_null(&s.notes),
                "files": s.files,
                "commits": s.commits,
            })
        });
        m.insert("subtasks".into(), Value::Array(subtasks.collect()));
        let criteria = self
            .criteria
            .iter()
            .map(|(text, done)| json!({"text": text, "done": done}));
        m.insert("criteria".into(), Value::Array(criteria.collect()));
        if let Some(f) = &self.fields {
            m.insert("fields".into(), Value::Object(f.clone()));
        }
        if let Some(s) = &self.sprint {
            m.insert("sprint".into(), s_or_null(s));
        }
        if let Some(a) = self.app_type.as_ref().filter(|a| !a.is_empty()) {
            m.insert("appType".into(), json!(a));
        }
        if let Some(docs) = &self.documents {
            let d = docs
                .iter()
                .map(|(name, content)| json!({"name": name, "content": content}));
            m.insert("documents".into(), Value::Array(d.collect()));
        }
        Value::Object(m)
    }
}

/// The export shape of one task. Pure; fixed key order so exports diff cleanly.
pub fn build_export_task(src: ExportTaskSource) -> ExportedTask {
    let handoff = parse_summary(src.summary.as_deref());
    ExportedTask {
        r#ref: src.id,
        key: src.key,
        title: src.title,
        description: src.description,
        status: src.status,
        priority: src.priority,
        estimate: src.estimate,
        archived: src.archived_at.is_some(),
        labels: src.labels,
        milestone: src.milestone,
        blocked_by: src.blocked_by,
        parent_ref: src.parent_ref,
        due_date: src.due_date,
        position: src.position,
        created_at: src.created_at,
        updated_at: src.updated_at,
        completed_at: src.completed_at,
        assignee: src.assignee,
        notes: src.notes,
        note_entries: src.note_entries,
        comments: src.comments,
        summary: handoff,
        files: src.files,
        commits: src.commits,
        prs: src.prs,
        external_ref: src.external_ref,
        subtasks: src.subtasks,
        criteria: src.criteria,
        fields: src.fields,
        sprint: src.sprint,
        app_type: src.app_type,
        documents: src.documents,
    }
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/// Base CSV columns, stable order (plan 2.3); later columns are appended after these.
pub const EXPORT_CSV_COLUMNS: [&str; 26] = [
    "ref",
    "title",
    "description",
    "status",
    "priority",
    "estimate",
    "labels",
    "milestone",
    "blocked_by",
    "archived",
    "assignee",
    "created_at",
    "updated_at",
    "completed_at",
    "subtasks",
    "notes",
    "summary_changed",
    "summary_remaining",
    "files",
    "commits",
    "prs",
    "external_ref",
    // Appended by later tickets (never reordered): task keys, parent tasks, due dates.
    "key",
    "parent",
    "due_date",
    // Acceptance criteria: `[x] text; [ ] text` (join_list escaping), appended after the base columns.
    "criteria",
];

/// Extra CSV columns a ticket appends after the base ones.
#[derive(Debug, Clone, Default)]
pub struct ExportCsvExtras {
    /// One `sprint` column right after the base ones (before the `field:` columns).
    pub sprint: bool,
    /// Names of the custom fields (definition order): one `field:<name>` column each.
    pub field_names: Vec<String>,
}

fn subtask_mark(status: &str) -> &'static str {
    match status {
        "in_progress" => "~",
        "done" => "x",
        "blocked" => "!",
        _ => " ",
    }
}

/// JS `String(v)` of a JSON scalar as the CSV writes it.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n
            .as_i64()
            .map(|i| i.to_string())
            .or_else(|| n.as_u64().map(|u| u.to_string()))
            .unwrap_or_else(|| js_number_string(n.as_f64().unwrap_or(0.0))),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// One `field:<name>` cell: lists joined like the other list cells, booleans `true` / `false`, text guarded.
fn field_cell(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::Array(a)) => {
            guard_cell(&join_list(&a.iter().map(js_string).collect::<Vec<_>>()))
        }
        Some(Value::String(s)) => guard_cell(s),
        Some(other) => js_string(other),
    }
}

/// One CSV row (cells in [`EXPORT_CSV_COLUMNS`] order) of an export task; text cells are spreadsheet-guarded.
pub fn export_csv_row(t: &ExportedTask, extras: &ExportCsvExtras) -> Vec<String> {
    let g = |s: &str| guard_cell(s);
    let opt = |s: &Option<String>| g(s.as_deref().unwrap_or(""));
    let list = |items: &[String]| g(&join_list(items));
    let subtasks = t
        .subtasks
        .iter()
        .map(|s| format!("[{}] {}", subtask_mark(&s.status), s.title))
        .collect::<Vec<_>>()
        .join("\n");
    let criteria: Vec<String> = t
        .criteria
        .iter()
        .map(|(text, done)| format!("[{}] {text}", if *done { "x" } else { " " }))
        .collect();
    let (changed, remaining) = t.summary.as_ref().map_or(("", String::new()), |s| {
        (s.changed.as_str(), s.remaining_text())
    });
    let mut row = vec![
        g(&t.r#ref),
        g(&t.title),
        opt(&t.description),
        t.status.clone(),
        t.priority.clone(),
        t.estimate.as_ref().map(js_string).unwrap_or_default(),
        list(&t.labels),
        opt(&t.milestone),
        list(&t.blocked_by),
        if t.archived { "true" } else { "false" }.to_string(),
        opt(&t.assignee),
        t.created_at.clone(),
        t.updated_at.clone(),
        t.completed_at.clone().unwrap_or_default(),
        g(&subtasks),
        opt(&t.notes),
        g(changed),
        g(&remaining),
        list(&t.files),
        list(&t.commits),
        list(&t.prs),
        opt(&t.external_ref),
        opt(&t.key),
        opt(&t.parent_ref),
        t.due_date.clone().unwrap_or_default(),
        list(&criteria),
    ];
    // Appended columns, same order as `export_csv_header`: sprint, then custom fields.
    if extras.sprint {
        let name = t.sprint.clone().flatten();
        row.push(opt(&name));
    }
    for name in &extras.field_names {
        row.push(field_cell(t.fields.as_ref().and_then(|f| f.get(name))));
    }
    row
}

/// CSV header row text.
pub fn export_csv_header(extras: &ExportCsvExtras) -> String {
    let mut cols: Vec<String> = EXPORT_CSV_COLUMNS.iter().map(|c| c.to_string()).collect();
    if extras.sprint {
        cols.push("sprint".into());
    }
    cols.extend(extras.field_names.iter().map(|n| format!("field:{n}")));
    stringify_csv(&[cols], CsvDelimiter::Comma)
}

// ---------------------------------------------------------------------------
// STAND-IN (metrics service, AWM-736): `taskCompletions` of `services/metrics.ts` is not ported (metrics.rs is
// empty). This is its task-track part only (no subtasks, no actors): the latest transition to `done` of each task
// that is `done` now, from the replay of its task-level status activity. Replace it by the real function.
// ---------------------------------------------------------------------------

const STATUSES: [&str; 5] = ["todo", "in_progress", "in_review", "done", "blocked"];

fn status_of(v: Option<&Value>) -> Option<&'static str> {
    let s = v?.as_str()?;
    STATUSES.iter().copied().find(|x| *x == s)
}

/// `at` of the completion of every task of `done_ids` (all `done` now) that the activity proves; legacy rows without
/// activity are absent and the caller falls back to `created_at`. `rows` must be ordered by `(created_at, rowid)`.
fn task_completions(rows: &[repo::ReplayRow], done_ids: &[String]) -> HashMap<String, String> {
    struct Track {
        status: &'static str,
        closed: bool,
        done_at: Option<String>,
    }
    let at = |created: &str| {
        chrono::DateTime::parse_from_rfc3339(created)
            .map(|d| iso(d.with_timezone(&chrono::Utc)))
            .unwrap_or_else(|_| created.to_string())
    };
    let mut tracks: HashMap<String, Track> = HashMap::new();
    for (ty, task_id, payload, created) in rows {
        let p: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
        match ty.as_str() {
            "task.created" => {
                if tracks.contains_key(task_id) {
                    continue;
                }
                let status = status_of(p.get("status")).unwrap_or("todo");
                tracks.insert(
                    task_id.clone(),
                    Track {
                        status,
                        closed: false,
                        done_at: (status == "done").then(|| at(created)),
                    },
                );
            }
            "task.status_changed" | "task.claimed" | "task.released" => {
                let to = match ty.as_str() {
                    "task.claimed" => Some("in_progress"),
                    "task.released" => status_of(p.get("statusTo")),
                    _ => status_of(p.get("to")),
                };
                let Some(to) = to else { continue };
                let tr = tracks.entry(task_id.clone()).or_insert_with(|| Track {
                    status: status_of(p.get("from")).unwrap_or("todo"),
                    closed: false,
                    done_at: None,
                });
                if tr.closed || to == tr.status {
                    continue;
                }
                tr.status = to;
                if to == "done" {
                    tr.done_at = Some(at(created));
                }
            }
            "task.deleted" => {
                // A deleted track never completes (`task.restored` is not part of the rows the export reads).
                let tr = tracks.entry(task_id.clone()).or_insert_with(|| Track {
                    status: status_of(p.get("from")).unwrap_or("todo"),
                    closed: false,
                    done_at: None,
                });
                tr.closed = true;
                tr.done_at = None;
            }
            _ => {}
        }
    }
    let mut out = HashMap::new();
    for id in done_ids {
        // The task is `done` now: an open track is healed to `done`; a closed (deleted) one stays out.
        if let Some(tr) = tracks.get(id)
            && !tr.closed
            && let Some(done_at) = &tr.done_at
        {
            out.insert(id.clone(), done_at.clone());
        }
    }
    out
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct ExportProjectRef {
    pub id: String,
    pub name: String,
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExportRefs {
    pub project: ExportProjectRef,
    /// Ids (refs) of the tasks in scope, in export order.
    pub ids: Vec<String>,
    pub tasks: i64,
    pub subtasks: i64,
}

/// A custom field definition as the export needs it: the raw option colours are written back as stored.
struct FieldDefs {
    rows: Vec<awm_db::rows::CustomFieldsRow>,
    /// `(field type, FieldDef)` per row, None for a row whose type is unknown.
    defs: Vec<Option<(FieldType, FieldDef)>>,
}

fn load_defs(rows: Vec<awm_db::rows::CustomFieldsRow>) -> FieldDefs {
    let defs = rows
        .iter()
        .map(|r| {
            let t: FieldType = serde_json::from_value(Value::String(r.r#type.clone())).ok()?;
            let options = options_of(&r.options)
                .into_iter()
                .map(|(id, name, color)| FieldOption {
                    id,
                    name,
                    color: serde_json::from_value(Value::String(color))
                        .unwrap_or_else(|_| serde_json::from_value(json!("gray")).expect("gray")),
                })
                .collect();
            Some((
                t,
                FieldDef {
                    field_type: t,
                    options,
                    name: Some(r.name.clone()),
                },
            ))
        })
        .collect();
    FieldDefs { rows, defs }
}

/// `(id, name, color)` of the options stored as JSON text.
fn options_of(raw: &str) -> Vec<(String, String, String)> {
    let get = |o: &Value, k: &str| o.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    serde_json::from_str::<Vec<Value>>(raw)
        .unwrap_or_default()
        .iter()
        .map(|o| (get(o, "id"), get(o, "name"), get(o, "color")))
        .collect()
}

fn json_list(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn json_value(raw: &Option<String>) -> Option<Value> {
    raw.as_deref()
        .and_then(|r| serde_json::from_str::<Value>(r).ok())
        .filter(|v| !v.is_null())
}

fn field_value_json(v: &FieldValue) -> Value {
    match v {
        FieldValue::Text(s) => Value::String(s.clone()),
        FieldValue::Number(n) => {
            serde_json::Number::from_f64(*n).map_or(Value::Null, Value::Number)
        }
        FieldValue::Boolean(b) => Value::Bool(*b),
        FieldValue::List(l) => strings(l),
    }
}

/// Which text pieces the stream yields next.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Start,
    Body,
    Done,
}

/// The export as text pieces (JSON: envelope head with counts, `tasks` array last, 2-space indent; CSV: header + one
/// row per task). Build it with [`ProjectExportService::chunks`] so the caller can fail with 404 before streaming.
pub struct ExportStream {
    svc: ProjectExportService,
    project_id: String,
    format: ExportTaskFormat,
    opts: ProjectExportOptions,
    refs: ExportRefs,
    now_ms: i64,
    in_scope: HashSet<String>,
    defs: FieldDefs,
    sprint_rows: Vec<awm_db::rows::SprintsRow>,
    sprint_names: Option<HashMap<String, String>>,
    extras: ExportCsvExtras,
    phase: Phase,
    cursor: Option<(i64, String)>,
    queue: VecDeque<ExportedTask>,
    exhausted: bool,
    first: bool,
}

impl ExportStream {
    /// The next piece of text, `None` at the end. Reads one page of tasks at a time (keyset on `(position, id)`;
    /// not a snapshot across pages).
    pub async fn next_chunk(&mut self) -> Result<Option<String>, AwmError> {
        let json = self.format == ExportTaskFormat::Json;
        match self.phase {
            Phase::Start => {
                self.phase = Phase::Body;
                if json {
                    let head = self.head().await?;
                    let text = to_pretty(&head);
                    // Drop the closing `\n}` and open the `tasks` array.
                    let open = text.strip_suffix("\n}").unwrap_or(&text);
                    return Ok(Some(format!("{open},\n  \"tasks\": [")));
                }
                Ok(Some(export_csv_header(&self.extras)))
            }
            Phase::Body => {
                if self.queue.is_empty() && !self.exhausted {
                    self.read_page().await?;
                }
                let Some(t) = self.queue.pop_front() else {
                    self.phase = Phase::Done;
                    return Ok(
                        json.then(|| if self.first { "]\n}\n" } else { "\n  ]\n}\n" }.to_string())
                    );
                };
                if !json {
                    let row = export_csv_row(&t, &self.extras);
                    return Ok(Some(stringify_csv(&[row], CsvDelimiter::Comma)));
                }
                let mut body = String::from("    ");
                write_json(&t.to_json(), 4, &mut body);
                let lead = if self.first { "\n" } else { ",\n" };
                self.first = false;
                Ok(Some(format!("{lead}{body}")))
            }
            Phase::Done => Ok(None),
        }
    }

    /// Everything that is left, joined.
    pub async fn collect(mut self) -> Result<String, AwmError> {
        let mut out = String::new();
        while let Some(c) = self.next_chunk().await? {
            out.push_str(&c);
        }
        Ok(out)
    }

    /// Envelope without `tasks` (key order fixed).
    async fn head(&self) -> Result<Value, AwmError> {
        let mut conn = self.svc.ctx.db.pool().acquire().await?;
        let pid = self.project_id.as_str();
        let named = |rows: Vec<(String, String)>| {
            Value::Array(
                rows.into_iter()
                    .map(|(name, color)| json!({"name": name, "color": color}))
                    .collect(),
            )
        };
        let labels = named(repo::project_labels(&mut conn, pid).await?);
        let milestones: Vec<Value> = repo::project_milestones(&mut conn, pid)
            .await?
            .into_iter()
            .map(|(name, description, due_date, app_type)| {
                let mut m = Map::new();
                m.insert("name".into(), json!(name));
                m.insert("description".into(), s_or_null(&description));
                m.insert("dueDate".into(), s_or_null(&due_date));
                // `appType` only when set, so exports of projects without app types stay as before.
                if let Some(a) = app_type.filter(|a| !a.is_empty()) {
                    m.insert("appType".into(), json!(a));
                }
                Value::Object(m)
            })
            .collect();
        let app_types = repo::project_app_types(&mut conn, pid).await?;
        let relations: Vec<Value> = repo::project_relations(&mut conn, pid)
            .await?
            .into_iter()
            .filter(|(a, b, _)| self.in_scope.contains(a) && self.in_scope.contains(b))
            .map(|(from, to, kind)| json!({"from": from, "to": to, "kind": kind}))
            .collect();
        let mut h = Map::new();
        h.insert("format".into(), json!(EXPORT_FORMAT));
        h.insert("version".into(), json!(EXPORT_VERSION));
        let exported_at = chrono::DateTime::from_timestamp_millis(self.now_ms)
            .map(iso)
            .unwrap_or_default();
        h.insert("exportedAt".into(), json!(exported_at));
        h.insert(
            "generator".into(),
            json!({"name": "awm", "version": self.svc.generator_version, "protocolVersion": AWM_PROTOCOL_VERSION}),
        );
        let p = &self.refs.project;
        h.insert(
            "project".into(),
            json!({"id": p.id, "name": p.name, "key": s_or_null(&p.key)}),
        );
        h.insert("scope".into(), json!(self.opts.scope_name()));
        h.insert("includeArchived".into(), json!(self.opts.include_archived));
        h.insert(
            "counts".into(),
            json!({"tasks": self.refs.tasks, "subtasks": self.refs.subtasks}),
        );
        h.insert("labels".into(), labels);
        h.insert("milestones".into(), Value::Array(milestones));
        h.insert("relations".into(), Value::Array(relations));
        // New top-level keys are appended here, right before `tasks`; omitted when empty (old exports stay identical).
        if !self.defs.rows.is_empty() {
            let fields = self.defs.rows.iter().map(|f| {
                let options = options_of(&f.options)
                    .into_iter()
                    .map(|(_, name, color)| json!({"name": name, "color": color}))
                    .collect::<Vec<_>>();
                json!({
                    "name": f.name,
                    "type": f.r#type,
                    "options": options,
                    "required": f.required,
                    "onCard": f.on_card,
                    "inList": f.in_list,
                    "filterable": f.filterable,
                    "archived": f.archived_at.is_some(),
                })
            });
            h.insert("customFields".into(), Value::Array(fields.collect()));
        }
        if !self.sprint_rows.is_empty() {
            let sprints = self.sprint_rows.iter().map(|x| {
                json!({
                    "name": x.name,
                    "goal": s_or_null(&x.goal),
                    "startDate": x.start_date,
                    "endDate": x.end_date,
                    "state": x.state,
                })
            });
            h.insert("sprints".into(), Value::Array(sprints.collect()));
        }
        if !app_types.is_empty() {
            h.insert("appTypes".into(), named(app_types));
        }
        Ok(Value::Object(h))
    }

    /// Reads one keyset page `(position, id) > cursor` and builds its export tasks with per-page batch maps.
    async fn read_page(&mut self) -> Result<(), AwmError> {
        let mut conn = self.svc.ctx.db.pool().acquire().await?;
        let c = &mut *conn;
        let cursor = self.cursor.as_ref().map(|(p, id)| (*p, id.as_str()));
        let rows = repo::task_page(
            c,
            &self.project_id,
            self.opts.repo_scope(),
            self.opts.include_archived,
            cursor,
            EXPORT_PAGE_SIZE as i64,
        )
        .await?;
        if rows.len() < EXPORT_PAGE_SIZE {
            self.exhausted = true;
        }
        let Some(last) = rows.last() else {
            return Ok(());
        };
        self.cursor = Some((last.position, last.id.clone()));
        let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();

        let mut label_map: HashMap<String, Vec<String>> = HashMap::new();
        for (task_id, name) in repo::labels_of(c, &ids).await? {
            label_map.entry(task_id).or_default().push(name);
        }
        let mut dep_map: HashMap<String, Vec<String>> = HashMap::new();
        for (task_id, dep) in repo::dependencies_of(c, &ids).await? {
            if self.in_scope.contains(&dep) {
                dep_map.entry(task_id).or_default().push(dep);
            }
        }
        let mut sub_map: HashMap<String, Vec<SourceSubtask>> = HashMap::new();
        let mut sub_index: HashMap<String, usize> = HashMap::new();
        for s in repo::subtasks_of(c, &ids).await? {
            let list = sub_map.entry(s.task_id.clone()).or_default();
            sub_index.insert(s.id.clone(), list.len());
            list.push(SourceSubtask {
                title: s.title,
                status: s.status,
                estimate: json_value(&s.estimate),
                model: s.model,
                notes: s.notes,
                files: json_list(&s.files),
                commits: json_list(&s.commits),
            });
        }
        let mut comment_map: HashMap<String, Vec<SourceComment>> = HashMap::new();
        for (task_id, body, agent, user, created_at) in repo::comments_of(c, &ids).await? {
            comment_map.entry(task_id).or_default().push(SourceComment {
                body,
                author: agent.or(user),
                created_at,
            });
        }
        let mut criteria_map: HashMap<String, Vec<(String, bool)>> = HashMap::new();
        for (task_id, text, done) in repo::criteria_of(c, &ids).await? {
            criteria_map.entry(task_id).or_default().push((text, done));
        }
        let mut entry_map: HashMap<String, Vec<SourceNoteEntry>> = HashMap::new();
        for (task_id, subtask_id, body, agent, user, created_at) in
            repo::note_entries_of(c, &ids).await?
        {
            let subtask_index = match subtask_id {
                Some(sid) => match sub_index.get(&sid) {
                    Some(i) => Some(*i),
                    None => continue, // subtask in the trash
                },
                None => None,
            };
            entry_map.entry(task_id).or_default().push(SourceNoteEntry {
                body,
                author: agent.or(user),
                created_at,
                subtask_index,
            });
        }
        let mut doc_map: HashMap<String, Vec<(String, String)>> = HashMap::new();
        if self.opts.documents {
            for (task_id, name, content) in repo::documents_of(c, &ids).await? {
                doc_map.entry(task_id).or_default().push((name, content));
            }
        }

        // Custom field values of the page (archived fields' too), by task then field id; only with fields.
        let mut value_map: HashMap<String, HashMap<String, FieldValue>> = HashMap::new();
        if !self.defs.rows.is_empty() {
            let types: HashMap<&str, FieldType> = self
                .defs
                .rows
                .iter()
                .zip(&self.defs.defs)
                .filter_map(|(r, d)| Some((r.id.as_str(), d.as_ref()?.0)))
                .collect();
            for (task_id, field_id, value_text, value_num, value_json) in
                repo::field_values_of(c, &ids).await?
            {
                let Some(t) = types.get(field_id.as_str()) else {
                    continue;
                };
                let cols = ValueCols {
                    value_text,
                    value_num,
                    value_json,
                };
                if let Some(v) = decode_field_value(*t, &cols) {
                    value_map.entry(task_id).or_default().insert(field_id, v);
                }
            }
        }

        // completedAt: the latest transition to done of tasks that are done now (the metrics completion rule);
        // legacy rows without activity fall back to createdAt like the changelog.
        let done_ids: Vec<String> = rows
            .iter()
            .filter(|r| r.status == "done")
            .map(|r| r.id.clone())
            .collect();
        let completions = if done_ids.is_empty() {
            HashMap::new()
        } else {
            task_completions(&repo::replay_activity_of(c, &done_ids).await?, &done_ids)
        };
        drop(conn);

        for r in rows {
            let parent_ref = r.parent_id.filter(|p| self.in_scope.contains(p));
            let completed_at = (r.status == "done").then(|| {
                completions
                    .get(&r.id)
                    .cloned()
                    .unwrap_or_else(|| r.created_at.clone())
            });
            let fields =
                (!self.defs.rows.is_empty()).then(|| self.named_values(value_map.get(&r.id)));
            let sprint = self.sprint_names.as_ref().map(|names| {
                r.sprint_id
                    .as_ref()
                    .and_then(|s| names.get(s))
                    .filter(|n| !n.is_empty())
                    .cloned()
            });
            let src = ExportTaskSource {
                labels: label_map.remove(&r.id).unwrap_or_default(),
                blocked_by: dep_map.remove(&r.id).unwrap_or_default(),
                note_entries: entry_map.remove(&r.id).unwrap_or_default(),
                comments: comment_map.remove(&r.id).unwrap_or_default(),
                subtasks: sub_map.remove(&r.id).unwrap_or_default(),
                criteria: criteria_map.remove(&r.id).unwrap_or_default(),
                documents: self
                    .opts
                    .documents
                    .then(|| doc_map.remove(&r.id).unwrap_or_default()),
                id: r.id,
                key: r.key,
                parent_ref,
                due_date: r.due_date,
                title: r.title,
                description: r.description,
                status: r.status,
                priority: r.priority,
                estimate: json_value(&r.estimate),
                archived_at: r.archived_at,
                milestone: r.milestone,
                position: r.position,
                created_at: r.created_at,
                updated_at: r.updated_at,
                completed_at,
                assignee: r.assignee,
                notes: r.notes,
                summary: r.summary,
                files: json_list(&r.files),
                commits: json_list(&r.commits),
                prs: json_list(&r.prs),
                external_ref: r.external_ref,
                fields,
                sprint,
                app_type: r.app_type,
            };
            self.queue.push_back(build_export_task(src));
        }
        Ok(())
    }

    /// `namedFieldValues`: the task's values by field name, in definition order, empty values left out.
    fn named_values(&self, values: Option<&HashMap<String, FieldValue>>) -> Map<String, Value> {
        let mut out = Map::new();
        let Some(values) = values else { return out };
        for (row, def) in self.defs.rows.iter().zip(&self.defs.defs) {
            let Some((_, def)) = def else { continue };
            let Some(v) = format_field_value(def, values.get(&row.id)) else {
                continue;
            };
            if matches!(&v, FieldValue::List(l) if l.is_empty()) {
                continue;
            }
            out.insert(row.name.clone(), field_value_json(&v));
        }
        out
    }
}

/// Read-only full task export.
#[derive(Clone)]
pub struct ProjectExportService {
    ctx: ServiceContext,
    projects: std::sync::Arc<ProjectsService>,
    /// `generator.version` of the envelope: the server version.
    pub generator_version: String,
}

impl Service for ProjectExportService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            projects: svc.get::<ProjectsService>(),
            generator_version: SERVER_VERSION.to_string(),
        }
    }
}

impl ProjectExportService {
    /// The refs in scope (one query) and the counts; NotFound for an unknown project (before any streaming).
    pub async fn refs(
        &self,
        project_id: &str,
        opts: &ProjectExportOptions,
    ) -> Result<ExportRefs, AwmError> {
        let project = self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let ids = repo::scope_ids(
            &mut conn,
            project_id,
            opts.repo_scope(),
            opts.include_archived,
        )
        .await?;
        let subtasks = repo::subtask_count(
            &mut conn,
            project_id,
            opts.repo_scope(),
            opts.include_archived,
        )
        .await?;
        Ok(ExportRefs {
            project: ExportProjectRef {
                id: project.id,
                name: project.name,
                key: project.key,
            },
            tasks: ids.len() as i64,
            ids,
            subtasks,
        })
    }

    /// The export as text pieces. Pass the [`refs`](Self::refs) result (or None to resolve it here) so the caller can
    /// fail with 404 before streaming. `now_ms` is `exportedAt` (default: now).
    pub async fn chunks(
        &self,
        project_id: &str,
        format: ExportTaskFormat,
        opts: &ProjectExportOptions,
        resolved: Option<ExportRefs>,
        now_ms: Option<i64>,
    ) -> Result<ExportStream, AwmError> {
        let refs = match resolved {
            Some(r) => r,
            None => self.refs(project_id, opts).await?,
        };
        let mut conn = self.ctx.db.pool().acquire().await?;
        let defs = load_defs(repo::field_defs(&mut conn, project_id).await?);
        let sprint_rows = repo::sprints(&mut conn, project_id).await?;
        drop(conn);
        let sprint_names = (!sprint_rows.is_empty()).then(|| {
            sprint_rows
                .iter()
                .map(|s| (s.id.clone(), s.name.clone()))
                .collect()
        });
        let extras = ExportCsvExtras {
            sprint: sprint_names.is_some(),
            field_names: defs.rows.iter().map(|f| f.name.clone()).collect(),
        };
        Ok(ExportStream {
            svc: self.clone(),
            project_id: project_id.to_string(),
            format,
            opts: opts.clone(),
            in_scope: refs.ids.iter().cloned().collect(),
            refs,
            now_ms: now_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
            defs,
            sprint_rows,
            sprint_names,
            extras,
            phase: Phase::Start,
            cursor: None,
            queue: VecDeque::new(),
            exhausted: false,
            first: true,
        })
    }

    /// Whole export as one string (CLI, tests).
    pub async fn render(
        &self,
        project_id: &str,
        format: ExportTaskFormat,
        opts: &ProjectExportOptions,
        now_ms: Option<i64>,
    ) -> Result<String, AwmError> {
        self.chunks(project_id, format, opts, None, now_ms)
            .await?
            .collect()
            .await
    }
}

#[cfg(test)]
mod tests;
