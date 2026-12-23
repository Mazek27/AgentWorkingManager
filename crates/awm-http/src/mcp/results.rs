//! Result shaping shared by the MCP tools and resources (`mcp/results.ts`), so `get_task` and `awm://task/{taskId}`
//! return the same JSON. The views work on `serde_json` objects (`preserve_order`, so key order is Node's): a tool
//! serialises its service result with `serde_json::to_value` and passes it through. Size limits and field lists are the
//! Node constants; `BRIEF_FIELDS` is the same allow-list.

use awm_core::services::activity::without_undo_data;
use awm_shared::model_a::Criterion;
use awm_shared::model_b::NoteEntry;
use awm_shared::model_c::LinksResult;
use serde_json::{Map, Value, json};

pub type Obj = Map<String, Value>;

/// get_task / awm://task/{taskId} return at most this many activity entries (newest first).
pub const MCP_TASK_ACTIVITY_LIMIT: usize = 20;
/// get_task returns at most this many questions (newest first, cancelled ones omitted).
pub const MCP_TASK_QUESTIONS_LIMIT: usize = 10;
/// Full task results embed at most this many reported checks, the newest.
pub const MCP_TASK_CHECKS_LIMIT: usize = 5;
/// Full task results embed at most this many note entries, the newest; `noteEntriesTotal` counts all.
pub const MCP_TASK_NOTE_ENTRIES_LIMIT: usize = 20;
/// Brief task results embed at most this many note entries, the newest.
pub const MCP_BRIEF_NOTE_ENTRIES: usize = 5;
/// MCP task list items cut `description` to this many characters (UTF-16 code units, as JavaScript counts them).
pub const MCP_LIST_DESCRIPTION_CHARS: usize = 300;
/// The default `claim_task` result cuts each note entry body and subtask `notes` to this many characters (UTF-16).
pub const MCP_CLAIM_NOTE_CHARS: usize = 500;
/// `list_tasks` and `register_agent` results are at most this many characters of JSON.
pub const MCP_RESULT_CHARS: usize = 30_000;
/// get_task, claim_task and `view: "full"` write results are at most about this many characters of JSON
/// (Claude Code saves a text result over 50,000 to a file).
pub const MCP_TASK_RESULT_CHARS: usize = 45_000;

/// Fields dropped from MCP results while null (REST always includes them).
const NULLABLE_LEAN: [&str; 13] = [
    "deletedAt",
    "effort",
    "estimate",
    "model",
    "actualMinutes",
    "actualSource",
    "parentId",
    "dueDate",
    "budgetUsd",
    "sprintId",
    "gateCheck",
    "appTypeId",
    "appType",
];

/// Fields additionally dropped from MCP task list items while null.
const LIST_NULLABLE_LEAN: [&str; 3] = ["dodCheck", "externalRef", "archivedAt"];

fn is_null(row: &Obj, k: &str) -> bool {
    matches!(row.get(k), Some(Value::Null))
}

/// `lean`: drops the NULLABLE_LEAN fields while they are null and `ownerAction` while false.
pub fn lean(row: &mut Obj) {
    for k in NULLABLE_LEAN {
        if is_null(row, k) {
            row.shift_remove(k);
        }
    }
    if row.get("ownerAction") == Some(&Value::Bool(false)) {
        row.shift_remove("ownerAction");
    }
}

/// `s` cut to `max` UTF-16 code units (never inside a character).
pub fn js_cut(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn json_len<T: serde::Serialize>(v: &T) -> usize {
    serde_json::to_string(v).map_or(0, |s| js_len(&s))
}

/// How many leading `list_tasks` items fit in MCP_RESULT_CHARS (at least one).
pub fn items_within_cap(items: &[Value]) -> usize {
    // Room for total, nextCursor, truncated and hint.
    let mut used = 1_000;
    items
        .iter()
        .take_while(|i| {
            used += json_len(i) + 1;
            used <= MCP_RESULT_CHARS
        })
        .count()
        .max(1)
}

/// The lists of a `register_agent` result that may lose their tail.
const REGISTER_CUT_LISTS: [&str; 9] = [
    "claimableTasks",
    "recentHandoffs",
    "liveAgents",
    "templates",
    "milestones",
    "labels",
    "appTypes",
    "fields",
    "users",
];

/// Cuts a `register_agent` result over MCP_RESULT_CHARS: `claimableTasks` become list items, then the biggest list
/// loses its last entry until the result fits; `truncated: true` and a `hint` say so.
pub fn cap_register_result(result: &mut Obj) {
    if json_len(result) <= MCP_RESULT_CHARS {
        return;
    }
    if let Some(Value::Array(tasks)) = result.get_mut("claimableTasks") {
        for t in tasks {
            if let Value::Object(o) = t {
                *o = list_item(o);
            }
        }
    }
    result.insert("truncated".into(), json!(true));
    result.insert(
        "hint".into(),
        json!("Result cut to fit: claimableTasks and other lists may miss their last entries. Call list_tasks (paged) for all open tasks."),
    );
    let mut len = json_len(result);
    let mut sizes: Vec<(&str, Vec<usize>, usize)> = REGISTER_CUT_LISTS
        .iter()
        .map(|k| {
            let each: Vec<usize> = array_of(result, k)
                .iter()
                .map(|v| json_len(v) + 1)
                .collect();
            let sum = each.iter().sum();
            (*k, each, sum)
        })
        .collect();
    while len > MCP_RESULT_CHARS {
        let Some((k, each, sum)) = sizes.iter_mut().max_by_key(|s| s.2) else {
            break;
        };
        let Some(n) = each.pop() else { break };
        *sum -= n;
        len = len.saturating_sub(n);
        if let Some(Value::Array(a)) = result.get_mut(*k) {
            a.pop();
        }
    }
}

fn total(row: &Obj, k: &str) -> i64 {
    row.get(k)
        .and_then(|c| c.get("total"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

fn agent_ref(v: &Value) -> Value {
    match v {
        Value::Object(a) => json!({"id": a.get("id"), "name": a.get("name")}),
        other => other.clone(),
    }
}

/// `get_task` view "status": the few fields a poller needs.
pub fn status_task(task: &Obj) -> Obj {
    let pick = |k: &str| task.get(k).cloned().unwrap_or(Value::Null);
    let mut out = Obj::new();
    for k in ["id", "key", "status"] {
        out.insert(k.into(), pick(k));
    }
    out.insert("assignee".into(), agent_ref(&pick("assignedAgent")));
    for k in ["subtaskCounts", "openQuestions", "updatedAt"] {
        out.insert(k.into(), pick(k));
    }
    out
}

/// `listItem`: a task list item for agents (CONTRACT "Task list items"): `lean`, minus `dodCheck`, `externalRef` and
/// `archivedAt` while null, `subtaskModels` while the task has no subtasks, `assignedAgent` as `{id, name}` and
/// `description` cut to MCP_LIST_DESCRIPTION_CHARS with `descriptionTruncated: true`.
pub fn list_item(task: &Obj) -> Obj {
    let mut row = task.clone();
    lean(&mut row);
    row.shift_remove("overlaps");
    row.shift_remove("autoResumeAttempts");
    row.shift_remove("fields");
    for k in LIST_NULLABLE_LEAN {
        if is_null(&row, k) {
            row.shift_remove(k);
        }
    }
    if total(task, "criteriaCounts") == 0 {
        row.shift_remove("criteriaCounts");
    }
    if total(task, "childCounts") == 0 {
        row.shift_remove("childCounts");
    }
    if total(task, "subtaskCounts") == 0 {
        row.shift_remove("subtaskModels");
    }
    if let Some(a) = task.get("assignedAgent") {
        row.insert("assignedAgent".into(), agent_ref(a));
    }
    if let Some(Value::String(d)) = task.get("description")
        && js_len(d) > MCP_LIST_DESCRIPTION_CHARS
    {
        row.insert(
            "description".into(),
            Value::String(js_cut(d, MCP_LIST_DESCRIPTION_CHARS).to_owned()),
        );
        row.insert("descriptionTruncated".into(), Value::Bool(true));
    }
    row
}

/// `compactListItem`: the one-line item of `list_tasks` (default): id, key, title, status, priority, `assignee` (name),
/// isReady, `blockedBy` as task keys, `subtasks` {done, total}, `milestone` (name) and, only when set, appType,
/// parentId, ownerAction, orphaned and openQuestions.
pub fn compact_list_item(
    task: &Obj,
    key_of: impl Fn(&str) -> String,
    milestone_name: impl Fn(&str) -> String,
) -> Obj {
    let get = |k: &str| task.get(k).cloned().unwrap_or(Value::Null);
    let mut item = Obj::new();
    for k in ["id", "title", "status", "priority", "isReady"] {
        item.insert(k.into(), get(k));
    }
    if let Some(key) = task
        .get("key")
        .filter(|k| k.as_str().is_some_and(|s| !s.is_empty()))
    {
        item.insert("key".into(), key.clone());
    }
    if let Some(name) = task.get("assignedAgent").and_then(|a| a.get("name")) {
        item.insert("assignee".into(), name.clone());
    }
    if let Some(Value::Array(b)) = task.get("blockedBy")
        && !b.is_empty()
    {
        let keys = b
            .iter()
            .filter_map(Value::as_str)
            .map(&key_of)
            .collect::<Vec<_>>();
        item.insert("blockedBy".into(), json!(keys));
    }
    if let Some(c) = task.get("subtaskCounts")
        && total(task, "subtaskCounts") > 0
    {
        item.insert(
            "subtasks".into(),
            json!({"done": c.get("done"), "total": c.get("total")}),
        );
    }
    if let Some(m) = task
        .get("milestoneId")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
    {
        item.insert("milestone".into(), Value::String(milestone_name(m)));
    }
    if let Some(name) = task.get("appType").and_then(|a| a.get("name")) {
        item.insert("appType".into(), name.clone());
    }
    if let Some(p) = task
        .get("parentId")
        .filter(|p| p.as_str().is_some_and(|s| !s.is_empty()))
    {
        item.insert("parentId".into(), p.clone());
    }
    if task.get("ownerAction") == Some(&Value::Bool(true)) {
        item.insert("ownerAction".into(), Value::Bool(true));
    }
    if task.get("orphaned") == Some(&Value::Bool(true)) {
        item.insert("orphaned".into(), Value::Bool(true));
    }
    if let Some(n) = task.get("openQuestions").and_then(Value::as_i64)
        && n > 0
    {
        item.insert("openQuestions".into(), json!(n));
    }
    item
}

/// `leanCriterion`: just `{id, text, done}`.
pub fn lean_criterion(c: &Value) -> Value {
    json!({"id": c.get("id"), "text": c.get("text"), "done": c.get("done")})
}

fn last_n(v: &[Value], n: usize) -> Vec<Value> {
    v[v.len().saturating_sub(n)..].to_vec()
}

fn array_of<'a>(row: &'a Obj, k: &str) -> &'a [Value] {
    row.get(k)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// `trim`: a TaskDetail (as JSON) for agents: activity and questions trimmed (cancelled questions are noise), null
/// `deletedAt` & co dropped, `fields` replaced by `named_fields` (`{<name>: value}`, omitted when empty; moved to the end
/// as Node's rest spread does), empty `children` / `ancestors` / `checks` and zero `childCounts` left out.
pub fn trim(detail: &Obj, named_fields: Obj) -> Obj {
    let mut out = detail.clone();
    lean(&mut out);
    out.shift_remove("fields");
    if !named_fields.is_empty() {
        out.insert("fields".into(), Value::Object(named_fields));
    }
    let map_arr = |k: &str, f: &dyn Fn(&Value) -> Value, out: &mut Obj| {
        if let Some(Value::Array(a)) = detail.get(k) {
            out.insert(k.into(), Value::Array(a.iter().map(f).collect()));
        }
    };
    map_arr(
        "subtasks",
        &|s| match s {
            Value::Object(o) => {
                let mut o = o.clone();
                lean(&mut o);
                Value::Object(o)
            }
            other => other.clone(),
        },
        &mut out,
    );
    map_arr("criteria", &lean_criterion, &mut out);
    if let Some(Value::Array(a)) = detail.get("activity") {
        let rows = a
            .iter()
            .take(MCP_TASK_ACTIVITY_LIMIT)
            .map(lean_activity)
            .collect();
        out.insert("activity".into(), Value::Array(rows));
    }
    if let Some(Value::Array(a)) = detail.get("questions") {
        let rows = a
            .iter()
            .filter(|q| q.get("status").and_then(Value::as_str) != Some("cancelled"))
            .take(MCP_TASK_QUESTIONS_LIMIT)
            .cloned()
            .collect();
        out.insert("questions".into(), Value::Array(rows));
    }
    if let Some(Value::Array(a)) = detail.get("noteEntries") {
        out.insert(
            "noteEntries".into(),
            Value::Array(last_n(a, MCP_TASK_NOTE_ENTRIES_LIMIT)),
        );
    }
    if total(detail, "childCounts") == 0 {
        out.shift_remove("childCounts");
    }
    if total(detail, "subtaskCounts") == 0 {
        out.shift_remove("subtaskModels");
    }
    for k in ["ancestors", "children"] {
        if array_of(detail, k).is_empty() {
            out.shift_remove(k);
        }
    }
    if let Some(Value::Array(c)) = detail.get("checks") {
        if c.is_empty() {
            out.shift_remove("checks");
        } else {
            out.insert(
                "checks".into(),
                Value::Array(c.iter().take(MCP_TASK_CHECKS_LIMIT).cloned().collect()),
            );
        }
    }
    out
}

/// The activity row without the time-travel undo data.
fn lean_activity(row: &Value) -> Value {
    let Some(o) = row.as_object() else {
        return row.clone();
    };
    let Some(Value::Object(p)) = o.get("payload") else {
        return row.clone();
    };
    let stripped = without_undo_data(p);
    if stripped.len() == p.len() {
        return row.clone();
    }
    let mut o = o.clone();
    o.insert("payload".into(), Value::Object(stripped));
    Value::Object(o)
}

/// The `get_task` full result: the trimmed detail plus the project's current Definition of Done.
pub fn task_result(detail: &Obj, definition_of_done: Value, named_fields: Obj) -> Obj {
    let mut out = trim(detail, named_fields);
    out.insert("definitionOfDone".into(), definition_of_done);
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Brief {
    Keep,
    NonNull,
    Drop,
}

use Brief::{Drop, Keep, NonNull};

/// What the brief task view does with each TaskDetail field. An allow-list on purpose: the brief is the default answer
/// of get_task / claim_task and must stay small, so a new TaskDetail field must not grow it unnoticed
/// (a test lists every serialised TaskDetail field and fails on one that is not classified here).
pub const BRIEF_FIELDS: &[(&str, Brief)] = &[
    ("id", Keep),
    ("key", Keep),
    ("number", Keep),
    ("projectId", Keep),
    ("title", Keep),
    ("description", Keep),
    ("status", Keep),
    ("priority", Keep),
    ("assignedAgentId", Keep),
    ("assignedAgent", Keep), // cut to {id, name} below
    ("labels", Keep),
    ("appType", NonNull),
    ("appTypeId", Drop),
    ("milestoneId", Keep),
    ("sprintId", Keep),
    ("parentId", Keep),
    ("estimate", Keep),
    ("dueDate", Keep),
    ("ownerAction", Keep),
    ("isReady", Keep),
    ("orphaned", Keep),
    ("openQuestions", Keep),
    ("blockedBy", Keep),
    ("subtaskCounts", Keep),
    ("subtaskModels", Keep),
    ("criteriaCounts", Keep),
    ("childCounts", Keep),
    ("hasNotes", Keep),
    ("hasHandoff", Keep),
    ("prs", Keep),
    ("prCount", Keep),
    ("prState", Keep),
    ("prChecks", Keep),
    ("actualMinutes", Keep),
    ("fields", Keep),
    ("dodCheck", Keep),
    ("gateCheck", NonNull),
    ("budgetUsd", NonNull),
    ("budget", NonNull),
    ("summary", Keep),
    ("createdAt", Keep),
    ("updatedAt", Keep),
    ("archivedAt", NonNull),
    ("externalRef", NonNull),
    ("deletedAt", NonNull),
    ("ancestors", Keep),
    ("children", Keep),
    ("subtasks", Keep),
    ("criteria", Keep),
    ("questions", Keep),
    ("documents", Keep),
    ("blockedByTasks", Keep),
    ("blocks", Keep),
    ("relations", Keep),
    ("noteEntries", Keep),
    ("noteEntriesTotal", Keep),
    ("commentsTotal", Keep),
    ("autoResumeAttempts", Keep),
    ("parked", Drop), // resume text; claim_task adds what it removed itself
    // Only in `view: "full"` (or awm://task/{taskId}).
    ("position", Drop),
    ("overlaps", Drop),
    ("notes", Drop),
    ("activity", Drop),
    ("files", Drop),
    ("commits", Drop),
    ("commitMeta", Drop),
    ("prSources", Drop),
    ("prStatuses", Drop),
    ("comments", Drop),
    ("effort", Drop),
    ("actualSource", Drop),
    ("subtaskActualMinutes", Drop),
    ("checks", Drop),
    ("handoffFeedback", Drop),
];

/// The brief task view of a `trim`med detail: the fields BRIEF_FIELDS keeps (a `NonNull` one only while not null),
/// `assignedAgent` as `{id, name}` and only the newest MCP_BRIEF_NOTE_ENTRIES note entries.
pub fn brief_task(trimmed: &Obj) -> Obj {
    let mut out = Obj::new();
    for (k, v) in trimmed {
        match BRIEF_FIELDS.iter().find(|(f, _)| f == k).map(|(_, r)| *r) {
            Some(Keep) => {
                out.insert(k.clone(), v.clone());
            }
            Some(NonNull) if !v.is_null() => {
                out.insert(k.clone(), v.clone());
            }
            _ => {}
        }
    }
    if !matches!(out.get("hasNotes"), Some(Value::Bool(_))) {
        let has = trimmed
            .get("notes")
            .and_then(Value::as_str)
            .is_some_and(|n| !n.trim().is_empty());
        out.insert("hasNotes".into(), Value::Bool(has));
    }
    if let Some(a) = trimmed.get("assignedAgent") {
        out.insert("assignedAgent".into(), agent_ref(a));
    }
    if let Some(Value::Array(n)) = trimmed.get("noteEntries") {
        out.insert(
            "noteEntries".into(),
            Value::Array(last_n(n, MCP_BRIEF_NOTE_ENTRIES)),
        );
    }
    out
}

/// `status_view`: the task of a write or wait result, just enough to see where it stands. `detail` is a task or
/// TaskDetail as JSON; `assignee` is the agent's name or null.
pub fn status_view(detail: &Obj) -> Obj {
    let get = |k: &str| detail.get(k).cloned().unwrap_or(Value::Null);
    let mut out = Obj::new();
    for k in ["id", "key", "projectId", "title", "status"] {
        out.insert(k.into(), get(k));
    }
    let assignee = detail.get("assignedAgent").and_then(|a| a.get("name"));
    out.insert("assignee".into(), json!(assignee));
    for k in [
        "subtaskCounts",
        "criteriaCounts",
        "openQuestions",
        "updatedAt",
    ] {
        out.insert(k.into(), get(k));
    }
    out
}

/// Cuts the text at `k` to `max` characters and sets `<k>Truncated: true` when it was longer.
fn clip_text(row: &mut Obj, k: &str, max: usize) {
    if let Some(Value::String(s)) = row.get(k)
        && js_len(s) > max
    {
        let cut = js_cut(s, max).to_owned();
        row.insert(k.into(), Value::String(cut));
        row.insert(format!("{k}Truncated"), Value::Bool(true));
    }
}

/// The default `claim_task` view: `brief_task` with note entry bodies and subtask `notes` clipped and without the
/// subtasks' `files` / `commits`.
pub fn claim_view(trimmed: &Obj) -> Obj {
    let mut out = brief_task(trimmed);
    if let Some(Value::Array(notes)) = out.get_mut("noteEntries") {
        for n in notes.iter_mut().filter_map(Value::as_object_mut) {
            clip_text(n, "body", MCP_CLAIM_NOTE_CHARS);
        }
    }
    if let Some(Value::Array(subtasks)) = out.get_mut("subtasks") {
        for s in subtasks.iter_mut().filter_map(Value::as_object_mut) {
            clip_text(s, "notes", MCP_CLAIM_NOTE_CHARS);
            s.shift_remove("files");
            s.shift_remove("commits");
        }
    }
    out
}

/// Clips the long free texts of a task result: note entry and comment bodies, subtask notes, the notes scratchpad.
fn clip_task_texts(out: &mut Obj, max: usize) {
    clip_text(out, "notes", max);
    for (list, k) in [
        ("noteEntries", "body"),
        ("comments", "body"),
        ("subtasks", "notes"),
        ("parked", "resume"),
    ] {
        if let Some(Value::Array(a)) = out.get_mut(list) {
            for row in a.iter_mut().filter_map(Value::as_object_mut) {
                clip_text(row, k, max);
            }
        }
    }
}

/// Removes entries of `list` until `len` fits, from the end (`oldest_last`) or the start.
fn drop_oldest(out: &mut Obj, list: &str, oldest_last: bool, len: &mut usize) {
    if let Some(Value::Array(a)) = out.get_mut(list) {
        while *len > MCP_TASK_RESULT_CHARS && !a.is_empty() {
            let gone = a.remove(if oldest_last { a.len() - 1 } else { 0 });
            *len = len.saturating_sub(json_len(&gone) + 1);
        }
    }
}

/// Cuts a task result over MCP_TASK_RESULT_CHARS, the least useful first: the oldest activity goes, then the long
/// texts are clipped shorter and shorter, at last the oldest note entries and comments go. `truncated: true` and a
/// `hint` say so.
/// shortcut: descriptions, file lists and the number of subtasks are never cut (they stay far under the limit on
/// real boards); cut them too if a result is ever over it again.
pub fn cap_task_result(out: &mut Obj) {
    if json_len(out) <= MCP_TASK_RESULT_CHARS {
        return;
    }
    let id = out.get("id").and_then(Value::as_str).unwrap_or_default();
    let hint = format!(
        "Result cut to fit: texts marked <field>Truncated are shortened and the oldest activity, noteEntries and comments may be missing. Read resource awm://task/{id} for the uncut task, or list_comments for comments."
    );
    out.insert("truncated".into(), json!(true));
    out.insert("hint".into(), json!(hint));
    let mut len = json_len(out);
    drop_oldest(out, "activity", true, &mut len);
    for max in [2_000, 1_000, 200] {
        if len <= MCP_TASK_RESULT_CHARS {
            return;
        }
        clip_task_texts(out, max);
        len = json_len(out);
    }
    drop_oldest(out, "noteEntries", false, &mut len);
    drop_oldest(out, "comments", false, &mut len);
    drop_oldest(out, "parked", false, &mut len);
}

/// The brief `get_task` result: `brief_task` of `trim`, with the project's current Definition of Done.
pub fn brief_task_result(detail: &Obj, definition_of_done: Value, named_fields: Obj) -> Obj {
    let mut out = brief_task(&trim(detail, named_fields));
    out.insert("definitionOfDone".into(), definition_of_done);
    out
}

/// `add_note` ack: `{ok, taskId, noteEntryId, subtaskId?}` (`subtaskId` only for a subtask entry).
pub fn note_ack(entry: &NoteEntry) -> Value {
    let mut o = json!({"ok": true, "taskId": entry.task_id, "noteEntryId": entry.id});
    if let Some(s) = &entry.subtask_id {
        o["subtaskId"] = json!(s);
    }
    o
}

/// `add_links` ack: `added` counts this call's new links (`prs` only when it added any), `total` the target's lists
/// after it (`prs` is task-level, also for a subtask target).
pub fn links_ack(r: &LinksResult) -> Value {
    let mut o = Obj::new();
    o.insert("ok".into(), json!(true));
    o.insert("taskId".into(), json!(r.task_id));
    if let Some(s) = &r.subtask_id {
        o.insert("subtaskId".into(), json!(s));
    }
    let mut added = json!({"files": r.added.files.len(), "commits": r.added.commits.len()});
    if let Some(prs) = &r.added.prs {
        added["prs"] = json!(prs.len());
    }
    o.insert("added".into(), added);
    o.insert(
        "total".into(),
        json!({"files": r.files.len(), "commits": r.commits.len(), "prs": r.prs.len()}),
    );
    if let Some(w) = r.warnings.as_ref().filter(|w| !w.is_empty()) {
        o.insert("warnings".into(), json!(w));
    }
    Value::Object(o)
}

/// `update_criterion` ack: `{ok, taskId, criterion: {id, text, done}, criteriaOpen}`.
pub fn criterion_ack(c: &Criterion, criteria_open: i64) -> Value {
    json!({
        "ok": true,
        "taskId": c.task_id,
        "criterion": {"id": c.id, "text": c.text, "done": c.done},
        "criteriaOpen": criteria_open,
    })
}

#[cfg(test)]
mod tests;
