//! Queries of the `agent-cost` service (`services/agent-cost.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(project_id, effort JSON)` of every measured subtask of a live task.
pub async fn efforts(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT t.project_id, s.effort FROM subtasks s INNER JOIN tasks t ON s.task_id = t.id \
         WHERE t.deleted_at IS NULL AND s.deleted_at IS NULL AND s.effort IS NOT NULL",
    )
    .fetch_all(conn)
    .await
}
