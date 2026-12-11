//! Queries of the `subtasks` service (`services/subtasks.ts`). New rows go through `repo::tasks::insert_subtask`
//! (shared with task create); the live list of a task is `repo::tasks::subtasks_of`.

use crate::rows::SubtasksRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// The subtask row, deleted ones included.
pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<SubtasksRow>> {
    sqlx::query_as("SELECT * FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Highest position of the task's subtasks, trashed ones included (they keep their slot); 0 when none.
pub async fn max_position(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(position), 0) FROM subtasks WHERE task_id = ?")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// Newest `subtask.status_changed` row time of the subtask (ISO strings compare as text, as in Node).
pub async fn last_status_change_at(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: &str,
) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT MAX(created_at) FROM activity WHERE task_id = ? AND subtask_id = ? AND type = 'subtask.status_changed'",
    )
    .bind(task_id)
    .bind(subtask_id)
    .fetch_one(conn)
    .await
}

/// Writes every mutable column of the row (title, status, notes, position, links, effort, estimate, model,
/// `updated_at`); the caller changed the fields it meant to and left the rest as read.
pub async fn write(conn: &mut SqliteConnection, r: &SubtasksRow) -> R<()> {
    sqlx::query(
        "UPDATE subtasks SET title = ?, status = ?, notes = ?, position = ?, files = ?, commits = ?, effort = ?, \
         estimate = ?, model = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.title)
    .bind(&r.status)
    .bind(&r.notes)
    .bind(r.position)
    .bind(&r.files)
    .bind(&r.commits)
    .bind(&r.effort)
    .bind(&r.estimate)
    .bind(&r.model)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Moves the subtask to the trash (`Some`) or back (`None`).
pub async fn set_deleted_at(conn: &mut SqliteConnection, id: &str, at: Option<&str>) -> R<()> {
    sqlx::query("UPDATE subtasks SET deleted_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_updated_at(conn: &mut SqliteConnection, id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE subtasks SET updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_position(conn: &mut SqliteConnection, id: &str, position: i64) -> R<()> {
    sqlx::query("UPDATE subtasks SET position = ? WHERE id = ?")
        .bind(position)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `(id, position)` of every subtask of the task (trashed included) in read order.
pub async fn positions(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT id, position FROM subtasks WHERE task_id = ? ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// The parent promotion of a subtask status change: `todo` -> `in_progress`.
pub async fn promote_task(conn: &mut SqliteConnection, task_id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}
