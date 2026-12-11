//! The pure part of time travel (`services/time-travel.ts`): the board state, the undo of activity rows, the restore
//! plan, its summary and the preview board. No database access here; the service reads and writes.
//!
//! Activity payloads are years of Node versions: every payload is read as a `serde_json::Value` and every field an undo
//! may write from a payload (`before.<field>`) is kept as a `Value`, so odd shapes are carried exactly as Node carries
//! them (and hashed into the restore token the same way).

use crate::services::agent_cost::locale_compare;
use crate::webhooks::js::stringify;
use awm_shared::model_a::{FieldType, Priority, TaskLabelRef};
use awm_shared::model_c::{
    RESTORE_AFFECTED_TASKS_MAX, TIME_TRAVEL_SUBTASK_FIELDS, TIME_TRAVEL_TASK_FIELDS,
    TimeTravelAddedTask, TimeTravelChange, TimeTravelTask, TimeTravelUnrecoverable,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, PartialEq)]
pub struct SubtaskState {
    pub id: String,
    pub task_id: String,
    pub created_at: String,
    pub title: Value,
    pub status: String,
    pub notes: Value,
    pub position: Value,
    pub deleted: bool,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    /// Fields whose value cannot be recovered (a legacy row without the replaced value was undone).
    pub unknown: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TaskState {
    pub id: String,
    pub created_at: String,
    pub title: Value,
    pub description: Value,
    pub status: String,
    pub assigned_agent_id: Value,
    pub notes: Value,
    pub position: Value,
    pub milestone_id: Value,
    pub archived: bool,
    pub deleted: bool,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    /// Linked pull request URLs (task-level only).
    pub prs: Vec<String>,
    /// Every prerequisite edge (edges to deleted tasks included), sorted.
    pub blocked_by: Vec<String>,
    pub priority: Value,
    /// Label ids, sorted (a JSON array; `before.labels` of a row is put back as it is).
    pub labels: Value,
    /// Stored custom field values of the project's live fields, by field id (sorted keys; unset = absent).
    pub fields: BTreeMap<String, Value>,
    pub subtasks: BTreeMap<String, SubtaskState>,
    pub unknown: BTreeSet<String>,
}

/// The project's tasks (deleted and archived ones included) with their subtasks, by id.
pub type BoardState = BTreeMap<String, TaskState>;

/// One activity row as the undo needs it (`type` as stored: unknown types are skipped).
#[derive(Debug, Clone, PartialEq)]
pub struct UndoRow {
    pub r#type: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub payload: Value,
}

/// Activity types that change tracked task / subtask state; the undo skips every other type.
pub const UNDO_TYPES: [&str; 19] = [
    "task.created",
    "task.updated",
    "task.status_changed",
    "task.deleted",
    "task.restored",
    "task.claimed",
    "task.released",
    "task.archived",
    "task.unarchived",
    "task.dependencies_changed",
    "links.changed",
    "subtask.created",
    "subtask.updated",
    "subtask.status_changed",
    "subtask.deleted",
    "subtask.restored",
    "milestone.deleted",
    "label.deleted",
    "field.updated",
];

/// Fields a `task.updated` / `subtask.updated` row may carry in `before` (`labels` = the label ids, sorted). Not
/// tracked (planning metadata, CONTRACT "Time travel"): `estimate` and `sprintId`; their rows are skipped.
pub const UPDATED_TASK_FIELDS: [&str; 8] = [
    "title",
    "description",
    "notes",
    "assignedAgentId",
    "milestoneId",
    "position",
    "priority",
    "labels",
];
pub const UPDATED_SUBTASK_FIELDS: [&str; 3] = ["title", "notes", "position"];

// ---------------------------------------------------------------------------
// JS helpers
// ---------------------------------------------------------------------------

/// `[...new Set(ids)].sort()`.
pub fn sorted(ids: impl IntoIterator<Item = String>) -> Vec<String> {
    let set: BTreeSet<String> = ids.into_iter().collect();
    set.into_iter().collect()
}

/// `isRecord`: a JSON object.
fn record(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

/// `strings`: the string items of an array (anything else: none).
pub fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn str_array(items: &[String]) -> Value {
    Value::Array(items.iter().cloned().map(Value::String).collect())
}

fn has_own(m: Option<&Map<String, Value>>, k: &str) -> bool {
    m.is_some_and(|m| m.contains_key(k))
}

/// `isFieldValue`: string, number, boolean or an array of strings.
fn is_field_value(v: &Value) -> bool {
    match v {
        Value::String(_) | Value::Number(_) | Value::Bool(_) => true,
        Value::Array(a) => a.iter().all(Value::is_string),
        _ => false,
    }
}

/// JS `===` of two JSON values (arrays / objects never equal: they are references).
fn strict_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(_) | Value::Object(_), _) | (_, Value::Array(_) | Value::Object(_)) => false,
        _ => a == b,
    }
}

/// Equality of tracked values: arrays element-wise, records (`fields`) key by key with their values compared like that.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| strict_eq(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => strict_eq(a, b),
    }
}

/// JS `Number(v)` of a position.
fn js_num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse().unwrap_or(f64::NAN)
            }
        }
        Value::Array(a) if a.is_empty() => 0.0,
        _ => f64::NAN,
    }
}

/// Project order: position, then creation, then id (`a.position - b.position || localeCompare ...`).
fn by_order(a: (&Value, &str, &str), b: (&Value, &str, &str)) -> Ordering {
    // A NaN difference falls through to the creation time like JS; NaN positions count as 0 so the order stays total.
    let num = |v: &Value| Some(js_num(v)).filter(|n| !n.is_nan()).unwrap_or(0.0);
    num(a.0)
        .partial_cmp(&num(b.0))
        .unwrap_or(Ordering::Equal)
        .then_with(|| locale_compare(a.1, b.1))
        .then_with(|| locale_compare(a.2, b.2))
}

fn task_order(a: &TaskState, b: &TaskState) -> Ordering {
    by_order(
        (&a.position, &a.created_at, &a.id),
        (&b.position, &b.created_at, &b.id),
    )
}

fn sub_order(a: &SubtaskState, b: &SubtaskState) -> Ordering {
    by_order(
        (&a.position, &a.created_at, &a.id),
        (&b.position, &b.created_at, &b.id),
    )
}

/// A title as text (`String(v)` for odd stored values; null / missing = "").
fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => stringify(other),
    }
}

// ---------------------------------------------------------------------------
// Rows the undo writes
// ---------------------------------------------------------------------------

/// What the undo helpers need of a task or a subtask.
trait Row {
    fn unknown(&mut self) -> &mut BTreeSet<String>;
    /// Sets an `UPDATED_*_FIELDS` field from `before`.
    fn set(&mut self, field: &str, v: Value);
    fn position_mut(&mut self) -> &mut Value;
    /// A link list (`files`, `commits`, and `prs` on a task only).
    fn list(&mut self, key: &str) -> Option<&mut Vec<String>>;
    fn has_prs(&self) -> bool;
}

impl Row for TaskState {
    fn unknown(&mut self) -> &mut BTreeSet<String> {
        &mut self.unknown
    }
    fn set(&mut self, field: &str, v: Value) {
        match field {
            "title" => self.title = v,
            "description" => self.description = v,
            "notes" => self.notes = v,
            "assignedAgentId" => self.assigned_agent_id = v,
            "milestoneId" => self.milestone_id = v,
            "position" => self.position = v,
            "priority" => self.priority = v,
            "labels" => self.labels = v,
            _ => {}
        }
    }
    fn position_mut(&mut self) -> &mut Value {
        &mut self.position
    }
    fn list(&mut self, key: &str) -> Option<&mut Vec<String>> {
        match key {
            "files" => Some(&mut self.files),
            "commits" => Some(&mut self.commits),
            "prs" => Some(&mut self.prs),
            _ => None,
        }
    }
    fn has_prs(&self) -> bool {
        true
    }
}

impl Row for SubtaskState {
    fn unknown(&mut self) -> &mut BTreeSet<String> {
        &mut self.unknown
    }
    fn set(&mut self, field: &str, v: Value) {
        match field {
            "title" => self.title = v,
            "notes" => self.notes = v,
            "position" => self.position = v,
            _ => {}
        }
    }
    fn position_mut(&mut self) -> &mut Value {
        &mut self.position
    }
    fn list(&mut self, key: &str) -> Option<&mut Vec<String>> {
        match key {
            "files" => Some(&mut self.files),
            "commits" => Some(&mut self.commits),
            _ => None,
        }
    }
    fn has_prs(&self) -> bool {
        false
    }
}

impl TaskState {
    /// A tracked field (`TIME_TRAVEL_TASK_FIELDS`) as JSON.
    pub fn get(&self, field: &str) -> Value {
        match field {
            "title" => self.title.clone(),
            "description" => self.description.clone(),
            "status" => Value::String(self.status.clone()),
            "assignedAgentId" => self.assigned_agent_id.clone(),
            "notes" => self.notes.clone(),
            "position" => self.position.clone(),
            "milestoneId" => self.milestone_id.clone(),
            "archived" => Value::Bool(self.archived),
            "deleted" => Value::Bool(self.deleted),
            "files" => str_array(&self.files),
            "commits" => str_array(&self.commits),
            "prs" => str_array(&self.prs),
            "blockedBy" => str_array(&self.blocked_by),
            "priority" => self.priority.clone(),
            "labels" => self.labels.clone(),
            "fields" => Value::Object(self.fields.clone().into_iter().collect()),
            _ => Value::Null,
        }
    }

    /// The label ids (the string items of `labels`).
    pub fn label_ids(&self) -> Vec<String> {
        strings(Some(&self.labels))
    }
}

impl SubtaskState {
    /// A tracked field (`TIME_TRAVEL_SUBTASK_FIELDS`) as JSON.
    pub fn get(&self, field: &str) -> Value {
        match field {
            "title" => self.title.clone(),
            "status" => Value::String(self.status.clone()),
            "notes" => self.notes.clone(),
            "position" => self.position.clone(),
            "deleted" => Value::Bool(self.deleted),
            "files" => str_array(&self.files),
            "commits" => str_array(&self.commits),
            _ => Value::Null,
        }
    }
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/// Sets `field` from `before` when it carries it (clearing the unknown mark), else marks the field unknown.
fn undo_field<T: Row>(target: &mut T, field: &str, before: Option<&Map<String, Value>>) {
    match before.and_then(|b| b.get(field)) {
        Some(v) => {
            target.set(field, v.clone());
            target.unknown().remove(field);
        }
        None => {
            target.unknown().insert(field.to_string());
        }
    }
}

/// Undoes a move: `positions` (old position per renumbered row); a legacy move without it makes every position unknown.
fn undo_positions<T: Row>(rows: &mut BTreeMap<String, T>, payload: &Value) {
    let Some(positions) = record(payload.get("positions")) else {
        for row in rows.values_mut() {
            row.unknown().insert("position".into());
        }
        return;
    };
    for (id, pos) in positions {
        if let Some(row) = rows.get_mut(id)
            && pos.is_number()
        {
            *row.position_mut() = pos.clone();
            row.unknown().remove("position");
        }
    }
}

/// Undoes the sibling positions of a move whose moved row is gone (purged); a legacy one makes them unknown.
fn undo_orphan_move<T: Row>(rows: &mut BTreeMap<String, T>, payload: &Value) {
    // A PATCH of `position` (`before.position`, no `positions`) moved only the purged row itself.
    let patched =
        has_own(record(payload.get("before")), "position") && payload.get("positions").is_none();
    let is_move = payload.get("positions").is_some()
        || payload.get("position").is_some()
        || strings(payload.get("changed"))
            .iter()
            .any(|c| c == "position");
    if is_move && !patched {
        undo_positions(rows, payload);
    }
}

/// Undoes a `links.changed` row, list by list: `before` when it carries the list (`files` / `commits` always; `prs`
/// only when the row changed the task's PRs), else the set difference of `added` / `removed` (legacy rows; a removal
/// loses the order). Subtasks have no `prs`.
fn undo_links<T: Row>(target: &mut T, payload: &Value) {
    let before = record(payload.get("before"));
    let added = record(payload.get("added"));
    let removed = record(payload.get("removed"));
    let keys: &[&str] = if target.has_prs() {
        &["files", "commits", "prs"]
    } else {
        &["files", "commits"]
    };
    for key in keys {
        if let Some(v) = before.and_then(|b| b.get(*key)) {
            let list = strings(Some(v));
            if let Some(l) = target.list(key) {
                *l = list;
            }
            target.unknown().remove(*key);
            continue;
        }
        let gone = strings(removed.and_then(|r| r.get(*key)));
        let fresh = strings(added.and_then(|a| a.get(*key)));
        if let Some(l) = target.list(key) {
            let mut next: Vec<String> = l.iter().filter(|x| !fresh.contains(x)).cloned().collect();
            next.extend(gone.iter().cloned());
            *l = next;
        }
        if !gone.is_empty() {
            target.unknown().insert((*key).to_string());
        }
    }
}

/// Text of a note version by id (`None` when pruned / purged).
pub type NoteBodyLookup<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Undoes a `task.updated` / `subtask.updated` row on `target`. Returns true when the row is a move whose sibling
/// positions (`positions`) the caller must undo on the target's ordering scope (`undo_positions`); that touches only
/// positions, so it may run after the other fields.
fn undo_updated<T: Row>(
    target: &mut T,
    fields: &[&str],
    payload: &Value,
    note_body: NoteBodyLookup,
) -> bool {
    let changed = strings(payload.get("changed"));
    let mut before = record(payload.get("before")).cloned();
    // Replaced non-blank notes are referenced by their note version (notes text is never in the activity log).
    if changed.iter().any(|c| c == "notes")
        && let Some(id) = payload.get("notesVersionId").and_then(Value::as_str)
        && !has_own(before.as_ref(), "notes")
        && let Some(body) = note_body(id)
    {
        before
            .get_or_insert_with(Map::new)
            .insert("notes".into(), Value::String(body));
    }
    let mut siblings = false;
    for field in fields {
        if !changed.iter().any(|c| c == field) {
            continue;
        }
        // A move carries `positions` (siblings included); a PATCH of `position` carries `before.position`.
        if *field == "position" && !has_own(before.as_ref(), "position") {
            siblings = true;
        } else {
            undo_field(target, field, before.as_ref());
        }
    }
    siblings
}

/// Puts a replaced custom field value back on `task` (null / not a value = unset); fields not in `live` are ignored.
fn undo_field_value(
    task: &mut TaskState,
    field_id: &str,
    value: &Value,
    live: Option<&HashSet<String>>,
) {
    if live.is_some_and(|l| !l.contains(field_id)) {
        return;
    }
    let empty_list = value.as_array().is_some_and(Vec::is_empty);
    if is_field_value(value) && !empty_list {
        task.fields.insert(field_id.to_string(), value.clone());
    } else {
        task.fields.remove(field_id);
    }
}

/// Undoes `rows` (newest first) on `state` in place. Rows about tasks / subtasks missing from the state (purged, or
/// detached by `awm purge`) are skipped. Afterwards edges to tasks outside the state are dropped. `note_body` resolves
/// the `notesVersionId` of replaced notes (none: such notes become unknown). `live_field_ids` = the project's live (not
/// archived) custom fields: values of other fields are never put back (`None`: every field counts).
pub fn undo_activity(
    state: &mut BoardState,
    rows: &[UndoRow],
    note_body: NoteBodyLookup,
    live_field_ids: Option<&HashSet<String>>,
) {
    for r in rows {
        let p = &r.payload;
        let t = r.r#type.as_str();
        if t == "field.updated" {
            // An option removal cleared values without a task row: `before.values` holds the replaced value per task.
            let before = record(record(p.get("before")).and_then(|b| b.get("values")));
            let field_id = p.get("fieldId").and_then(Value::as_str);
            if let (Some(values), Some(fid)) = (before, field_id) {
                for (task_id, value) in values {
                    if let Some(task) = state.get_mut(task_id) {
                        undo_field_value(task, fid, value, live_field_ids);
                    }
                }
            } else if field_id.is_none() && !strings(p.get("removedOptions")).is_empty() {
                // Legacy row (no `fieldId`, no undo data): any task may have lost a value.
                for task in state.values_mut() {
                    task.unknown.insert("fields".into());
                }
            }
            continue;
        }
        if t == "milestone.deleted" {
            match (p.get("milestoneId"), p.get("taskIds")) {
                (Some(Value::String(mid)), Some(ids @ Value::Array(_))) => {
                    for id in strings(Some(ids)) {
                        if let Some(task) = state.get_mut(&id) {
                            task.milestone_id = Value::String(mid.clone());
                            task.unknown.remove("milestoneId");
                        }
                    }
                }
                _ => {
                    // Legacy row: any task without a milestone may have lost this one.
                    for task in state.values_mut() {
                        if task.milestone_id.is_null() {
                            task.unknown.insert("milestoneId".into());
                        }
                    }
                }
            }
            continue;
        }
        if t == "label.deleted" {
            match (p.get("labelId"), p.get("taskIds")) {
                (Some(Value::String(lid)), Some(ids @ Value::Array(_))) => {
                    for id in strings(Some(ids)) {
                        if let Some(task) = state.get_mut(&id) {
                            let mut next = task.label_ids();
                            next.push(lid.clone());
                            task.labels = str_array(&sorted(next));
                        }
                    }
                }
                _ => {
                    // Legacy row: any task may have lost this label.
                    for task in state.values_mut() {
                        task.unknown.insert("labels".into());
                    }
                }
            }
            continue;
        }
        let Some(task_id) = r
            .task_id
            .as_ref()
            .filter(|id| state.contains_key(*id))
            .cloned()
        else {
            // A purged task's rows are detached (`taskId` null), but its moves renumbered live siblings too.
            if t == "task.updated" || t == "task.status_changed" {
                undo_orphan_move(state, p);
            }
            continue;
        };
        let task = state.get_mut(&task_id).expect("checked above");
        let sub_id = r
            .subtask_id
            .as_ref()
            .filter(|id| task.subtasks.contains_key(*id))
            .cloned();
        if sub_id.is_none() && t == "subtask.updated" {
            // Same for a purged subtask (`subtaskId` null): its moves renumbered the task's other subtasks.
            undo_orphan_move(&mut task.subtasks, p);
            continue;
        }
        match t {
            "task.created" => {
                state.remove(&task_id);
            }
            "task.status_changed" => {
                if let Some(from) = p.get("from").and_then(Value::as_str) {
                    task.status = from.to_string();
                }
                // A move into another status folds its order change in here.
                if p.get("position").is_some() || p.get("positions").is_some() {
                    undo_positions(state, p);
                }
            }
            "task.updated" => {
                let siblings = undo_updated(task, &UPDATED_TASK_FIELDS, p, note_body);
                if strings(p.get("changed")).iter().any(|c| c == "fields") {
                    // `before.fields` names only the changed fields, so it never makes an unknown value set known.
                    match record(record(p.get("before")).and_then(|b| b.get("fields"))) {
                        Some(before) => {
                            for (fid, value) in before {
                                undo_field_value(task, fid, value, live_field_ids);
                            }
                        }
                        None => {
                            task.unknown.insert("fields".into());
                        }
                    }
                }
                if siblings {
                    undo_positions(state, p);
                }
            }
            "task.claimed" => {
                task.assigned_agent_id = match p.get("previousAgentId") {
                    Some(v @ Value::String(_)) => v.clone(),
                    _ => Value::Null,
                };
                task.unknown.remove("assignedAgentId");
            }
            "task.released" => {
                // Only the assignee can release a task.
                task.assigned_agent_id = r.agent_id.clone().map_or(Value::Null, Value::String);
                task.unknown.remove("assignedAgentId");
            }
            "task.deleted" | "task.restored" => task.deleted = t == "task.restored",
            "task.archived" | "task.unarchived" => task.archived = t == "task.unarchived",
            "task.dependencies_changed" => {
                let added = strings(p.get("added"));
                let mut next: Vec<String> = task
                    .blocked_by
                    .iter()
                    .filter(|id| !added.contains(id))
                    .cloned()
                    .collect();
                next.extend(strings(p.get("removed")));
                task.blocked_by = sorted(next);
            }
            "links.changed" => match p.get("subtaskId") {
                Some(Value::String(sid)) => {
                    if let Some(sub) = task.subtasks.get_mut(sid) {
                        undo_links(sub, p);
                    }
                }
                _ => undo_links(task, p),
            },
            "subtask.created" => {
                if let Some(sid) = &sub_id {
                    task.subtasks.remove(sid);
                }
            }
            "subtask.status_changed" => {
                if let (Some(sid), Some(from)) = (&sub_id, p.get("from").and_then(Value::as_str))
                    && let Some(sub) = task.subtasks.get_mut(sid)
                {
                    sub.status = from.to_string();
                }
            }
            "subtask.updated" => {
                if let Some(sid) = &sub_id {
                    let sub = task.subtasks.get_mut(sid).expect("checked above");
                    if undo_updated(sub, &UPDATED_SUBTASK_FIELDS, p, note_body) {
                        undo_positions(&mut task.subtasks, p);
                    }
                }
            }
            "subtask.deleted" | "subtask.restored" => {
                if let Some(sid) = &sub_id
                    && let Some(sub) = task.subtasks.get_mut(sid)
                {
                    sub.deleted = t == "subtask.restored";
                }
            }
            _ => {}
        }
    }
    let ids: HashSet<String> = state.keys().cloned().collect();
    for task in state.values_mut() {
        task.blocked_by.retain(|id| ids.contains(id));
    }
}

// ---------------------------------------------------------------------------
// Restore plan
// ---------------------------------------------------------------------------

/// A live custom field a restore may write: its type and current option ids.
#[derive(Debug, Clone, PartialEq)]
pub struct LiveField {
    pub field_type: FieldType,
    pub option_ids: HashSet<String>,
}

/// What a restore can point a task at: the project's milestones and labels, the known agents and whether `in_review`
/// exists (the project's review gate, CONTRACT "Review gate").
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RestoreRefs {
    pub milestone_ids: HashSet<String>,
    pub agent_ids: HashSet<String>,
    pub label_ids: HashSet<String>,
    pub review_required: bool,
    /// The project's live custom fields by id. `None`: every value is written as it is (no option check).
    pub fields: Option<HashMap<String, LiveField>>,
}

/// The custom field values a restore can write for a task whose values were `target` and are `current`: values of
/// fields that are not live now stay as they are; a value naming an option deleted since cannot come back (`lost`):
/// a multi_choice value keeps its surviving options (none = unset), a choice field keeps its current value.
fn restorable_fields(
    target: &BTreeMap<String, Value>,
    current: &BTreeMap<String, Value>,
    live: Option<&HashMap<String, LiveField>>,
) -> (BTreeMap<String, Value>, bool) {
    let Some(live) = live else {
        return (target.clone(), false);
    };
    let mut out = BTreeMap::new();
    let mut lost = false;
    for (id, value) in current {
        if !live.contains_key(id) {
            out.insert(id.clone(), value.clone());
        }
    }
    for (id, value) in target {
        let Some(def) = live.get(id) else { continue };
        match (def.field_type, value) {
            (FieldType::Choice, Value::String(o)) if !def.option_ids.contains(o) => {
                lost = true;
                if let Some(c) = current.get(id) {
                    out.insert(id.clone(), c.clone());
                }
            }
            (FieldType::MultiChoice, Value::Array(items)) => {
                let survivors: Vec<Value> = items
                    .iter()
                    .filter(|o| o.as_str().is_some_and(|s| def.option_ids.contains(s)))
                    .cloned()
                    .collect();
                if survivors.len() < items.len() {
                    lost = true;
                }
                if !survivors.is_empty() {
                    out.insert(id.clone(), Value::Array(survivors));
                }
            }
            _ => {
                out.insert(id.clone(), value.clone());
            }
        }
    }
    (out, lost)
}

/// Which entity a restore change writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Task,
    Subtask,
}

/// One entity a restore writes: the fields to set (in `TIME_TRAVEL_*_FIELDS` order), with their target values.
#[derive(Debug, Clone, PartialEq)]
pub struct RestoreChange {
    pub kind: ChangeKind,
    pub id: String,
    /// The subtask's task (subtask changes only).
    pub task_id: Option<String>,
    pub fields: Map<String, Value>,
}

impl RestoreChange {
    fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert(
            "kind".into(),
            json!(match self.kind {
                ChangeKind::Task => "task",
                ChangeKind::Subtask => "subtask",
            }),
        );
        m.insert("id".into(), json!(self.id));
        if let Some(t) = &self.task_id {
            m.insert("taskId".into(), json!(t));
        }
        m.insert("fields".into(), Value::Object(self.fields.clone()));
        Value::Object(m)
    }

    /// The task this change writes (its own id, or the subtask's task).
    pub fn owner_task_id(&self) -> &str {
        self.task_id.as_deref().unwrap_or(&self.id)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RestorePlan {
    pub changes: Vec<RestoreChange>,
    pub tasks: usize,
    pub subtasks: usize,
    pub token: String,
    pub unrecoverable: Vec<TimeTravelUnrecoverable>,
}

/// Fields of `target` that differ from `current` and are not in `skip`, with the target values.
fn diff_fields(
    target: impl Fn(&str) -> Value,
    current: impl Fn(&str) -> Value,
    fields: &[&str],
    skip: &BTreeSet<String>,
) -> Map<String, Value> {
    let mut out = Map::new();
    for f in fields {
        if skip.contains(*f) {
            continue;
        }
        let t = target(f);
        if !same(&t, &current(f)) {
            out.insert((*f).to_string(), t);
        }
    }
    out
}

/// What a restore from `current` back to `target` writes. Tasks / subtasks that did not exist at the moment go to the
/// trash (never hard-deleted); the others get every differing recoverable field back. A field is unrecoverable when
/// the log cannot tell its value at the moment (`unknown`) or that value names something gone (a milestone or an agent
/// deleted since); it is left as it is and listed in `unrecoverable`. A label set naming a label deleted since is
/// written back without it and listed as `labels`; custom field values naming an option deleted since likewise
/// (listed as `fields`). Deterministic, so `token` (a hash of the moment, the writes and the current values they
/// overwrite) changes exactly when the planned writes or the values they replace do.
pub fn plan_restore(
    at: &str,
    target: &BoardState,
    current: &BoardState,
    refs: &RestoreRefs,
) -> RestorePlan {
    let mut changes: Vec<RestoreChange> = Vec::new();
    let mut unrecoverable: Vec<TimeTravelUnrecoverable> = Vec::new();
    let gone = |id: &Value, ids: &HashSet<String>| match id {
        Value::Null => false,
        Value::String(s) => !ids.contains(s),
        _ => true,
    };
    let mut cur_tasks: Vec<&TaskState> = current.values().collect();
    cur_tasks.sort_by(|a, b| task_order(a, b));
    for cur in cur_tasks {
        let Some(tgt) = target.get(&cur.id) else {
            if !cur.deleted {
                changes.push(RestoreChange {
                    kind: ChangeKind::Task,
                    id: cur.id.clone(),
                    task_id: None,
                    fields: deleted_true(),
                });
            }
            continue;
        };
        let mut skip: BTreeSet<String> = tgt.unknown.clone();
        if gone(&tgt.milestone_id, &refs.milestone_ids)
            && !strict_eq(&tgt.milestone_id, &cur.milestone_id)
        {
            skip.insert("milestoneId".into());
        }
        if gone(&tgt.assigned_agent_id, &refs.agent_ids)
            && !strict_eq(&tgt.assigned_agent_id, &cur.assigned_agent_id)
        {
            skip.insert("assignedAgentId".into());
        }
        // A label deleted since cannot come back: the surviving labels of the set are written back, and `labels` is
        // listed as unrecoverable (partly: the deleted ones stay off).
        let tgt_labels = tgt.label_ids();
        let survivors: Vec<String> = tgt_labels
            .iter()
            .filter(|id| refs.label_ids.contains(*id))
            .cloned()
            .collect();
        let lost_label = survivors.len() < tgt_labels.len();
        // `in_review` without the review gate is a status that is gone: the restore never writes it.
        if tgt.status == "in_review" && !refs.review_required && cur.status != "in_review" {
            skip.insert("status".into());
        }
        // Custom field values: an option deleted since cannot come back either (see `restorable_fields`).
        let field_values = (!skip.contains("fields"))
            .then(|| restorable_fields(&tgt.fields, &cur.fields, refs.fields.as_ref()));
        let mut listed: Vec<String> = skip.iter().cloned().collect();
        if lost_label && !skip.contains("labels") {
            listed.push("labels".into());
        }
        if field_values.as_ref().is_some_and(|(_, lost)| *lost) {
            listed.push("fields".into());
        }
        listed.sort();
        if !listed.is_empty() {
            unrecoverable.push(TimeTravelUnrecoverable {
                task_id: cur.id.clone(),
                subtask_id: None,
                title: text(&tgt.title),
                fields: listed,
            });
        }
        let mut writable = tgt.clone();
        if lost_label {
            writable.labels = str_array(&survivors);
        }
        if let Some((values, _)) = field_values {
            writable.fields = values;
        }
        let fields = diff_fields(
            |f| writable.get(f),
            |f| cur.get(f),
            &TIME_TRAVEL_TASK_FIELDS,
            &skip,
        );
        if !fields.is_empty() {
            changes.push(RestoreChange {
                kind: ChangeKind::Task,
                id: cur.id.clone(),
                task_id: None,
                fields,
            });
        }
        let mut cur_subs: Vec<&SubtaskState> = cur.subtasks.values().collect();
        cur_subs.sort_by(|a, b| sub_order(a, b));
        for cur_sub in cur_subs {
            let Some(tgt_sub) = tgt.subtasks.get(&cur_sub.id) else {
                if !cur_sub.deleted {
                    changes.push(RestoreChange {
                        kind: ChangeKind::Subtask,
                        id: cur_sub.id.clone(),
                        task_id: Some(cur.id.clone()),
                        fields: deleted_true(),
                    });
                }
                continue;
            };
            if !tgt_sub.unknown.is_empty() {
                unrecoverable.push(TimeTravelUnrecoverable {
                    task_id: cur.id.clone(),
                    subtask_id: Some(cur_sub.id.clone()),
                    title: text(&tgt_sub.title),
                    fields: tgt_sub.unknown.iter().cloned().collect(),
                });
            }
            let sub_fields = diff_fields(
                |f| tgt_sub.get(f),
                |f| cur_sub.get(f),
                &TIME_TRAVEL_SUBTASK_FIELDS,
                &tgt_sub.unknown,
            );
            if !sub_fields.is_empty() {
                changes.push(RestoreChange {
                    kind: ChangeKind::Subtask,
                    id: cur_sub.id.clone(),
                    task_id: Some(cur.id.clone()),
                    fields: sub_fields,
                });
            }
        }
    }
    // The current values each write replaces: what the user saw (and agreed to lose) in the preview.
    let overwritten: Vec<Value> = changes
        .iter()
        .map(|c| {
            let values = c.fields.keys().map(|f| match c.kind {
                ChangeKind::Task => current[&c.id].get(f),
                ChangeKind::Subtask => current[c.owner_task_id()].subtasks[&c.id].get(f),
            });
            Value::Array(values.collect())
        })
        .collect();
    let hashed = json!({
        "at": at,
        "changes": changes.iter().map(RestoreChange::to_json).collect::<Vec<_>>(),
        "overwritten": overwritten,
    });
    let digest = Sha256::digest(stringify(&hashed).as_bytes());
    let token: String = digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()[..32]
        .to_string();
    let tasks = changes
        .iter()
        .filter(|c| c.kind == ChangeKind::Task)
        .count();
    RestorePlan {
        subtasks: changes.len() - tasks,
        tasks,
        changes,
        token,
        unrecoverable,
    }
}

fn deleted_true() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("deleted".into(), Value::Bool(true));
    m
}

/// The summary of `plan` that a `project.restored` row carries next to `at` and `backupPath` (and its webhook `data`):
/// counts per kind (trashed / restored from the trash / fields written back) and the written tasks (a task change or a
/// subtask change of it), plan order, titles as the restore leaves them, at most RESTORE_AFFECTED_TASKS_MAX. Keys in
/// the Node order: `changes, tasks, subtasks, counts, affectedTasks, affectedTasksTotal`.
pub fn restore_summary(plan: &RestorePlan, current: &BoardState) -> Map<String, Value> {
    let mut counts = [[0u64; 3]; 2]; // [tasks|subtasks][trashed, restored, updated]
    let mut titles: Vec<(String, Value)> = Vec::new();
    for c in &plan.changes {
        let kind = match c.fields.get("deleted") {
            Some(Value::Bool(true)) => 0,
            Some(Value::Bool(false)) => 1,
            _ => 2,
        };
        counts[usize::from(c.kind == ChangeKind::Subtask)][kind] += 1;
        let task_id = c.owner_task_id().to_string();
        let title = match (c.kind, c.fields.get("title")) {
            (ChangeKind::Task, Some(t @ Value::String(_))) => t.clone(),
            _ => titles
                .iter()
                .find(|(id, _)| *id == task_id)
                .map(|(_, t)| t.clone())
                .unwrap_or_else(|| current[&task_id].title.clone()),
        };
        match titles.iter_mut().find(|(id, _)| *id == task_id) {
            Some(slot) => slot.1 = title,
            None => titles.push((task_id, title)),
        }
    }
    let kind_counts = |c: [u64; 3]| json!({"trashed": c[0], "restored": c[1], "updated": c[2]});
    let affected: Vec<Value> = titles
        .iter()
        .map(|(id, title)| json!({"id": id, "title": title}))
        .collect();
    let mut out = Map::new();
    out.insert("changes".into(), json!(plan.changes.len()));
    out.insert("tasks".into(), json!(plan.tasks));
    out.insert("subtasks".into(), json!(plan.subtasks));
    out.insert(
        "counts".into(),
        json!({"tasks": kind_counts(counts[0]), "subtasks": kind_counts(counts[1])}),
    );
    out.insert(
        "affectedTasks".into(),
        Value::Array(
            affected
                .iter()
                .take(RESTORE_AFFECTED_TASKS_MAX)
                .cloned()
                .collect(),
        ),
    );
    out.insert("affectedTasksTotal".into(), json!(affected.len()));
    out
}

// ---------------------------------------------------------------------------
// Preview board
// ---------------------------------------------------------------------------

/// True when a subtask differs between `target` and `current` (added, removed or a known field changed).
fn subtasks_differ(target: &TaskState, current: &TaskState) -> bool {
    for s in target.subtasks.values() {
        match current.subtasks.get(&s.id) {
            None => {
                if !s.deleted {
                    return true;
                }
            }
            Some(c) => {
                if TIME_TRAVEL_SUBTASK_FIELDS
                    .iter()
                    .any(|f| !s.unknown.contains(*f) && !same(&s.get(f), &c.get(f)))
                {
                    return true;
                }
            }
        }
    }
    current
        .subtasks
        .values()
        .any(|c| !c.deleted && !target.subtasks.contains_key(&c.id))
}

fn position_i64(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_f64().map(|f| f as i64))
        .unwrap_or(0)
}

fn opt_str(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

/// The board of `target` (live tasks, project order) against `current`, and the tasks added since. `project_labels` =
/// the project's labels now, sorted by name (labels deleted since are counted in `deletedLabels`).
pub fn board_view(
    target: &BoardState,
    current: &BoardState,
    project_labels: &[TaskLabelRef],
) -> (Vec<TimeTravelTask>, Vec<TimeTravelAddedTask>) {
    let mut live: Vec<&TaskState> = target.values().filter(|t| !t.deleted).collect();
    live.sort_by(|a, b| task_order(a, b));
    let tasks = live
        .into_iter()
        .map(|t| {
            let mut subtask_counts: BTreeMap<String, u64> = BTreeMap::new();
            for s in t.subtasks.values().filter(|s| !s.deleted) {
                *subtask_counts.entry(s.status.clone()).or_default() += 1;
            }
            let mut unknown: Vec<String> = t.unknown.iter().cloned().collect();
            if t.subtasks.values().any(|s| !s.unknown.is_empty()) {
                unknown.push("subtasks".into());
            }
            let ids: BTreeSet<String> = t.label_ids().into_iter().collect();
            let labels: Vec<TaskLabelRef> = project_labels
                .iter()
                .filter(|l| ids.contains(&l.id))
                .cloned()
                .collect();
            let (change, changed_fields) = match current.get(&t.id) {
                Some(cur) if !cur.deleted => {
                    let mut changed: Vec<String> = TIME_TRAVEL_TASK_FIELDS
                        .iter()
                        .filter(|f| !t.unknown.contains(**f) && !same(&t.get(f), &cur.get(f)))
                        .map(|f| (*f).to_string())
                        .collect();
                    if subtasks_differ(t, cur) {
                        changed.push("subtasks".into());
                    }
                    let change = (!changed.is_empty()).then_some(TimeTravelChange::Changed);
                    (change, changed)
                }
                _ => (Some(TimeTravelChange::Removed), vec![]),
            };
            TimeTravelTask {
                id: t.id.clone(),
                title: text(&t.title),
                status: t.status.clone(),
                position: position_i64(&t.position),
                assigned_agent_id: opt_str(&t.assigned_agent_id),
                milestone_id: opt_str(&t.milestone_id),
                archived: t.archived,
                priority: serde_json::from_value::<Priority>(t.priority.clone())
                    .unwrap_or(awm_shared::model_a::DEFAULT_PRIORITY),
                deleted_labels: (ids.len() - labels.len()) as u64,
                labels,
                subtask_counts,
                change,
                changed_fields,
                unknown,
            }
        })
        .collect();
    let mut added: Vec<&TaskState> = current
        .values()
        .filter(|c| !c.deleted && target.get(&c.id).is_none_or(|t| t.deleted))
        .collect();
    added.sort_by(|a, b| task_order(a, b));
    let added = added
        .into_iter()
        .map(|c| TimeTravelAddedTask {
            id: c.id.clone(),
            title: text(&c.title),
            status: c.status.clone(),
        })
        .collect();
    (tasks, added)
}
