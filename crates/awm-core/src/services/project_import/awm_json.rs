//! AWM JSON import parser (`services/project-import/awm-json.ts`): reads an `awm-export` envelope
//! (`GET /api/projects/:id/export/tasks`) into an [`ImportDraft`]. Forward compatible: unknown keys are ignored and
//! reported once; a higher `version` is refused.
//!
//! The zod schemas of Node (`ExportEnvelopeSchema`, `ExportTaskSchema`, all `.loose()`) are checked by hand on the
//! parsed [`Value`] in schema key order, so the first issue is the one zod reports first. The message texts follow
//! zod 4 (`Invalid input: expected string, received number`); exotic ones (unions) are approximated.

use super::draft::{
    DraftComment, DraftCriterion, DraftDocument, DraftFieldDef, DraftLabel, DraftLinks,
    DraftMilestone, DraftNoteEntry, DraftOption, DraftOriginal, DraftRelation, DraftSprint,
    DraftSummary, DraftTask, ImportDraft, RelationKind, draft_subtask, draft_task, empty_draft,
    fail, ignore_field, warn,
};
use super::plan::{Wire, parse_enum};
use crate::errors::AwmError;
use awm_shared::check::parse_checked;
use awm_shared::errors::PathSeg;
use awm_shared::issues::ValidationError;
use awm_shared::model_a::{
    ESTIMATE_MAX_MINUTES, ESTIMATE_SIZES, Estimate, FIELD_TYPES, LABEL_COLORS, LabelColor,
    PRIORITIES, Priority, STATUSES, SUBTASK_MODELS, SUBTASK_STATUSES, Status, SubtaskModel,
    SubtaskStatus, validate_due_date,
};
use awm_shared::model_b::validate_handoff_lists;
use awm_shared::model_d::{EXPORT_FORMAT, EXPORT_VERSION, ImportOptions};
use serde_json::{Map, Value};

const ENVELOPE_KEYS: &[&str] = &[
    "format",
    "version",
    "exportedAt",
    "generator",
    "project",
    "scope",
    "includeArchived",
    "counts",
    "labels",
    "milestones",
    "appTypes",
    "relations",
    "customFields",
    "sprints",
    "tasks",
];
const TASK_KEYS: &[&str] = &[
    "ref",
    "key",
    "title",
    "description",
    "status",
    "priority",
    "estimate",
    "archived",
    "labels",
    "milestone",
    "blockedBy",
    "parentRef",
    "dueDate",
    "position",
    "createdAt",
    "updatedAt",
    "completedAt",
    "assignee",
    "notes",
    "noteEntries",
    "comments",
    "summary",
    "links",
    "externalRef",
    "subtasks",
    "fields",
    "sprint",
    "appType",
    "criteria",
    "documents",
];
const SUBTASK_KEYS: &[&str] = &[
    "title", "status", "estimate", "model", "notes", "files", "commits",
];

// ---------------------------------------------------------------------------
// A tiny zod: every check returns the first issue as `path: message`
// ---------------------------------------------------------------------------

type R<T> = Result<T, String>;

fn got(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn issue(path: &[String], msg: impl AsRef<str>) -> String {
    if path.is_empty() {
        msg.as_ref().to_string()
    } else {
        format!("{}: {}", path.join("."), msg.as_ref())
    }
}

/// The first issue of a nested check, its own path under `path`.
fn nested_issue(path: &[String], e: &ValidationError) -> String {
    let mut p = path.to_vec();
    for s in e.issues.iter().take(1).flat_map(|i| &i.path) {
        p.push(match s {
            PathSeg::Key(k) => k.clone(),
            PathSeg::Index(n) => n.to_string(),
        });
    }
    issue(&p, e.to_string())
}

fn wrong(path: &[String], expected: &str, v: Option<&Value>) -> String {
    issue(
        path,
        format!("Invalid input: expected {expected}, received {}", got(v)),
    )
}

fn at(path: &[String], key: impl Into<String>) -> Vec<String> {
    let mut p = path.to_vec();
    p.push(key.into());
    p
}

/// `z.string()` (+ `.nullable()` / `.optional()`): `None` = absent or null.
fn string(v: Option<&Value>, path: &[String], optional: bool, nullable: bool) -> R<Option<String>> {
    match v {
        Some(Value::String(s)) => Ok(Some(s.clone())),
        None if optional => Ok(None),
        Some(Value::Null) if nullable => Ok(None),
        other => Err(wrong(path, "string", other)),
    }
}

fn boolean(v: Option<&Value>, path: &[String]) -> R<Option<bool>> {
    match v {
        Some(Value::Bool(b)) => Ok(Some(*b)),
        None => Ok(None),
        other => Err(wrong(path, "boolean", other)),
    }
}

fn as_object<'a>(v: Option<&'a Value>, path: &[String]) -> R<&'a Map<String, Value>> {
    match v {
        Some(Value::Object(m)) => Ok(m),
        other => Err(wrong(path, "object", other)),
    }
}

/// `z.array(item).optional()`: calls `f` per element with its path.
fn array<'a, T>(
    v: Option<&'a Value>,
    path: &[String],
    mut f: impl FnMut(&'a Value, &[String]) -> R<T>,
) -> R<Option<Vec<T>>> {
    match v {
        None => Ok(None),
        Some(Value::Array(a)) => a
            .iter()
            .enumerate()
            .map(|(i, e)| f(e, &at(path, i.to_string())))
            .collect::<R<Vec<_>>>()
            .map(Some),
        other => Err(wrong(path, "array", other)),
    }
}

fn strings(v: Option<&Value>, path: &[String]) -> R<Option<Vec<String>>> {
    array(v, path, |e, p| {
        string(Some(e), p, false, false).map(Option::unwrap_or_default)
    })
}

/// A `z.enum([...])` value; `nullable` accepts null as `None`.
fn enum_of<T: Wire>(
    v: Option<&Value>,
    path: &[String],
    options: &[&str],
    optional: bool,
    nullable: bool,
) -> R<Option<T>> {
    match v {
        None if optional => Ok(None),
        Some(Value::Null) if nullable => Ok(None),
        Some(Value::String(s)) => parse_enum(s).map(Some).ok_or_else(|| {
            let list: Vec<String> = options.iter().map(|o| format!("\"{o}\"")).collect();
            issue(
                path,
                format!("Invalid option: expected one of {}", list.join("|")),
            )
        }),
        other => Err(wrong(path, "string", other)),
    }
}

/// `z.union([EstimateSize, z.number().int().min(1).max(ESTIMATE_MAX_MINUTES)])`, nullable + optional.
fn estimate(v: Option<&Value>, path: &[String]) -> R<Option<Estimate>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if ESTIMATE_SIZES.contains(&s.as_str()) => {
            Ok(parse_enum::<awm_shared::model_a::EstimateSize>(s).map(Estimate::Size))
        }
        Some(Value::Number(n)) => match n.as_i64() {
            Some(m) if (1..=ESTIMATE_MAX_MINUTES).contains(&m) => Ok(Some(Estimate::Minutes(m))),
            _ => Err(issue(path, "Invalid input")),
        },
        Some(_) => Err(issue(path, "Invalid input")),
    }
}

fn int_min(v: Option<&Value>, path: &[String], min: i64) -> R<Option<i64>> {
    match v {
        None => Ok(None),
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) if i >= min => Ok(Some(i)),
            Some(_) => Err(issue(
                path,
                format!("Too small: expected number to be >={min}"),
            )),
            None => Err(issue(path, "Invalid input: expected int, received number")),
        },
        other => Err(wrong(path, "number", other)),
    }
}

fn unknown_keys(m: &Map<String, Value>, known: &[&str]) -> Vec<String> {
    m.keys()
        .filter(|k| !known.contains(&k.as_str()))
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// The schemas
// ---------------------------------------------------------------------------

struct Sub {
    title: String,
    status: Option<SubtaskStatus>,
    estimate: Option<Estimate>,
    model: Option<SubtaskModel>,
    notes: Option<String>,
    files: Vec<String>,
    commits: Vec<String>,
}

struct Task {
    r#ref: String,
    title: String,
    description: Option<String>,
    status: Status,
    priority: Option<Priority>,
    estimate: Option<Estimate>,
    archived: bool,
    labels: Vec<String>,
    milestone: Option<String>,
    blocked_by: Vec<String>,
    parent_ref: Option<String>,
    due_date: Option<String>,
    created_at: Option<String>,
    completed_at: Option<String>,
    assignee: Option<String>,
    notes: Option<String>,
    note_entries: Vec<DraftNoteEntry>,
    comments: Vec<DraftComment>,
    summary: Option<DraftSummary>,
    links: DraftLinks,
    external_ref: Option<String>,
    subtasks: Vec<Sub>,
    fields: Map<String, Value>,
    sprint: Option<String>,
    app_type: Option<String>,
    criteria: Vec<DraftCriterion>,
    documents: Vec<DraftDocument>,
    /// Keys of the task object and of its subtasks that the schema does not know.
    unknown: Vec<String>,
    unknown_sub: Vec<String>,
}

fn validate_task(item: &Value) -> R<Task> {
    let none: Vec<String> = Vec::new();
    let m = as_object(Some(item), &none)?;
    let p = |k: &str| at(&none, k);
    let r#ref = match string(m.get("ref"), &p("ref"), false, false)? {
        Some(s) if s.is_empty() => {
            return Err(issue(
                &p("ref"),
                "Too small: expected string to have >=1 characters",
            ));
        }
        Some(s) => s,
        None => String::new(),
    };
    string(m.get("key"), &p("key"), true, true)?;
    let title = string(m.get("title"), &p("title"), false, false)?.unwrap_or_default();
    let description = string(m.get("description"), &p("description"), true, true)?;
    let status: Status =
        enum_of(m.get("status"), &p("status"), STATUSES, false, false)?.unwrap_or(Status::Todo);
    let priority = enum_of(m.get("priority"), &p("priority"), PRIORITIES, true, false)?;
    let est = estimate(m.get("estimate"), &p("estimate"))?;
    let archived = boolean(m.get("archived"), &p("archived"))?.unwrap_or(false);
    let labels = strings(m.get("labels"), &p("labels"))?.unwrap_or_default();
    let milestone = string(m.get("milestone"), &p("milestone"), true, true)?;
    let blocked_by = strings(m.get("blockedBy"), &p("blockedBy"))?.unwrap_or_default();
    let parent_ref = string(m.get("parentRef"), &p("parentRef"), true, true)?;
    let due_date = string(m.get("dueDate"), &p("dueDate"), true, true)?;
    if let Some(v) = m.get("position")
        && !v.is_number()
    {
        return Err(wrong(&p("position"), "number", Some(v)));
    }
    let created_at = string(m.get("createdAt"), &p("createdAt"), true, false)?;
    string(m.get("updatedAt"), &p("updatedAt"), true, false)?;
    let completed_at = string(m.get("completedAt"), &p("completedAt"), true, true)?;
    let assignee = string(m.get("assignee"), &p("assignee"), true, true)?;
    let notes = string(m.get("notes"), &p("notes"), true, true)?;
    let note_entries = array(m.get("noteEntries"), &p("noteEntries"), |e, ep| {
        let o = as_object(Some(e), ep)?;
        let body = string(o.get("body"), &at(ep, "body"), false, false)?.unwrap_or_default();
        let author = string(o.get("author"), &at(ep, "author"), true, true)?;
        string(o.get("createdAt"), &at(ep, "createdAt"), true, false)?;
        let idx = int_min(o.get("subtaskIndex"), &at(ep, "subtaskIndex"), 0)?;
        Ok(DraftNoteEntry {
            body,
            author,
            subtask_index: idx.map(|i| i as usize),
        })
    })?
    .unwrap_or_default();
    let comments = array(m.get("comments"), &p("comments"), |e, cp| {
        let o = as_object(Some(e), cp)?;
        let body = string(o.get("body"), &at(cp, "body"), false, false)?.unwrap_or_default();
        let author = string(o.get("author"), &at(cp, "author"), false, true)?;
        let created = string(o.get("createdAt"), &at(cp, "createdAt"), false, false)?;
        Ok(DraftComment {
            body,
            author,
            created_at: created,
        })
    })?
    .unwrap_or_default();
    let summary = match m.get("summary") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let sp = p("summary");
            let o = as_object(Some(v), &sp)?;
            Some(DraftSummary {
                changed: string(o.get("changed"), &at(&sp, "changed"), false, false)?
                    .unwrap_or_default(),
                remaining: string(o.get("remaining"), &at(&sp, "remaining"), false, false)?
                    .unwrap_or_default(),
                lists: parse_checked(v.clone(), validate_handoff_lists)
                    .map_err(|e| nested_issue(&sp, &e))?,
            })
        }
    };
    let links = match m.get("links") {
        None => DraftLinks::default(),
        Some(v) => {
            let lp = p("links");
            let o = as_object(Some(v), &lp)?;
            DraftLinks {
                files: strings(o.get("files"), &at(&lp, "files"))?.unwrap_or_default(),
                commits: strings(o.get("commits"), &at(&lp, "commits"))?.unwrap_or_default(),
                prs: strings(o.get("prs"), &at(&lp, "prs"))?.unwrap_or_default(),
            }
        }
    };
    let external_ref = string(m.get("externalRef"), &p("externalRef"), true, true)?;
    let mut unknown_sub: Vec<String> = Vec::new();
    let subtasks = array(m.get("subtasks"), &p("subtasks"), |e, sp| {
        let o = as_object(Some(e), sp)?;
        let title = string(o.get("title"), &at(sp, "title"), false, false)?.unwrap_or_default();
        let status = enum_of(
            o.get("status"),
            &at(sp, "status"),
            SUBTASK_STATUSES,
            true,
            false,
        )?;
        let estimate = estimate(o.get("estimate"), &at(sp, "estimate"))?;
        let model = enum_of(o.get("model"), &at(sp, "model"), SUBTASK_MODELS, true, true)?;
        let notes = string(o.get("notes"), &at(sp, "notes"), true, true)?;
        let files = strings(o.get("files"), &at(sp, "files"))?.unwrap_or_default();
        let commits = strings(o.get("commits"), &at(sp, "commits"))?.unwrap_or_default();
        for k in unknown_keys(o, SUBTASK_KEYS) {
            if !unknown_sub.contains(&k) {
                unknown_sub.push(k);
            }
        }
        Ok(Sub {
            title,
            status,
            estimate,
            model,
            notes,
            files,
            commits,
        })
    })?
    .unwrap_or_default();
    let fields = match m.get("fields") {
        None => Map::new(),
        Some(v) => as_object(Some(v), &p("fields"))?.clone(),
    };
    let sprint = string(m.get("sprint"), &p("sprint"), true, true)?;
    let app_type = string(m.get("appType"), &p("appType"), true, true)?;
    let criteria = array(m.get("criteria"), &p("criteria"), |e, cp| {
        let o = as_object(Some(e), cp)?;
        let text = string(o.get("text"), &at(cp, "text"), false, false)?.unwrap_or_default();
        let done = boolean(o.get("done"), &at(cp, "done"))?.unwrap_or(false);
        Ok(DraftCriterion { text, done })
    })?
    .unwrap_or_default();
    let documents = array(m.get("documents"), &p("documents"), |e, dp| {
        let o = as_object(Some(e), dp)?;
        let name = string(o.get("name"), &at(dp, "name"), false, false)?.unwrap_or_default();
        let content =
            string(o.get("content"), &at(dp, "content"), false, false)?.unwrap_or_default();
        Ok(DraftDocument { name, content })
    })?
    .unwrap_or_default();
    Ok(Task {
        r#ref,
        title,
        description,
        status,
        priority,
        estimate: est,
        archived,
        labels,
        milestone,
        blocked_by,
        parent_ref,
        due_date,
        created_at,
        completed_at,
        assignee,
        notes,
        note_entries,
        comments,
        summary,
        links,
        external_ref,
        subtasks,
        fields,
        sprint,
        app_type,
        criteria,
        documents,
        unknown: unknown_keys(m, TASK_KEYS),
        unknown_sub,
    })
}

/// The envelope without its tasks (`ExportEnvelopeSchema.safeParse({...raw, tasks: []})`), checked in key order.
struct Head {
    labels: Vec<(String, Option<String>)>,
    milestones: Vec<DraftMilestone>,
    app_types: Vec<(String, Option<String>)>,
    relations: Vec<(String, String, String)>,
    custom_fields: Vec<CustomField>,
    sprints: Vec<DraftSprint>,
}

struct CustomField {
    name: String,
    r#type: String,
    options: Vec<(String, Option<String>)>,
    flags: [Option<bool>; 4],
    archived: Option<bool>,
}

type Named = Vec<(String, Option<String>)>;

fn named(v: Option<&Value>, path: &[String]) -> R<Option<Named>> {
    array(v, path, |e, ep| {
        let o = as_object(Some(e), ep)?;
        let name = string(o.get("name"), &at(ep, "name"), false, false)?.unwrap_or_default();
        let color = string(o.get("color"), &at(ep, "color"), true, false)?;
        Ok((name, color))
    })
}

fn validate_head(raw: &Map<String, Value>) -> R<Head> {
    let none: Vec<String> = Vec::new();
    let p = |k: &str| at(&none, k);
    // `format` was checked by the caller (anything else is "Not an AWM export").
    match raw.get("version") {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) if i >= 1 => {}
            Some(_) => {
                return Err(issue(&p("version"), "Too small: expected number to be >=1"));
            }
            None => {
                return Err(issue(
                    &p("version"),
                    "Invalid input: expected int, received number",
                ));
            }
        },
        other => return Err(wrong(&p("version"), "number", other)),
    }
    string(raw.get("exportedAt"), &p("exportedAt"), true, false)?;
    if let Some(v) = raw.get("generator") {
        let gp = p("generator");
        let o = as_object(Some(v), &gp)?;
        string(o.get("name"), &at(&gp, "name"), false, false)?;
        string(o.get("version"), &at(&gp, "version"), true, false)?;
        if let Some(pv) = o.get("protocolVersion")
            && !pv.is_number()
        {
            return Err(wrong(&at(&gp, "protocolVersion"), "number", Some(pv)));
        }
    }
    if let Some(v) = raw.get("project") {
        let pp = p("project");
        let o = as_object(Some(v), &pp)?;
        string(o.get("id"), &at(&pp, "id"), true, false)?;
        string(o.get("name"), &at(&pp, "name"), false, false)?;
        string(o.get("key"), &at(&pp, "key"), true, true)?;
    }
    enum_of::<awm_shared::model_d::ExportScope>(
        raw.get("scope"),
        &p("scope"),
        &["all", "open", "done"],
        true,
        false,
    )?;
    boolean(raw.get("includeArchived"), &p("includeArchived"))?;
    if let Some(v) = raw.get("counts") {
        let cp = p("counts");
        let o = as_object(Some(v), &cp)?;
        for k in ["tasks", "subtasks"] {
            match o.get(k) {
                Some(Value::Number(n)) if n.is_i64() || n.is_u64() => {}
                Some(Value::Number(_)) => {
                    return Err(issue(
                        &at(&cp, k),
                        "Invalid input: expected int, received number",
                    ));
                }
                other => return Err(wrong(&at(&cp, k), "number", other)),
            }
        }
    }
    let labels = named(raw.get("labels"), &p("labels"))?.unwrap_or_default();
    let milestones = array(raw.get("milestones"), &p("milestones"), |e, mp| {
        let o = as_object(Some(e), mp)?;
        let name = string(o.get("name"), &at(mp, "name"), false, false)?.unwrap_or_default();
        let description = string(o.get("description"), &at(mp, "description"), true, true)?;
        let due_date = string(o.get("dueDate"), &at(mp, "dueDate"), true, true)?;
        let app_type = string(o.get("appType"), &at(mp, "appType"), true, true)?;
        Ok(DraftMilestone {
            name,
            description,
            due_date,
            app_type: app_type.filter(|a| !a.is_empty()),
        })
    })?
    .unwrap_or_default();
    let app_types = named(raw.get("appTypes"), &p("appTypes"))?.unwrap_or_default();
    let relations = array(raw.get("relations"), &p("relations"), |e, rp| {
        let o = as_object(Some(e), rp)?;
        let from = string(o.get("from"), &at(rp, "from"), false, false)?.unwrap_or_default();
        let to = string(o.get("to"), &at(rp, "to"), false, false)?.unwrap_or_default();
        let kind = string(o.get("kind"), &at(rp, "kind"), false, false)?.unwrap_or_default();
        Ok((from, to, kind))
    })?
    .unwrap_or_default();
    let custom_fields = array(raw.get("customFields"), &p("customFields"), |e, fp| {
        let o = as_object(Some(e), fp)?;
        let name = string(o.get("name"), &at(fp, "name"), false, false)?.unwrap_or_default();
        let r#type = string(o.get("type"), &at(fp, "type"), false, false)?.unwrap_or_default();
        let options = named(o.get("options"), &at(fp, "options"))?.unwrap_or_default();
        let flag = |k: &str| boolean(o.get(k), &at(fp, k));
        Ok(CustomField {
            name,
            r#type,
            options,
            flags: [
                flag("required")?,
                flag("onCard")?,
                flag("inList")?,
                flag("filterable")?,
            ],
            archived: flag("archived")?,
        })
    })?
    .unwrap_or_default();
    let sprints = array(raw.get("sprints"), &p("sprints"), |e, sp| {
        let o = as_object(Some(e), sp)?;
        let name = string(o.get("name"), &at(sp, "name"), false, false)?.unwrap_or_default();
        let goal = string(o.get("goal"), &at(sp, "goal"), true, true)?;
        let start_date =
            string(o.get("startDate"), &at(sp, "startDate"), false, false)?.unwrap_or_default();
        let end_date =
            string(o.get("endDate"), &at(sp, "endDate"), false, false)?.unwrap_or_default();
        let state = string(o.get("state"), &at(sp, "state"), false, false)?.unwrap_or_default();
        Ok(DraftSprint {
            name,
            goal: empty_as_null(goal),
            start_date,
            end_date,
            state,
        })
    })?
    .unwrap_or_default();
    Ok(Head {
        labels,
        milestones,
        app_types,
        relations,
        custom_fields,
        sprints,
    })
}

fn empty_as_null(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.is_empty())
}

fn color_of(c: Option<String>) -> Option<LabelColor> {
    c.filter(|c| LABEL_COLORS.contains(&c.as_str()))
        .and_then(|c| parse_enum(&c))
}

// ---------------------------------------------------------------------------
// The parser
// ---------------------------------------------------------------------------

/// V8's `JSON.parse` wording for the two common failures (bad token, early end), so the 400 text matches Node;
/// shortcut: other serde errors (trailing characters, ...) keep serde's own text.
fn v8_json_message(src: &str, e: &serde_json::Error) -> String {
    if e.is_eof() {
        return "Unexpected end of JSON input".into();
    }
    let line_start: usize = src
        .split_inclusive('\n')
        .take(e.line().saturating_sub(1))
        .map(str::len)
        .sum();
    let idx = line_start + e.column().saturating_sub(1);
    let Some(tok) = src.get(idx..).and_then(|r| r.chars().next()) else {
        return e.to_string();
    };
    if !e.is_syntax() || e.to_string().starts_with("trailing") {
        return e.to_string();
    }
    let chars: Vec<char> = src.chars().collect();
    let ci = src[..idx].chars().count();
    let (a, b) = (ci.saturating_sub(10), (ci + 10).min(chars.len()));
    let snippet = if chars.len() <= 40 {
        format!("\"{src}\"")
    } else {
        let body: String = chars[a..b].iter().collect();
        format!(
            "{}\"{body}\"{}",
            if a > 0 { "..." } else { "" },
            if b < chars.len() { "..." } else { "" }
        )
    };
    format!("Unexpected token '{tok}', {snippet} is not valid JSON")
}

/// Parses `content` as an AWM export. InvalidInput (400): not JSON, not an `awm-export` envelope, a `version` newer
/// than `EXPORT_VERSION`, or no `tasks` array. A task that does not match the schema is a row error (`row` = index
/// + 1); a task with a blank title is skipped with a warning.
pub fn parse_awm_json(content: &str, _options: &ImportOptions) -> Result<ImportDraft, AwmError> {
    let raw: Value = serde_json::from_str(content).map_err(|e| {
        AwmError::InvalidInput(format!("Not valid JSON: {}", v8_json_message(content, &e)))
    })?;
    let Some(obj) = raw
        .as_object()
        .filter(|o| o.get("format").and_then(Value::as_str) == Some(EXPORT_FORMAT))
    else {
        return Err(AwmError::InvalidInput(format!(
            "Not an AWM export (expected \"format\": \"{EXPORT_FORMAT}\")"
        )));
    };
    if let Some(v) = obj.get("version").and_then(Value::as_f64)
        && v > f64::from(EXPORT_VERSION)
    {
        let shown = obj.get("version").map(Value::to_string).unwrap_or_default();
        return Err(AwmError::InvalidInput(format!(
            "Export file is from a newer AWM (version {shown})"
        )));
    }
    let Some(tasks) = obj.get("tasks").and_then(Value::as_array) else {
        return Err(AwmError::InvalidInput(
            "Not an AWM export: \"tasks\" must be an array".into(),
        ));
    };
    let head = validate_head(obj)
        .map_err(|e| AwmError::InvalidInput(format!("Not a valid AWM export: {e}")))?;

    let mut draft = empty_draft();
    for key in obj.keys() {
        if !ENVELOPE_KEYS.contains(&key.as_str()) {
            ignore_field(&mut draft, key, 1);
        }
    }
    draft.labels = head
        .labels
        .into_iter()
        .map(|(name, color)| DraftLabel {
            name,
            color: color_of(color),
        })
        .collect();
    draft.milestones = head.milestones;
    if !head.app_types.is_empty() {
        draft.app_types = Some(
            head.app_types
                .into_iter()
                .map(|(name, color)| DraftLabel {
                    name,
                    color: color_of(color),
                })
                .collect(),
        );
    }
    draft.sprints = head.sprints;

    for (i, f) in head.custom_fields.into_iter().enumerate() {
        if !FIELD_TYPES.contains(&f.r#type.as_str()) {
            warn(
                &mut draft,
                &format!(
                    "Custom field {} \"{}\": unknown type \"{}\": dropped",
                    i + 1,
                    f.name,
                    f.r#type
                ),
                None,
            );
            continue;
        }
        draft.field_defs.push(DraftFieldDef {
            name: f.name,
            kind: f.r#type,
            options: f
                .options
                .into_iter()
                .map(|(name, color)| DraftOption {
                    name,
                    color: color_of(color),
                })
                .collect(),
            required: f.flags[0].unwrap_or(false),
            on_card: f.flags[1].unwrap_or(false),
            in_list: f.flags[2].unwrap_or(false),
            filterable: f.flags[3].unwrap_or(false),
            archived: f.archived.unwrap_or(false),
        });
    }

    for (i, item) in tasks.iter().enumerate() {
        let row = i as i64 + 1;
        draft.rows += 1;
        let t = match validate_task(item) {
            Ok(t) => t,
            Err(e) => {
                fail(&mut draft, &format!("Task {row}: {e}"), Some(row));
                continue;
            }
        };
        for key in &t.unknown {
            ignore_field(&mut draft, key, 1);
        }
        for key in &t.unknown_sub {
            ignore_field(&mut draft, &format!("subtasks.{key}"), 1);
        }
        if js_trim(&t.title).is_empty() {
            draft.skipped += 1;
            warn(&mut draft, "Empty title, task skipped", Some(row));
            continue;
        }
        let mut task = map_task(t, row);
        if let Some(d) = task.due_date.clone()
            && validate_due_date(&d).is_err()
        {
            warn(
                &mut draft,
                &format!("Due date \"{d}\" is not YYYY-MM-DD: dropped"),
                Some(row),
            );
            task.due_date = None;
        }
        draft.tasks.push(task);
    }
    for (i, (from, to, kind)) in head.relations.into_iter().enumerate() {
        let kind = match kind.as_str() {
            "relates" => RelationKind::Relates,
            "duplicates" => RelationKind::Duplicates,
            _ => {
                warn(
                    &mut draft,
                    &format!("Relation {}: unknown kind \"{kind}\": dropped", i + 1),
                    None,
                );
                continue;
            }
        };
        draft.relations.push(DraftRelation { from, to, kind });
    }
    Ok(draft)
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// One exported task as a draft task.
fn map_task(t: Task, row: i64) -> DraftTask {
    let original = DraftOriginal {
        created_at: t.created_at.filter(|s| !s.is_empty()),
        completed_at: t.completed_at.filter(|s| !s.is_empty()),
        external_ref: t.external_ref.filter(|s| !s.is_empty()),
        assignee: t.assignee.filter(|s| !s.is_empty()),
    };
    DraftTask {
        r#ref: Some(t.r#ref),
        description: empty_as_null(t.description),
        status: t.status,
        priority: t.priority.unwrap_or(Priority::P2),
        estimate: t.estimate,
        archived: t.archived,
        labels: t.labels,
        milestone: empty_as_null(t.milestone),
        sprint: empty_as_null(t.sprint),
        app_type: t.app_type.filter(|s| !s.is_empty()),
        blocked_by: t.blocked_by,
        parent_ref: empty_as_null(t.parent_ref),
        due_date: empty_as_null(t.due_date),
        notes: empty_as_null(t.notes),
        note_entries: t.note_entries,
        comments: t.comments,
        summary: t.summary,
        links: t.links,
        subtasks: t
            .subtasks
            .into_iter()
            .map(|s| super::draft::DraftSubtask {
                status: s.status.unwrap_or(SubtaskStatus::Todo),
                estimate: s.estimate,
                model: s.model,
                notes: empty_as_null(s.notes),
                files: s.files,
                commits: s.commits,
                ..draft_subtask(s.title)
            })
            .collect(),
        criteria: t.criteria,
        documents: t.documents,
        fields: t.fields,
        original,
        ..draft_task(row, t.title)
    }
}
