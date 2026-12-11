//! Queries of the budget service (`services/budget.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// The project's own `budget_usd`; `None` when it has none or the project is gone.
pub async fn project_budget(conn: &mut SqliteConnection, project_id: &str) -> R<Option<f64>> {
    let row: Option<Option<f64>> =
        sqlx::query_scalar("SELECT budget_usd FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(conn)
            .await?;
    Ok(row.flatten())
}

/// `(project_id, budget_usd)` of a task (trashed rows included); `None` for an unknown task.
pub async fn task_budget_row(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<f64>)>> {
    sqlx::query_as("SELECT project_id, budget_usd FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

// STAND-IN (task_queries, not ported yet): `subtasksOf` reduced to the stored effort JSON of the live subtasks, in
// `subtasksOf` order. The later task_queries ticket can replace it.
pub async fn live_subtask_efforts(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<Option<String>>> {
    sqlx::query_scalar(
        "SELECT effort FROM subtasks WHERE task_id = ? AND deleted_at IS NULL \
         ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Whether the task has a `task.budget_warned` row for `threshold` (the durable once-per-task marker).
pub async fn already_warned(conn: &mut SqliteConnection, task_id: &str, threshold: i64) -> R<bool> {
    // -- dialect: sqlite (json_extract)
    let found: Option<String> = sqlx::query_scalar(
        "SELECT id FROM activity WHERE task_id = ? AND type = 'task.budget_warned' \
         AND json_extract(payload, '$.threshold') = ? LIMIT 1",
    )
    .bind(task_id)
    .bind(threshold)
    .fetch_optional(conn)
    .await?;
    Ok(found.is_some())
}

/// `tasks.updated_at = ts` (what `tasks.addNoteEntry` does besides the entry).
pub async fn touch_task(conn: &mut SqliteConnection, task_id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}
