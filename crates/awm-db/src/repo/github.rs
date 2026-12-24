//! Queries of the `github` service (`services/github.ts`).

use crate::Conn;

type R<T> = Result<T, sqlx::Error>;

/// `(id, external_ref)` of the project's tasks whose `external_ref` is one of `refs` (a JSON array of strings).
pub async fn linked_tasks(
    conn: &mut Conn,
    project_id: &str,
    refs_json: &str,
) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each: one statement for a list of refs)
    crate::query_as(
        "SELECT id, external_ref FROM tasks WHERE project_id = ? AND external_ref IN (SELECT value FROM json_each(?))",
    )
    .bind(project_id)
    .bind(refs_json)
    .fetch_all(conn)
    .await
}

/// `(project_id, external_ref, deleted_at)` of a task, trashed ones included.
pub async fn link_state(
    conn: &mut Conn,
    task_id: &str,
) -> R<Option<(String, Option<String>, Option<String>)>> {
    crate::query_as("SELECT project_id, external_ref, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

pub async fn set_external_ref(
    conn: &mut Conn,
    task_id: &str,
    external_ref: Option<&str>,
    updated_at: &str,
) -> R<()> {
    crate::query("UPDATE tasks SET external_ref = ?, updated_at = ? WHERE id = ?")
        .bind(external_ref)
        .bind(updated_at)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}
