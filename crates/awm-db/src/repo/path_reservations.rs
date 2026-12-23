//! Queries of the `path-reservations` service (`services/path-reservations.ts`).

use crate::repo::overlap::live_assignee_sql;
use crate::rows::TaskPathReservationsRow;
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// A reservation of an open task with that task's key (`<project key>-<number>`, `None` when either is missing).
#[derive(Debug, Clone, PartialEq)]
pub struct OpenReservation {
    pub row: TaskPathReservationsRow,
    pub task_key: Option<String>,
    /// The task may be named in a warning: `in_review`, or it has a live assignee.
    pub live: bool,
}

/// `(project_id, deleted_at, status)` of the task row, trashed rows included.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>, String)>> {
    sqlx::query_as("SELECT project_id, deleted_at, status FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `<project key>-<number>` of the task (`taskKeySql`).
pub async fn task_key(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    let key: Option<Option<String>> = sqlx::query_scalar(
        "SELECT (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number FROM tasks t WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await?;
    Ok(key.flatten())
}

/// Reservations of the project's open (not done, archived or trashed) tasks, oldest first; `exclude_task_id` leaves
/// one task out.
pub async fn open_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    exclude_task_id: Option<&str>,
) -> R<Vec<OpenReservation>> {
    let rows = sqlx::query(concat!(
        "SELECT r.id, r.task_id, r.project_id, r.agent_id, r.pattern, r.created_at, \
         (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number AS task_key, ",
        live_assignee_sql!("t"),
        " AS live \
         FROM task_path_reservations r INNER JOIN tasks t ON t.id = r.task_id \
         WHERE r.project_id = ? AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done' \
         AND (? IS NULL OR r.task_id <> ?) \
         ORDER BY r.created_at, r.pattern"
    ))
    .bind(project_id)
    .bind(exclude_task_id)
    .bind(exclude_task_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|r| {
            Ok(OpenReservation {
                row: TaskPathReservationsRow::from_row(r)?,
                task_key: r.try_get("task_key")?,
                live: r.try_get("live")?,
            })
        })
        .collect()
}

/// Rows of the task in insertion order.
pub async fn rows_of_task(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<TaskPathReservationsRow>> {
    // -- dialect: sqlite (rowid = insertion order, the order `DELETE .. RETURNING` gives in Node)
    sqlx::query_as(
        "SELECT id, task_id, project_id, agent_id, pattern, created_at FROM task_path_reservations \
         WHERE task_id = ? ORDER BY rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &TaskPathReservationsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO task_path_reservations (id, task_id, project_id, agent_id, pattern, created_at) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.project_id)
    .bind(&r.agent_id)
    .bind(&r.pattern)
    .bind(&r.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete_by_id(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM task_path_reservations WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}
