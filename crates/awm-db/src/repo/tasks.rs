//! Queries of the `tasks` service (`services/tasks.ts`). Only what the service container needs so far.

use sqlx::SqliteConnection;

/// The task's status (trashed rows included); `None` for a missing row (`taskStatusOf`, `services/task-events.ts`).
pub async fn status_of(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT status FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}
