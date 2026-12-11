//! Queries of the `counters` service (`services/counters.ts`): project counters and number reservations.

use crate::rows::{NumberReservationsRow, ProjectCountersRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(id, project_id)` of a task.
pub type TaskRef = (String, String);

/// `(id, name, stale_at)` of an agent.
pub type AgentRef = (String, String, Option<String>);

pub async fn counter(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<ProjectCountersRow>> {
    sqlx::query_as("SELECT * FROM project_counters WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// The project's counters sorted by name; `name` narrows it to one.
pub async fn counters(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: Option<&str>,
) -> R<Vec<ProjectCountersRow>> {
    match name {
        Some(n) => {
            sqlx::query_as(
                "SELECT * FROM project_counters WHERE project_id = ? AND name = ? ORDER BY name",
            )
            .bind(project_id)
            .bind(n)
            .fetch_all(conn)
            .await
        }
        None => {
            sqlx::query_as("SELECT * FROM project_counters WHERE project_id = ? ORDER BY name")
                .bind(project_id)
                .fetch_all(conn)
                .await
        }
    }
}

pub async fn insert_counter(conn: &mut SqliteConnection, row: &ProjectCountersRow) -> R<()> {
    sqlx::query(
        "INSERT INTO project_counters (project_id, name, kind, width, floor, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.project_id)
    .bind(&row.name)
    .bind(&row.kind)
    .bind(row.width)
    .bind(&row.floor)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_floor(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
    floor: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_counters SET floor = ?, updated_at = ? WHERE project_id = ? AND name = ?",
    )
    .bind(floor)
    .bind(ts)
    .bind(project_id)
    .bind(name)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Active reservations of a counter (unsorted: the service sorts by value).
pub async fn active(
    conn: &mut SqliteConnection,
    project_id: &str,
    counter: &str,
) -> R<Vec<NumberReservationsRow>> {
    sqlx::query_as(
        "SELECT * FROM number_reservations WHERE project_id = ? AND counter = ? AND status = 'active'",
    )
    .bind(project_id)
    .bind(counter)
    .fetch_all(conn)
    .await
}

/// The newest `limit` released reservations of a counter.
pub async fn released(
    conn: &mut SqliteConnection,
    project_id: &str,
    counter: &str,
    limit: i64,
) -> R<Vec<NumberReservationsRow>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    sqlx::query_as(
        "SELECT * FROM number_reservations WHERE project_id = ? AND counter = ? AND status = 'released' \
         ORDER BY released_at DESC, rowid DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(counter)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Active reservations of a task (any project / counter).
pub async fn active_for_task(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<NumberReservationsRow>> {
    sqlx::query_as("SELECT * FROM number_reservations WHERE task_id = ? AND status = 'active'")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

pub async fn reservation(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<NumberReservationsRow>> {
    sqlx::query_as("SELECT * FROM number_reservations WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn insert_reservation(conn: &mut SqliteConnection, row: &NumberReservationsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO number_reservations (id, project_id, counter, value, task_id, agent_id, user_id, note, status, \
         release_reason, created_at, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.project_id)
    .bind(&row.counter)
    .bind(&row.value)
    .bind(&row.task_id)
    .bind(&row.agent_id)
    .bind(&row.user_id)
    .bind(&row.note)
    .bind(&row.status)
    .bind(&row.release_reason)
    .bind(&row.created_at)
    .bind(&row.released_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn release(conn: &mut SqliteConnection, id: &str, reason: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE number_reservations SET status = 'released', release_reason = ?, released_at = ? WHERE id = ?",
    )
    .bind(reason)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The task key (`taskKeySql`) of a task, trashed included; `None` while the project or the task has none.
pub async fn task_key(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    let k: Option<Option<String>> = sqlx::query_scalar(
        "SELECT (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number FROM tasks t WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await?;
    Ok(k.flatten())
}

pub async fn agent_ref(conn: &mut SqliteConnection, id: &str) -> R<Option<AgentRef>> {
    sqlx::query_as("SELECT id, name, stale_at FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `Some(project_id)` of an existing agent.
pub async fn agent_project(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT project_id FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// A live (not trashed) task by id.
pub async fn live_task(conn: &mut SqliteConnection, id: &str) -> R<Option<TaskRef>> {
    sqlx::query_as("SELECT id, project_id FROM tasks WHERE id = ? AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// A live task by key (`<project key>-<number>`, key case-insensitive).
pub async fn live_task_by_key(
    conn: &mut SqliteConnection,
    project_key: &str,
    number: i64,
) -> R<Option<TaskRef>> {
    // -- dialect: sqlite (COLLATE NOCASE)
    sqlx::query_as(
        "SELECT t.id, t.project_id FROM tasks t JOIN projects p ON p.id = t.project_id \
         WHERE p.key = ? COLLATE NOCASE AND t.number = ? AND t.deleted_at IS NULL",
    )
    .bind(project_key)
    .bind(number)
    .fetch_optional(conn)
    .await
}
