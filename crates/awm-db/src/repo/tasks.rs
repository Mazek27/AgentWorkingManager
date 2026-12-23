//! Queries of the `tasks` service (`services/tasks.ts`). `standins` holds the SQL of the stand-ins for services that
//! are not ported yet (labels, milestones, sprints, app types, templates, task queries); their tickets replace it.

use crate::rows::{SubtasksRow, TaskCriteriaRow, TasksRow};
use sqlx::SqliteConnection;

pub mod claim;
pub mod lifecycle;
pub mod standins;
pub mod update;

type R<T> = Result<T, sqlx::Error>;

/// `(id, key, title, status)` of a task (`TaskRef`); `key` is NULL while the project or the task has none.
pub type RefRow = (String, Option<String>, String, String);

/// The task key of the outer `tasks t` row (`taskKeySql`): the project's key + `-` + the task's number.
macro_rules! key_sql {
    () => {
        "(SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number"
    };
}

/// The task's status (trashed rows included); `None` for a missing row (`taskStatusOf`, `services/task-events.ts`).
pub async fn status_of(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT status FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The full row (trashed rows included).
pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<TasksRow>> {
    sqlx::query_as("SELECT * FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `Some(deleted_at)` of an existing row, `None` for a missing one.
pub async fn deleted_at_of(conn: &mut SqliteConnection, id: &str) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The task whose key is `project_key`-`number` (trashed rows included).
pub async fn id_by_key(
    conn: &mut SqliteConnection,
    project_key: &str,
    number: i64,
) -> R<Option<String>> {
    // -- dialect: sqlite (COLLATE NOCASE)
    sqlx::query_scalar(
        "SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id \
         WHERE p.key = ? COLLATE NOCASE AND t.number = ?",
    )
    .bind(project_key)
    .bind(number)
    .fetch_optional(conn)
    .await
}

/// Live prerequisite ids of the task (edges to trashed tasks are hidden).
pub async fn live_prerequisite_ids(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT d.depends_on_task_id FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_task_id \
         WHERE d.task_id = ? AND t.deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Every dependency edge `(task, prerequisite)` of the project's tasks (trashed ones too).
pub async fn project_edges(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT d.task_id, d.depends_on_task_id FROM task_dependencies d JOIN tasks t ON t.id = d.task_id \
         WHERE t.project_id = ?",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn delete_dependency(
    conn: &mut SqliteConnection,
    task_id: &str,
    depends_on: &str,
) -> R<()> {
    sqlx::query("DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?")
        .bind(task_id)
        .bind(depends_on)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn insert_dependency(
    conn: &mut SqliteConnection,
    task_id: &str,
    depends_on: &str,
    at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
    )
    .bind(task_id)
    .bind(depends_on)
    .bind(at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_updated_at(conn: &mut SqliteConnection, id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_parent(conn: &mut SqliteConnection, id: &str, parent_id: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET parent_id = ? WHERE id = ?")
        .bind(parent_id)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Ids of the tasks waiting on `task_id`.
pub async fn dependent_ids(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

/// `Some(parent_id)` of an existing row (trashed included), `None` for a missing one.
pub async fn raw_parent_of(conn: &mut SqliteConnection, id: &str) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT parent_id FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Ids of the direct children of `parent_id` (trashed included).
pub async fn child_ids(conn: &mut SqliteConnection, parent_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM tasks WHERE parent_id = ?")
        .bind(parent_id)
        .fetch_all(conn)
        .await
}

/// The project's highest task position (0 when none; trashed and archived tasks count).
pub async fn max_position(conn: &mut SqliteConnection, project_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(position), 0) FROM tasks WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(conn)
        .await
}

/// The project's highest task number (0 when none).
pub async fn max_number(conn: &mut SqliteConnection, project_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COALESCE(MAX(number), 0) FROM tasks WHERE project_id = ? AND number IS NOT NULL",
    )
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// `next_task_number = max(next_task_number, in_use + 1) + 1`; returns the new value (`None` for an unknown project).
pub async fn bump_next_task_number(
    conn: &mut SqliteConnection,
    project_id: &str,
    in_use: i64,
) -> R<Option<i64>> {
    // -- dialect: sqlite (two-argument scalar max(); PostgreSQL: GREATEST)
    sqlx::query_scalar(
        "UPDATE projects SET next_task_number = max(next_task_number, ?) + 1 WHERE id = ? RETURNING next_task_number",
    )
    .bind(in_use + 1)
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &TasksRow) -> R<()> {
    sqlx::query(
        "INSERT INTO tasks (id, project_id, title, description, status, assigned_agent_id, notes, position, created_at, \
         updated_at, summary, files, commits, dod_check, archived_at, external_ref, deleted_at, milestone_id, priority, \
         prs, estimate, parent_id, number, due_date, sprint_id, gate_check, budget_usd, app_type_id, owner_action) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.title)
    .bind(&r.description)
    .bind(&r.status)
    .bind(&r.assigned_agent_id)
    .bind(&r.notes)
    .bind(r.position)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.summary)
    .bind(&r.files)
    .bind(&r.commits)
    .bind(&r.dod_check)
    .bind(&r.archived_at)
    .bind(&r.external_ref)
    .bind(&r.deleted_at)
    .bind(&r.milestone_id)
    .bind(&r.priority)
    .bind(&r.prs)
    .bind(&r.estimate)
    .bind(&r.parent_id)
    .bind(r.number)
    .bind(&r.due_date)
    .bind(&r.sprint_id)
    .bind(&r.gate_check)
    .bind(r.budget_usd)
    .bind(&r.app_type_id)
    .bind(r.owner_action)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert_task_label(
    conn: &mut SqliteConnection,
    task_id: &str,
    label_id: &str,
    at: &str,
) -> R<()> {
    sqlx::query("INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, ?, ?)")
        .bind(task_id)
        .bind(label_id)
        .bind(at)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn insert_subtask(conn: &mut SqliteConnection, r: &SubtasksRow) -> R<()> {
    sqlx::query(
        "INSERT INTO subtasks (id, task_id, title, status, notes, position, created_at, updated_at, files, commits, \
         deleted_at, effort, estimate, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.title)
    .bind(&r.status)
    .bind(&r.notes)
    .bind(r.position)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.files)
    .bind(&r.commits)
    .bind(&r.deleted_at)
    .bind(&r.effort)
    .bind(&r.estimate)
    .bind(&r.model)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert_criterion(conn: &mut SqliteConnection, r: &TaskCriteriaRow) -> R<()> {
    sqlx::query(
        "INSERT INTO task_criteria (id, task_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.text)
    .bind(r.done)
    .bind(r.position)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Live direct children that are not done, board order (`openChildren`).
pub async fn open_children(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RefRow>> {
    sqlx::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        ", t.title, t.status FROM tasks t WHERE t.parent_id = ? AND t.deleted_at IS NULL AND t.status <> 'done' \
         ORDER BY t.position, t.created_at, t.id"
    ))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Live direct children (archived included), board order (`childrenOf`).
pub async fn children(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RefRow>> {
    sqlx::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        ", t.title, t.status FROM tasks t WHERE t.parent_id = ? AND t.deleted_at IS NULL \
         ORDER BY t.position, t.created_at, t.id"
    ))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Open (todo / in_progress / blocked) live tasks of every project, newest `updated_at` first:
/// `(id, title, status, project_id, project_name)`.
pub async fn open_refs(
    conn: &mut SqliteConnection,
    limit: i64,
) -> R<Vec<(String, String, String, String, String)>> {
    sqlx::query_as(
        "SELECT t.id, t.title, t.status, t.project_id, p.name FROM tasks t JOIN projects p ON t.project_id = p.id \
         WHERE t.status IN ('todo', 'in_progress', 'blocked') AND t.deleted_at IS NULL \
         ORDER BY t.updated_at DESC, t.id LIMIT ?",
    )
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Live prerequisites (insertion order) of `task_id`; `only_unmet`: those not done (`unmetDependencies`).
pub async fn prerequisites(
    conn: &mut SqliteConnection,
    task_id: &str,
    only_unmet: bool,
) -> R<Vec<RefRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    let sql = if only_unmet {
        concat!(
            "SELECT t.id, ",
            key_sql!(),
            ", t.title, t.status FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_task_id \
             WHERE d.task_id = ? AND t.status <> 'done' AND t.deleted_at IS NULL ORDER BY d.created_at, d.rowid"
        )
    } else {
        concat!(
            "SELECT t.id, ",
            key_sql!(),
            ", t.title, t.status FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_task_id \
             WHERE d.task_id = ? AND t.deleted_at IS NULL ORDER BY d.created_at, d.rowid"
        )
    };
    sqlx::query_as(sql).bind(task_id).fetch_all(conn).await
}

/// Live dependents of `task_id`, board order (`TaskDetail.blocks`).
pub async fn dependents(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RefRow>> {
    sqlx::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        ", t.title, t.status FROM task_dependencies d JOIN tasks t ON t.id = d.task_id \
         WHERE d.depends_on_task_id = ? AND t.deleted_at IS NULL ORDER BY t.position, t.created_at, t.id"
    ))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// `(id, title, status, parent_id, deleted_at)` of one row (the ancestor walk).
pub async fn ancestor_row(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, String, String, Option<String>, Option<String>)>> {
    sqlx::query_as("SELECT id, title, status, parent_id, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Live subtasks of a task, board order (`subtasksOf`).
pub async fn subtasks_of(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<SubtasksRow>> {
    sqlx::query_as(
        "SELECT * FROM subtasks WHERE task_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// When a subtask of the task was last written, by its `subtask.*` activity (`recordedAt` of a replayed row). Unlike
/// the rows' `updated_at` it also covers pruned subtasks and replayed writes, which are dated in the past.
pub async fn subtasks_written_at(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    // -- dialect: sqlite (json_extract of the payload)
    sqlx::query_scalar(
        "SELECT max(coalesce(json_extract(payload, '$.recordedAt'), created_at)) FROM activity \
         WHERE task_id = ? AND type LIKE 'subtask.%'",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// The task's acceptance criteria in checklist order (`criteriaOf`).
pub async fn criteria_of(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<TaskCriteriaRow>> {
    sqlx::query_as(
        "SELECT * FROM task_criteria WHERE task_id = ? ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Number of `task.auto_resumed` activity rows of the task.
pub async fn auto_resume_attempts(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM activity WHERE task_id = ? AND type = 'task.auto_resumed'",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// Live, not archived tasks per status (`projectCounts`).
pub async fn status_counts(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT status, COUNT(*) FROM tasks WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL \
         GROUP BY status",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(trashed tasks, trashed subtasks of live tasks, archived live tasks)` of the project.
pub async fn trash_and_archived_counts(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<(i64, i64, i64)> {
    sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM tasks WHERE project_id = ?1 AND deleted_at IS NOT NULL), \
         (SELECT COUNT(*) FROM subtasks s JOIN tasks t ON t.id = s.task_id \
           WHERE t.project_id = ?1 AND t.deleted_at IS NULL AND s.deleted_at IS NOT NULL), \
         (SELECT COUNT(*) FROM tasks WHERE project_id = ?1 AND archived_at IS NOT NULL AND deleted_at IS NULL)",
    )
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// A row of the task index (`taskIndexOf`): `(id, key, title, status, archived_at, priority, assigned_agent_id,
/// parent_id, milestone_id, sprint_id, orphaned, needs_input)`.
pub type IndexRow = (
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
    bool,
);

/// SQL of `index_rows` (binds: project id, include_archived).
pub const INDEX_ROWS_SQL: &str = concat!(
    "SELECT t.id, ",
    key_sql!(),
    " AS key, t.title, t.status, t.archived_at, t.priority, t.assigned_agent_id, lp.id AS parent_id, \
     t.milestone_id, t.sprint_id, \
     (t.status NOT IN ('done', 'in_review') AND EXISTS (SELECT 1 FROM agents a \
       WHERE a.id = t.assigned_agent_id AND a.stale_at IS NOT NULL)) AS orphaned, \
     EXISTS (SELECT 1 FROM questions q WHERE q.task_id = t.id AND q.status = 'open') AS needs_input \
     FROM tasks t LEFT JOIN tasks lp ON lp.id = t.parent_id AND lp.deleted_at IS NULL \
     WHERE t.project_id = ? AND t.deleted_at IS NULL AND (? OR t.archived_at IS NULL) \
     ORDER BY t.position, t.created_at, t.id"
);

/// The project's live tasks (archived ones with `include_archived`) for the index, board order; `parent_id` is the
/// effective (live) parent.
pub async fn index_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    include_archived: bool,
) -> R<Vec<IndexRow>> {
    sqlx::query_as(INDEX_ROWS_SQL)
        .bind(project_id)
        .bind(include_archived)
        .fetch_all(conn)
        .await
}

/// SQL of `index_label_ids` (binds: project id, include_archived).
pub const INDEX_LABEL_IDS_SQL: &str = "SELECT tl.task_id, l.id FROM task_labels tl JOIN tasks t ON t.id = tl.task_id \
     JOIN labels l ON l.id = tl.label_id \
     WHERE t.project_id = ? AND t.deleted_at IS NULL AND (? OR t.archived_at IS NULL) ORDER BY l.name, l.id";

/// `(task_id, label_id)` of the project's live tasks (archived ones with `include_archived`), labels by name.
pub async fn index_label_ids(
    conn: &mut SqliteConnection,
    project_id: &str,
    include_archived: bool,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(INDEX_LABEL_IDS_SQL)
        .bind(project_id)
        .bind(include_archived)
        .fetch_all(conn)
        .await
}

/// Insert of an imported note entry (`ImportExtras.noteEntries`).
pub async fn insert_note_entry(
    conn: &mut SqliteConnection,
    r: &crate::rows::NoteEntriesRow,
) -> R<()> {
    sqlx::query(
        "INSERT INTO note_entries (id, task_id, subtask_id, body, agent_id, agent_name, created_at, user_id, user_name) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.body)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.created_at)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Insert of an imported task document, version 1 (`ImportExtras.documents`).
pub async fn insert_document(
    conn: &mut SqliteConnection,
    r: &crate::rows::TaskDocumentsRow,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_documents (id, project_id, task_id, subtask_id, name, content, size, version, agent_id, \
         agent_name, created_at, updated_at, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.name)
    .bind(&r.content)
    .bind(r.size)
    .bind(r.version)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(root_path, root_paths JSON)` of a project (`rootPathOf`).
pub async fn project_roots(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Option<(Option<String>, String)>> {
    sqlx::query_as("SELECT root_path, root_paths FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}
