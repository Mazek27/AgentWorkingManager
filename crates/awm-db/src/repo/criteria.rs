//! Queries of the `criteria` service (`services/criteria.ts`). The checklist read is `repo::tasks::criteria_of`, an insert
//! is `repo::tasks::insert_criterion` (shared with task create).

use crate::rows::TaskCriteriaRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<TaskCriteriaRow>> {
    sqlx::query_as("SELECT * FROM task_criteria WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn count(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM task_criteria WHERE task_id = ?")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// Highest position of the task's criteria; 0 when none.
pub async fn max_position(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(position), 0) FROM task_criteria WHERE task_id = ?")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// `(id, position)` of the task's criteria in read order.
pub async fn positions(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT id, position FROM task_criteria WHERE task_id = ? ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Writes the edited text and / or done flag (`None` keeps the column) and `updated_at`.
pub async fn update(
    conn: &mut SqliteConnection,
    id: &str,
    text: Option<&str>,
    done: Option<bool>,
    at: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE task_criteria SET text = COALESCE(?, text), done = COALESCE(?, done), updated_at = ? WHERE id = ?",
    )
    .bind(text)
    .bind(done)
    .bind(at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_position(conn: &mut SqliteConnection, id: &str, position: i64) -> R<()> {
    sqlx::query("UPDATE task_criteria SET position = ? WHERE id = ?")
        .bind(position)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_updated_at(conn: &mut SqliteConnection, id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE task_criteria SET updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn delete(conn: &mut SqliteConnection, id: &str, task_id: &str) -> R<()> {
    sqlx::query("DELETE FROM task_criteria WHERE id = ? AND task_id = ?")
        .bind(id)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}
