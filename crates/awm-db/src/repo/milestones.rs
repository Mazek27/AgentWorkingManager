//! Queries of the milestones service (`services/milestones.ts`). `milestones.name` is declared COLLATE NOCASE, so a
//! name lookup is case-insensitive and `ORDER BY lower(name)` sorts without regard to case.

use crate::Conn;
use crate::rows::MilestonesRow;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<MilestonesRow>> {
    crate::query_as("SELECT * FROM milestones WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` must be trimmed by the caller.
pub async fn get_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<MilestonesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    crate::query_as(
        "SELECT * FROM milestones WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name)
    .fetch_optional(conn)
    .await
}

pub async fn list_plain(conn: &mut Conn, project_id: &str) -> R<Vec<MilestonesRow>> {
    crate::query_as("SELECT * FROM milestones WHERE project_id = ? ORDER BY lower(name) ASC")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(milestone_id, status, n)` of the live tasks of the project that are in a milestone.
pub async fn live_task_counts(conn: &mut Conn, project_id: &str) -> R<Vec<(String, String, i64)>> {
    crate::query_as(
        "SELECT milestone_id, status, COUNT(*) FROM tasks \
         WHERE project_id = ? AND milestone_id IS NOT NULL AND deleted_at IS NULL \
         GROUP BY milestone_id, status",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn insert(conn: &mut Conn, r: &MilestonesRow) -> R<()> {
    crate::query(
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
pub async fn update_fields(conn: &mut Conn, r: &MilestonesRow) -> R<()> {
    crate::query(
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
pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    crate::query("DELETE FROM milestones WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn live_task_count(conn: &mut Conn, milestone_id: &str) -> R<i64> {
    crate::query_scalar("SELECT COUNT(*) FROM tasks WHERE milestone_id = ? AND deleted_at IS NULL")
        .bind(milestone_id)
        .fetch_one(conn)
        .await
}

/// Every task of the milestone, deleted ones too.
pub async fn all_task_ids(conn: &mut Conn, milestone_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid)
    crate::query_scalar("SELECT id FROM tasks WHERE milestone_id = ? ORDER BY rowid")
        .bind(milestone_id)
        .fetch_all(conn)
        .await
}
