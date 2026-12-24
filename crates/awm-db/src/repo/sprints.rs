//! Queries of the sprints service (`services/sprints.ts`). `sprints.name` is declared COLLATE NOCASE, so a name lookup
//! is case-insensitive; a partial unique index allows one `active` sprint per project.

use crate::Conn;
use crate::rows::SprintsRow;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<SprintsRow>> {
    crate::query_as("SELECT * FROM sprints WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` must be trimmed by the caller.
pub async fn get_by_name(conn: &mut Conn, project_id: &str, name: &str) -> R<Option<SprintsRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column: the equality is case-insensitive)
    crate::query_as(
        "SELECT * FROM sprints WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name)
    .fetch_optional(conn)
    .await
}

pub async fn active(conn: &mut Conn, project_id: &str) -> R<Option<SprintsRow>> {
    crate::query_as("SELECT * FROM sprints WHERE project_id = ? AND state = 'active'")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}

pub async fn rows_of(conn: &mut Conn, project_id: &str) -> R<Vec<SprintsRow>> {
    // -- dialect: sqlite (rowid: insertion order, as the unordered Node select)
    crate::query_as("SELECT * FROM sprints WHERE project_id = ? ORDER BY rowid")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn count(conn: &mut Conn, project_id: &str) -> R<i64> {
    crate::query_scalar("SELECT COUNT(*) FROM sprints WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &SprintsRow) -> R<()> {
    crate::query(
        "INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, capacity_hours, state, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.goal)
    .bind(&r.start_date)
    .bind(&r.end_date)
    .bind(r.capacity_hours)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes the editable columns (`name`, `goal`, `start_date`, `end_date`, `capacity_hours`) and `updated_at`.
pub async fn update_fields(conn: &mut Conn, r: &SprintsRow) -> R<()> {
    crate::query(
        "UPDATE sprints SET name = ?, goal = ?, start_date = ?, end_date = ?, capacity_hours = ?, updated_at = ? \
         WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.goal)
    .bind(&r.start_date)
    .bind(&r.end_date)
    .bind(r.capacity_hours)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_active(conn: &mut Conn, id: &str, ts: &str) -> R<()> {
    crate::query("UPDATE sprints SET state = 'active', started_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_completed(conn: &mut Conn, id: &str, ts: &str, completed_stats: &str) -> R<()> {
    crate::query(
        "UPDATE sprints SET state = 'completed', completed_at = ?, completed_stats = ?::jsonb, updated_at = ? WHERE id = ?",
    )
    .bind(ts)
    .bind(completed_stats)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `ON DELETE SET NULL` detaches the tasks in the same statement.
pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    crate::query("DELETE FROM sprints WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `(sprint_id, status, estimate JSON)` of the live tasks (deleted excluded, archived included) that are in a sprint.
pub async fn live_task_rows(
    conn: &mut Conn,
    project_id: &str,
) -> R<Vec<(String, String, Option<String>)>> {
    crate::query_as(
        "SELECT sprint_id, status, estimate FROM tasks \
         WHERE project_id = ? AND sprint_id IS NOT NULL AND deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Ids of the live, not done tasks of the sprint in board order.
pub async fn open_task_ids(conn: &mut Conn, sprint_id: &str) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT id FROM tasks WHERE sprint_id = ? AND deleted_at IS NULL AND status != 'done' \
         ORDER BY position ASC, created_at ASC",
    )
    .bind(sprint_id)
    .fetch_all(conn)
    .await
}

pub async fn live_task_count(conn: &mut Conn, sprint_id: &str) -> R<i64> {
    crate::query_scalar("SELECT COUNT(*) FROM tasks WHERE sprint_id = ? AND deleted_at IS NULL")
        .bind(sprint_id)
        .fetch_one(conn)
        .await
}

/// Every task of the sprint, deleted ones too.
pub async fn all_task_ids(conn: &mut Conn, sprint_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid)
    crate::query_scalar("SELECT id FROM tasks WHERE sprint_id = ? ORDER BY rowid")
        .bind(sprint_id)
        .fetch_all(conn)
        .await
}
