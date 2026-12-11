//! Queries of the milestones service (`services/milestones.ts`). `milestones.name` is declared COLLATE NOCASE, so a
//! name lookup is case-insensitive and `ORDER BY name` sorts without regard to case.

use crate::rows::MilestonesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<MilestonesRow>> {
    sqlx::query_as("SELECT * FROM milestones WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` must be trimmed by the caller.
pub async fn get_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<MilestonesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    sqlx::query_as("SELECT * FROM milestones WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

pub async fn list_plain(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<MilestonesRow>> {
    sqlx::query_as("SELECT * FROM milestones WHERE project_id = ? ORDER BY name ASC")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(milestone_id, status, n)` of the live tasks of the project that are in a milestone.
pub async fn live_task_counts(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, i64)>> {
    sqlx::query_as(
        "SELECT milestone_id, status, COUNT(*) FROM tasks \
         WHERE project_id = ? AND milestone_id IS NOT NULL AND deleted_at IS NULL \
         GROUP BY milestone_id, status",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &MilestonesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO milestones (id, project_id, name, description, due_date, app_type_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.description)
    .bind(&r.due_date)
    .bind(&r.app_type_id)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes the editable columns (`name`, `description`, `due_date`, `app_type_id`) and `updated_at`.
pub async fn update_fields(conn: &mut SqliteConnection, r: &MilestonesRow) -> R<()> {
    sqlx::query(
        "UPDATE milestones SET name = ?, description = ?, due_date = ?, app_type_id = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.description)
    .bind(&r.due_date)
    .bind(&r.app_type_id)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `ON DELETE SET NULL` detaches the tasks (live and deleted ones) in the same statement.
pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM milestones WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn live_task_count(conn: &mut SqliteConnection, milestone_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM tasks WHERE milestone_id = ? AND deleted_at IS NULL")
        .bind(milestone_id)
        .fetch_one(conn)
        .await
}

/// Every task of the milestone, deleted ones too.
pub async fn all_task_ids(conn: &mut SqliteConnection, milestone_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_scalar("SELECT id FROM tasks WHERE milestone_id = ? ORDER BY rowid")
        .bind(milestone_id)
        .fetch_all(conn)
        .await
}
