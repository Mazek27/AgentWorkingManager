//! Queries of the `links` service (`services/links.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(root_path, root_paths JSON)` of a project (`rootPathOf`).
pub async fn project_roots(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Option<(Option<String>, String)>> {
    sqlx::query_as("SELECT root_path, root_paths FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}
