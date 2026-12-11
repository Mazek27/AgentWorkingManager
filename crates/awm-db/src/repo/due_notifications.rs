//! Queries of the due-notification scanner (`services/due-notifications.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Open (not done, archived or trashed) tasks with `from <= due_date <= to` that have no `task_due_notifications` row
/// for `(task, state, due_date)` yet, oldest due date first.
pub async fn candidates(
    conn: &mut SqliteConnection,
    state: &str,
    from: &str,
    to: &str,
    limit: i64,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(
        "SELECT id, project_id, due_date FROM tasks \
         WHERE deleted_at IS NULL AND archived_at IS NULL AND status <> 'done' \
         AND due_date >= ? AND due_date <= ? \
         AND NOT EXISTS (SELECT 1 FROM task_due_notifications d WHERE d.task_id = tasks.id AND d.state = ? AND d.due_date = tasks.due_date) \
         ORDER BY due_date ASC, id ASC LIMIT ?",
    )
    .bind(from)
    .bind(to)
    .bind(state)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// `true` when the row was new (`ON CONFLICT DO NOTHING`).
pub async fn insert(
    conn: &mut SqliteConnection,
    task_id: &str,
    state: &str,
    due_date: &str,
    notified_at: &str,
) -> R<bool> {
    let r = sqlx::query(
        "INSERT INTO task_due_notifications (task_id, state, due_date, notified_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    )
    .bind(task_id)
    .bind(state)
    .bind(due_date)
    .bind(notified_at)
    .execute(conn)
    .await?;
    Ok(r.rows_affected() > 0)
}
