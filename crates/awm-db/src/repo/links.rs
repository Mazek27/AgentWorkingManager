//! Queries of the `links` service (`services/links.ts`).

use crate::Conn;

type R<T> = Result<T, sqlx::Error>;

/// `(root_path, root_paths JSON)` of a project (`rootPathOf`).
pub async fn project_roots(
    conn: &mut Conn,
    project_id: &str,
) -> R<Option<(Option<String>, String)>> {
    crate::query_as("SELECT root_path, root_paths::text FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}
