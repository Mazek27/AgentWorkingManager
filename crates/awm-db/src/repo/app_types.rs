//! Queries of the `app-types` service (`services/app-types.ts`).

use crate::rows::AppTypesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<AppTypesRow>> {
    sqlx::query_as("SELECT * FROM app_types WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` is COLLATE NOCASE in the DDL; trimmed like Node.
pub async fn get_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<AppTypesRow>> {
    sqlx::query_as("SELECT * FROM app_types WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn list_plain(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<AppTypesRow>> {
    sqlx::query_as("SELECT * FROM app_types WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(app type id, live tasks carrying it directly)`.
pub async fn task_counts(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT app_type_id, COUNT(*) FROM tasks WHERE project_id = ? AND deleted_at IS NULL \
         AND app_type_id IS NOT NULL GROUP BY app_type_id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(app type id, milestones carrying it)`.
pub async fn milestone_counts(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT app_type_id, COUNT(*) FROM milestones WHERE project_id = ? AND app_type_id IS NOT NULL \
         GROUP BY app_type_id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn live_task_count(conn: &mut SqliteConnection, id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM tasks WHERE app_type_id = ? AND deleted_at IS NULL")
        .bind(id)
        .fetch_one(conn)
        .await
}

pub async fn milestone_count(conn: &mut SqliteConnection, id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM milestones WHERE app_type_id = ?")
        .bind(id)
        .fetch_one(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &AppTypesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO app_types (id, project_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.color)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update(
    conn: &mut SqliteConnection,
    id: &str,
    name: &str,
    color: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query("UPDATE app_types SET name = ?, color = ?, updated_at = ? WHERE id = ?")
        .bind(name)
        .bind(color)
        .bind(updated_at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// ON DELETE SET NULL clears `tasks.app_type_id` and `milestones.app_type_id` in the same statement.
pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM app_types WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}
