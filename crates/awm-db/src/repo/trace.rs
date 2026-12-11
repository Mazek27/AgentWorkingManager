//! Queries of the `trace` service (`services/trace.ts`).

use crate::rows::SubtasksRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(type, task_id, subtask_id, agent_name, payload, created_at)` of a status-change activity row.
pub type StatusTuple = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
);

/// `(project_id, deleted_at)` of a task.
pub async fn task_head(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn project_key(conn: &mut SqliteConnection, project_id: &str) -> R<Option<String>> {
    let r: Option<(Option<String>,)> = sqlx::query_as("SELECT key FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await?;
    Ok(r.and_then(|r| r.0))
}

/// `(id, number, title, status)` of the live child tasks.
pub async fn children(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, Option<i64>, String, String)>> {
    sqlx::query_as(
        "SELECT id, number, title, status FROM tasks WHERE parent_id = ? AND deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Live subtasks of the tasks in `ids_json` (a JSON array of ids), by position.
pub async fn subtasks(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<SubtasksRow>> {
    // -- dialect: sqlite (json_each as the IN list; rowid orders equal positions)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {} FROM subtasks WHERE task_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL \
         ORDER BY position ASC, rowid ASC",
        SubtasksRow::COLS
    )))
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// Status changes of the tasks in `ids_json`, oldest first.
pub async fn status_rows(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<StatusTuple>> {
    // -- dialect: sqlite (json_each as the IN list; rowid breaks ties of one millisecond)
    sqlx::query_as(
        "SELECT type, task_id, subtask_id, agent_name, payload, created_at FROM activity \
         WHERE task_id IN (SELECT value FROM json_each(?)) AND type IN ('subtask.status_changed', 'task.status_changed') \
         ORDER BY created_at ASC, rowid ASC",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// `(id, name)` of the agents in `ids_json`.
pub async fn agent_names(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each as the IN list)
    sqlx::query_as("SELECT id, name FROM agents WHERE id IN (SELECT value FROM json_each(?))")
        .bind(ids_json)
        .fetch_all(conn)
        .await
}
