//! Queries of the budget service (`services/budget.ts`).

use crate::Conn;

type R<T> = Result<T, sqlx::Error>;

/// The project's own `budget_usd`; `None` when it has none or the project is gone.
pub async fn project_budget(conn: &mut Conn, project_id: &str) -> R<Option<f64>> {
    let row: Option<Option<f64>> =
        crate::query_scalar("SELECT budget_usd FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(conn)
            .await?;
    Ok(row.flatten())
}

/// `(project_id, budget_usd)` of a task (trashed rows included); `None` for an unknown task.
pub async fn task_budget_row(conn: &mut Conn, task_id: &str) -> R<Option<(String, Option<f64>)>> {
    crate::query_as("SELECT project_id, budget_usd FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

// `subtasksOf` of task-queries reduced to the stored effort JSON of the live subtasks, in
// `subtasksOf` order (priced by `task_queries::effort_totals_of`).
pub async fn live_subtask_efforts(conn: &mut Conn, task_id: &str) -> R<Vec<Option<String>>> {
    crate::query_scalar(
        "SELECT effort::text FROM subtasks WHERE task_id = ? AND deleted_at IS NULL \
         ORDER BY position, created_at, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Whether the task has a `task.budget_warned` row for `threshold` (the durable once-per-task marker).
pub async fn already_warned(conn: &mut Conn, task_id: &str, threshold: i64) -> R<bool> {
    // -- dialect: sqlite (json_extract)
    let found: Option<String> = crate::query_scalar(
        "SELECT id FROM activity WHERE task_id = ? AND type = 'task.budget_warned' \
         AND (payload->>'threshold')::bigint = ? LIMIT 1",
    )
    .bind(task_id)
    .bind(threshold)
    .fetch_optional(conn)
    .await?;
    Ok(found.is_some())
}

/// `tasks.updated_at = ts` (what `tasks.addNoteEntry` does besides the entry).
pub async fn touch_task(conn: &mut Conn, task_id: &str, ts: &str) -> R<()> {
    crate::query("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}
