//! Queries of the `time-travel` service (`services/time-travel.ts`): the board state a reconstruction starts from, the
//! activity rows it undoes, what a restore can point at, and the restore's writes.

use crate::rows::{AgentsRow, CustomFieldsRow, SubtasksRow, TasksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// One value bound into a dynamic `SET` (the column names come from the constants below, never from input).
#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
    Null,
    Text(String),
    Int(i64),
    Real(f64),
}

/// Columns `update_task` may set.
const TASK_COLUMNS: &[&str] = &[
    "deleted_at",
    "status",
    "dod_check",
    "title",
    "description",
    "notes",
    "assigned_agent_id",
    "milestone_id",
    "position",
    "priority",
    "files",
    "commits",
    "prs",
    "archived_at",
];
/// Columns `update_subtask` may set.
const SUBTASK_COLUMNS: &[&str] = &[
    "deleted_at",
    "status",
    "title",
    "notes",
    "position",
    "files",
    "commits",
];

// --- the board state (`loadBoardState`)

/// The project's tasks, trashed and archived ones included.
pub async fn project_tasks(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<TasksRow>> {
    sqlx::query_as("SELECT * FROM tasks WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The subtasks of the project's tasks.
pub async fn project_subtasks(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<SubtasksRow>> {
    sqlx::query_as(
        "SELECT s.* FROM subtasks s INNER JOIN tasks t ON t.id = s.task_id WHERE t.project_id = ?",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(task_id, depends_on_task_id)` of the project's tasks.
pub async fn project_edges(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT d.task_id, d.depends_on_task_id FROM task_dependencies d INNER JOIN tasks t ON t.id = d.task_id \
         WHERE t.project_id = ?",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(task_id, label_id)` of the project's tasks.
pub async fn project_task_labels(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT l.task_id, l.label_id FROM task_labels l INNER JOIN tasks t ON t.id = l.task_id WHERE t.project_id = ?",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// A stored value of a live (not archived) field: `(task_id, field_id, type, value_text, value_num, value_json)`.
pub type LiveValueRow = (
    String,
    String,
    String,
    Option<String>,
    Option<f64>,
    Option<String>,
);

/// Values of the project's live (not archived) fields.
pub async fn live_field_values(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<LiveValueRow>> {
    sqlx::query_as(
        "SELECT v.task_id, v.field_id, f.type, v.value_text, v.value_num, v.value_json FROM task_field_values v \
         INNER JOIN tasks t ON t.id = v.task_id INNER JOIN custom_fields f ON f.id = v.field_id \
         WHERE t.project_id = ? AND f.archived_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// The project's live (not archived) fields in position order (`fields.liveOf`).
pub async fn live_fields(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<CustomFieldsRow>> {
    sqlx::query_as(
        "SELECT * FROM custom_fields WHERE project_id = ? AND archived_at IS NULL ORDER BY position, id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// One activity row as the undo needs it: `(type, task_id, subtask_id, agent_id, payload)`.
pub type UndoRowCols = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
);

/// The project's rows of the undo types (`UNDO_TYPES`) dated after `earliest` whose write time (`recordedAt` of a
/// replayed row, else `created_at`) is after `at`, newest first by insertion.
pub async fn rows_after(
    conn: &mut SqliteConnection,
    project_id: &str,
    earliest: &str,
    at: &str,
) -> R<Vec<UndoRowCols>> {
    // -- dialect: sqlite (json_extract of the payload; rowid = insertion order)
    sqlx::query_as(
        "SELECT type, task_id, subtask_id, agent_id, payload FROM activity \
         WHERE project_id = ? AND created_at > ? AND coalesce(json_extract(payload, '$.recordedAt'), created_at) > ? \
         AND type IN ('task.created', 'task.updated', 'task.status_changed', 'task.deleted', 'task.restored', \
         'task.claimed', 'task.released', 'task.archived', 'task.unarchived', 'task.dependencies_changed', \
         'links.changed', 'subtask.created', 'subtask.updated', 'subtask.status_changed', 'subtask.deleted', \
         'subtask.restored', 'milestone.deleted', 'label.deleted', 'field.updated') \
         ORDER BY rowid DESC",
    )
    .bind(project_id)
    .bind(earliest)
    .bind(at)
    .fetch_all(conn)
    .await
}

/// Text of note version `id` (`None` when pruned / purged).
pub async fn note_body(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT body FROM note_versions WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

// --- what a restore can point at

pub async fn milestone_ids(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM milestones WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Every agent id (any project, removed ones included).
pub async fn agent_ids(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM agents")
        .fetch_all(conn)
        .await
}

pub async fn label_ids(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM labels WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(id, name, color)` of the project's labels by name, then id.
pub async fn project_labels(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as("SELECT id, name, color FROM labels WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The agents of `ids_json` (a JSON array of ids).
pub async fn agents_in(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<AgentsRow>> {
    // -- dialect: sqlite (json_each binds the id list)
    sqlx::query_as("SELECT * FROM agents WHERE id IN (SELECT value FROM json_each(?))")
        .bind(ids_json)
        .fetch_all(conn)
        .await
}

/// File of the main database; `None` (or empty) for an in-memory one.
pub async fn main_db_file(conn: &mut SqliteConnection) -> R<Option<String>> {
    // -- dialect: sqlite (pragma_database_list)
    let file: Option<String> =
        sqlx::query_scalar("SELECT file FROM pragma_database_list WHERE name = 'main'")
            .fetch_optional(conn)
            .await?;
    Ok(file.filter(|f| !f.is_empty()))
}

// --- the restore's writes

pub async fn task_row(conn: &mut SqliteConnection, id: &str) -> R<Option<TasksRow>> {
    sqlx::query_as("SELECT * FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn subtask_row(conn: &mut SqliteConnection, id: &str) -> R<Option<SubtasksRow>> {
    sqlx::query_as("SELECT * FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

async fn update_cols(
    conn: &mut SqliteConnection,
    table: &'static str,
    allowed: &[&str],
    id: &str,
    updated_at: &str,
    cols: &[(&'static str, Bind)],
) -> R<()> {
    let mut sql = format!("UPDATE {table} SET updated_at = ?");
    for (c, _) in cols {
        assert!(allowed.contains(c), "column {c} is not writable here");
        sql.push_str(&format!(", {c} = ?"));
    }
    sql.push_str(" WHERE id = ?");
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(updated_at.to_string());
    for (_, b) in cols {
        q = match b {
            Bind::Null => q.bind(None::<String>),
            Bind::Text(s) => q.bind(s.clone()),
            Bind::Int(n) => q.bind(*n),
            Bind::Real(n) => q.bind(*n),
        };
    }
    q.bind(id.to_string()).execute(conn).await.map(|_| ())
}

/// Sets `updated_at` and `cols` (names from a fixed list) of the task.
pub async fn update_task(
    conn: &mut SqliteConnection,
    id: &str,
    updated_at: &str,
    cols: &[(&'static str, Bind)],
) -> R<()> {
    update_cols(conn, "tasks", TASK_COLUMNS, id, updated_at, cols).await
}

/// Sets `updated_at` and `cols` (names from a fixed list) of the subtask.
pub async fn update_subtask(
    conn: &mut SqliteConnection,
    id: &str,
    updated_at: &str,
    cols: &[(&'static str, Bind)],
) -> R<()> {
    update_cols(conn, "subtasks", SUBTASK_COLUMNS, id, updated_at, cols).await
}

/// `(label_id, name)` of the task's labels.
pub async fn task_labels_named(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT tl.label_id, l.name FROM task_labels tl INNER JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Removes the task's labels in `ids_json` (a JSON array of label ids).
pub async fn delete_task_labels(
    conn: &mut SqliteConnection,
    task_id: &str,
    ids_json: &str,
) -> R<()> {
    // -- dialect: sqlite (json_each binds the id list)
    sqlx::query(
        "DELETE FROM task_labels WHERE task_id = ? AND label_id IN (SELECT value FROM json_each(?))",
    )
    .bind(task_id)
    .bind(ids_json)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert_task_label(
    conn: &mut SqliteConnection,
    task_id: &str,
    label_id: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query("INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, ?, ?)")
        .bind(task_id)
        .bind(label_id)
        .bind(created_at)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `(id, name)` of the labels in `ids_json` (a JSON array of label ids).
pub async fn label_names(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each binds the id list)
    sqlx::query_as("SELECT id, name FROM labels WHERE id IN (SELECT value FROM json_each(?))")
        .bind(ids_json)
        .fetch_all(conn)
        .await
}

/// Ids of the tasks `task_id` depends on.
pub async fn prerequisites(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

/// Removes the task's dependency edges to the tasks in `ids_json` (a JSON array of task ids).
pub async fn delete_prerequisites(
    conn: &mut SqliteConnection,
    task_id: &str,
    ids_json: &str,
) -> R<()> {
    // -- dialect: sqlite (json_each binds the id list)
    sqlx::query(
        "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id IN (SELECT value FROM json_each(?))",
    )
    .bind(task_id)
    .bind(ids_json)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert_prerequisite(
    conn: &mut SqliteConnection,
    task_id: &str,
    depends_on: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
    )
    .bind(task_id)
    .bind(depends_on)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}
