//! Queries of the `views` service (`services/views.ts`).

use crate::rows::ViewsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<ViewsRow>> {
    sqlx::query_as("SELECT * FROM views WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` is COLLATE NOCASE in the DDL; trimmed like Node.
pub async fn get_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<ViewsRow>> {
    sqlx::query_as("SELECT * FROM views WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn list(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<ViewsRow>> {
    sqlx::query_as("SELECT * FROM views WHERE project_id = ? ORDER BY id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn count(conn: &mut SqliteConnection, project_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM views WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(conn)
        .await
}

/// Clears the project's default (except `except_id`, when given).
pub async fn clear_default(
    conn: &mut SqliteConnection,
    project_id: &str,
    except_id: Option<&str>,
    updated_at: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE views SET is_default = 0, updated_at = ? WHERE project_id = ? AND is_default = 1 AND id != ?",
    )
    .bind(updated_at)
    .bind(project_id)
    .bind(except_id.unwrap_or(""))
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert(conn: &mut SqliteConnection, r: &ViewsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO views (id, project_id, name, tab, query, is_default, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.tab)
    .bind(&r.query)
    .bind(r.is_default)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update(conn: &mut SqliteConnection, r: &ViewsRow) -> R<()> {
    sqlx::query(
        "UPDATE views SET name = ?, tab = ?, query = ?, is_default = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.tab)
    .bind(&r.query)
    .bind(r.is_default)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM views WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}
