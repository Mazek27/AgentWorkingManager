//! File overlaps between open tasks (`services/overlap.ts`, AWM-578 / AWM-586): which other open tasks of a project
//! link the same files. `find_file_overlaps`, `current_overlap_warnings` and `overlap_refs_for` are read-only;
//! [`OverlapService::warn_file_overlaps`] writes the warning notes and activity rows (call it inside `ctx.mutate`).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::Actor;
use super::note_entries::NoteEntriesService;
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use awm_db::Tx;
use awm_db::repo::overlap as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::task_key::format_task_key;
use awm_shared::model_a::{ActivityType, Status, TaskOverlapRef};
use awm_shared::model_b::{OverlapKind, OverlapWarning};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

/// Statuses of "open" tasks that are compared for file overlaps (todo and done never are).
pub const OVERLAP_STATUSES: [&str; 2] = ["in_progress", "in_review"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileOverlap {
    pub other_task_id: String,
    /// `AWM-123`; the task id when the project or the task has no key / number yet.
    pub other_key: String,
    pub other_title: String,
    pub other_status: String,
    /// The shared files, sorted.
    pub files: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct FindFileOverlapsInput {
    pub project_id: String,
    pub task_id: String,
    /// Only these files are checked (e.g. the ones just linked); default: every file of the task.
    pub files: Option<Vec<String>>,
}

/// Decodes a stored `files` JSON array (anything else reads as no files).
fn files_of(json: &str) -> Vec<String> {
    serde_json::from_str(json).unwrap_or_default()
}

/// JS `Array.prototype.sort()` order of strings: UTF-16 code units.
fn js_sorted(set: HashSet<String>) -> Vec<String> {
    let mut v: Vec<String> = set.into_iter().collect();
    v.sort_by_cached_key(|s| s.encode_utf16().collect::<Vec<u16>>());
    v
}

fn key_of(project_key: Option<&str>, number: Option<i64>, id: &str) -> String {
    match (project_key, number) {
        (Some(k), Some(n)) if !k.is_empty() => format_task_key(k, n as u64),
        _ => id.to_string(),
    }
}

fn status_of(s: &str) -> Result<Status, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|e| AwmError::Internal(format!("tasks: bad status {s}: {e}")))
}

/// Open tasks (in_progress / in_review, live, not archived) of the project that share linked files with `task_id`;
/// epics and in_progress tasks without a live assignee are left out ([`repo::OpenTask`] `source`).
/// The files of a task are its own `files` plus those of its live subtasks (stored paths are already normalised, so
/// they are compared exactly). Commit metadata holds no file list, so commits are not a source. Sorted by the other
/// task's number, then id; files sorted. At most four queries regardless of the project size.
pub async fn find_file_overlaps(
    conn: &mut SqliteConnection,
    input: &FindFileOverlapsInput,
) -> Result<Vec<FileOverlap>, AwmError> {
    let (project_id, task_id) = (&input.project_id, &input.task_id);
    let mut mine: HashSet<String> = HashSet::new();
    if let Some(files) = &input.files {
        mine.extend(files.iter().cloned());
    } else {
        if let Some(own) = repo::task_files(conn, task_id).await? {
            mine.extend(files_of(&own));
        }
        for f in repo::live_subtask_files(conn, task_id).await? {
            mine.extend(files_of(&f));
        }
    }
    if mine.is_empty() {
        return Ok(vec![]);
    }
    let open = repo::open_tasks(conn, project_id, Some(task_id)).await?;
    if open.is_empty() {
        return Ok(vec![]);
    }
    let mut sub_files: HashMap<String, Vec<Vec<String>>> = HashMap::new();
    for (tid, files) in repo::open_subtask_files(conn, project_id, Some(task_id)).await? {
        sub_files.entry(tid).or_default().push(files_of(&files));
    }
    let project_key = repo::project_key(conn, project_id).await?;
    let mut out = vec![];
    for (id, number, title, status, files, source) in open {
        if !source {
            continue;
        }
        let mut shared: HashSet<String> = HashSet::new();
        shared.extend(files_of(&files).into_iter().filter(|f| mine.contains(f)));
        for files in sub_files.get(&id).into_iter().flatten() {
            shared.extend(files.iter().filter(|f| mine.contains(*f)).cloned());
        }
        if shared.is_empty() {
            continue;
        }
        out.push(FileOverlap {
            other_key: key_of(project_key.as_deref(), number, &id),
            other_task_id: id,
            other_title: title,
            other_status: status,
            files: js_sorted(shared),
        });
    }
    Ok(out)
}

/// `packages/x.ts also linked by AWM-123 (in_progress)`: the warning message (the note entry prefixes `warn: `).
pub fn overlap_message(files: &[String], key: &str, status: &str) -> String {
    format!("{} also linked by {key} ({status})", files.join(", "))
}

fn warning_of(o: &FileOverlap) -> Result<OverlapWarning, AwmError> {
    Ok(OverlapWarning {
        kind: OverlapKind::FileOverlap,
        other_task_id: o.other_task_id.clone(),
        other_key: o.other_key.clone(),
        other_title: o.other_title.clone(),
        other_status: status_of(&o.other_status)?,
        files: o.files.clone(),
        message: overlap_message(&o.files, &o.other_key, &o.other_status),
    })
}

/// `find_file_overlaps` in the `OverlapWarning` shape (all files of the task); read-only, writes no notes or activity.
pub async fn current_overlap_warnings(
    conn: &mut SqliteConnection,
    task_id: &str,
    project_id: &str,
) -> Result<Vec<OverlapWarning>, AwmError> {
    let input = FindFileOverlapsInput {
        project_id: project_id.to_string(),
        task_id: task_id.to_string(),
        files: None,
    };
    find_file_overlaps(conn, &input)
        .await?
        .iter()
        .map(warning_of)
        .collect()
}

/// A row of a task list for `overlap_refs_for`.
#[derive(Debug, Clone)]
pub struct OverlapRow {
    pub id: String,
    pub project_id: String,
    pub status: String,
}

/// Current file overlaps for list items (AWM-586): per todo or open task among `rows`, the other open
/// (in_progress / in_review) tasks of its project that share a linked file (own files plus live subtasks' files).
/// Read-only; at most four queries per project, regardless of the project size. Tasks without overlaps are absent from
/// the map.
pub async fn overlap_refs_for(
    conn: &mut SqliteConnection,
    rows: &[OverlapRow],
) -> Result<HashMap<String, Vec<TaskOverlapRef>>, AwmError> {
    let mut out = HashMap::new();
    // Project ids in first-seen order, so the queries run in a stable order.
    let mut order: Vec<&str> = vec![];
    let mut wanted: HashMap<&str, Vec<&str>> = HashMap::new();
    for r in rows {
        if r.status != "todo" && !OVERLAP_STATUSES.contains(&r.status.as_str()) {
            continue;
        }
        let ids = wanted.entry(r.project_id.as_str()).or_default();
        if ids.is_empty() {
            order.push(r.project_id.as_str());
        }
        ids.push(r.id.as_str());
    }
    for project_id in order {
        let open = repo::open_tasks(conn, project_id, None).await?;
        if open.is_empty() {
            continue;
        }
        let mut files_by_task: HashMap<&str, HashSet<String>> = open
            .iter()
            .map(|t| (t.0.as_str(), files_of(&t.4).into_iter().collect()))
            .collect();
        for (tid, files) in repo::open_subtask_files(conn, project_id, None).await? {
            if let Some(set) = files_by_task.get_mut(tid.as_str()) {
                set.extend(files_of(&files));
            }
        }
        let mut owners: HashMap<&str, Vec<&str>> = HashMap::new();
        for (id, files) in &files_by_task {
            for f in files {
                owners.entry(f.as_str()).or_default().push(id);
            }
        }
        // Todo rows are compared against the open tasks but never listed as the other side (not in `owners`).
        let others_than_open: Vec<&str> = wanted[project_id]
            .iter()
            .copied()
            .filter(|id| !files_by_task.contains_key(id))
            .collect();
        let todo_files = if others_than_open.is_empty() {
            vec![]
        } else {
            repo::files_of_tasks(conn, &json!(others_than_open).to_string()).await?
        };
        let mut todo_by_task: HashMap<&str, HashSet<String>> = HashMap::new();
        for (tid, files) in &todo_files {
            todo_by_task
                .entry(tid.as_str())
                .or_default()
                .extend(files_of(files));
        }
        let project_key = repo::project_key(conn, project_id).await?;
        for id in &wanted[project_id] {
            let Some(files) = files_by_task.get(id).or_else(|| todo_by_task.get(id)) else {
                continue;
            };
            let others: BTreeSet<&str> = files
                .iter()
                .flat_map(|f| owners.get(f.as_str()).into_iter().flatten().copied())
                .filter(|o| o != id)
                .collect();
            if others.is_empty() {
                continue;
            }
            let refs = open
                .iter()
                .filter(|t| t.5 && others.contains(t.0.as_str()))
                .map(|t| {
                    Ok(TaskOverlapRef {
                        other_task_id: t.0.clone(),
                        other_key: key_of(project_key.as_deref(), t.1, &t.0),
                        other_status: status_of(&t.3)?,
                    })
                })
                .collect::<Result<Vec<_>, AwmError>>()?;
            if !refs.is_empty() {
                out.insert(id.to_string(), refs);
            }
        }
    }
    Ok(out)
}

/// The task a warning is written for.
#[derive(Debug, Clone)]
pub struct OverlapTask {
    pub id: String,
    pub project_id: String,
    pub number: Option<i64>,
    pub status: Status,
}

#[derive(Debug, Clone)]
pub struct WarnFileOverlapsInput {
    pub task: OverlapTask,
    /// Only these files (the ones just linked); default: every file of the task (claim).
    pub files: Option<Vec<String>>,
    pub actor: Actor,
    /// false: only compute the warnings, write nothing (a repeat claim that changes nothing). Node default true.
    pub write: bool,
}

impl WarnFileOverlapsInput {
    pub fn new(task: OverlapTask, actor: Actor) -> Self {
        Self {
            task,
            files: None,
            actor,
            write: true,
        }
    }
}

#[derive(Clone)]
pub struct OverlapService {
    activity: Arc<ActivityService>,
    note_entries: Arc<NoteEntriesService>,
}

impl Service for OverlapService {
    fn build(svc: &Services) -> Self {
        Self {
            activity: svc.get::<ActivityService>(),
            note_entries: svc.get::<NoteEntriesService>(),
        }
    }
}

/// The files already warned about for the unordered pair (a, b): the union of the pair's `task.overlap_warned` rows.
async fn warned_files(
    conn: &mut SqliteConnection,
    a: &str,
    b: &str,
) -> Result<HashSet<String>, AwmError> {
    let mut out = HashSet::new();
    for payload in repo::overlap_warned_payloads(conn, a, b).await? {
        let v: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
        for f in v
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(s) = f.as_str() {
                out.insert(s.to_string());
            }
        }
    }
    Ok(out)
}

impl OverlapService {
    /// File-overlap warnings of `task` against the other open tasks of its project (AWM-578); call inside
    /// `ctx.mutate`. Returns one warning per overlapping task for EVERY current overlap of the checked files, also
    /// those warned before. Writes, per overlapping task, only the files not yet warned for that unordered pair
    /// (dedupe = the union of the `files` of the pair's `task.overlap_warned` rows, so no extra table or migration):
    /// one note entry on EACH of the two tasks (`warn: <files> also linked by <key> (<status>)`, author = the linking
    /// actor, `note.added`) and one `task.overlap_warned {taskId, otherTaskId, otherKey, files}` row on each task,
    /// then `task.changed` for both. Never asks a human, pauses an agent or changes a status; `updatedAt` is left
    /// alone.
    ///
    /// Eligibility: the linking task warns unless it is done (or archived / trashed) or has child tasks (an epic
    /// would be named on the other side). The OTHER side is only an open (in_progress / in_review) task, see
    /// [`find_file_overlaps`].
    pub async fn warn_file_overlaps(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: WarnFileOverlapsInput,
    ) -> Result<Vec<OverlapWarning>, AwmError> {
        let WarnFileOverlapsInput {
            task,
            files,
            actor,
            write,
        } = input;
        if task.status == Status::Done || files.as_ref().is_some_and(Vec::is_empty) {
            return Ok(vec![]);
        }
        match repo::live_state(tx.conn(), &task.id).await? {
            Some((None, None)) => {}
            _ => return Ok(vec![]),
        }
        if repo::has_children(tx.conn(), &task.id).await? {
            return Ok(vec![]);
        }
        let find = FindFileOverlapsInput {
            project_id: task.project_id.clone(),
            task_id: task.id.clone(),
            files,
        };
        let overlaps = find_file_overlaps(tx.conn(), &find).await?;
        if overlaps.is_empty() {
            return Ok(vec![]);
        }
        let project_key = repo::project_key(tx.conn(), &task.project_id).await?;
        let self_key = key_of(project_key.as_deref(), task.number, &task.id);
        let self_status = serde_json::to_value(task.status)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();

        let mut warnings = vec![];
        let mut wrote = false;
        for o in &overlaps {
            warnings.push(warning_of(o)?);
            if !write {
                continue;
            }
            let warned = warned_files(tx.conn(), &task.id, &o.other_task_id).await?;
            let fresh: Vec<String> = o
                .files
                .iter()
                .filter(|f| !warned.contains(*f))
                .cloned()
                .collect();
            if fresh.is_empty() {
                continue;
            }
            // (task written to, the other task, its key, its status)
            let sides = [
                (&task.id, &o.other_task_id, &o.other_key, &o.other_status),
                (&o.other_task_id, &task.id, &self_key, &self_status),
            ];
            for (task_id, other_task_id, other_key, other_status) in sides {
                let text = format!("warn: {}", overlap_message(&fresh, other_key, other_status));
                let entry = self
                    .note_entries
                    .add(tx, task_id, &text, None, &actor, None)
                    .await?;
                self.record(
                    tx,
                    &task.project_id,
                    task_id,
                    &actor,
                    ActivityType::NoteAdded,
                    [
                        ("text", json!(text)),
                        ("subtaskId", Value::Null),
                        ("entryId", json!(entry.id)),
                    ],
                )
                .await?;
                self.record(
                    tx,
                    &task.project_id,
                    task_id,
                    &actor,
                    ActivityType::TaskOverlapWarned,
                    [
                        ("taskId", json!(task_id)),
                        ("otherTaskId", json!(other_task_id)),
                        ("otherKey", json!(other_key)),
                        ("files", json!(fresh)),
                    ],
                )
                .await?;
            }
            emit_task_changed(tx, &task.project_id, &o.other_task_id, None, None).await?;
            wrote = true;
        }
        if wrote {
            emit_task_changed(tx, &task.project_id, &task.id, None, None).await?;
        }
        Ok(warnings)
    }

    async fn record<const N: usize>(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: &str,
        actor: &Actor,
        activity_type: ActivityType,
        payload: [(&str, Value); N],
    ) -> Result<(), AwmError> {
        let payload: Map<String, Value> = payload
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        let mut input = RecordActivityInput::new(project_id, activity_type, payload);
        input.task_id = Some(task_id.to_string());
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
