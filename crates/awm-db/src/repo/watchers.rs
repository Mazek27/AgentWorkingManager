//! Queries of the watchers service (`services/watchers.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// One active watcher row: `(user_id, user_name, source, created_at)`.
pub type ActiveRow = (String, String, String, String);

/// `(project_id, deleted_at)` of a task; `None` for an unknown id.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// Whether the user exists and is not deactivated.
pub async fn is_active_user(conn: &mut SqliteConnection, user_id: &str) -> R<bool> {
    let id: Option<String> =
        sqlx::query_scalar("SELECT id FROM users WHERE id = ? AND deactivated_at IS NULL")
            .bind(user_id)
            .fetch_optional(conn)
            .await?;
    Ok(id.is_some())
}

/// Active watchers of the task (unwatched rows and deactivated users excluded), oldest first.
pub async fn active_rows(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<ActiveRow>> {
    sqlx::query_as(
        "SELECT w.user_id, u.name, w.source, w.created_at FROM task_watchers w \
         JOIN users u ON u.id = w.user_id \
         WHERE w.task_id = ? AND w.unwatched_at IS NULL AND u.deactivated_at IS NULL \
         ORDER BY w.created_at ASC, u.name ASC",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Inserts a watcher row unless one exists (an explicit Unwatch is never undone); the affected row count (0 or 1).
pub async fn insert_if_absent(
    conn: &mut SqliteConnection,
    task_id: &str,
    user_id: &str,
    project_id: &str,
    source: &str,
    created_at: &str,
) -> R<u64> {
    sqlx::query(
        "INSERT INTO task_watchers (task_id, user_id, project_id, source, created_at, unwatched_at) \
         VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING",
    )
    .bind(task_id)
    .bind(user_id)
    .bind(project_id)
    .bind(source)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Watch: the row as `manual`, an earlier Unwatch cleared.
pub async fn upsert_watch(
    conn: &mut SqliteConnection,
    task_id: &str,
    user_id: &str,
    project_id: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_watchers (task_id, user_id, project_id, source, created_at, unwatched_at) \
         VALUES (?, ?, ?, 'manual', ?, NULL) \
         ON CONFLICT (task_id, user_id) DO UPDATE SET source = 'manual', unwatched_at = NULL",
    )
    .bind(task_id)
    .bind(user_id)
    .bind(project_id)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Unwatch: the row is kept with `unwatched_at` set so auto-watch never re-adds the user.
pub async fn upsert_unwatch(
    conn: &mut SqliteConnection,
    task_id: &str,
    user_id: &str,
    project_id: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_watchers (task_id, user_id, project_id, source, created_at, unwatched_at) \
         VALUES (?, ?, ?, 'manual', ?, ?) \
         ON CONFLICT (task_id, user_id) DO UPDATE SET unwatched_at = excluded.unwatched_at",
    )
    .bind(task_id)
    .bind(user_id)
    .bind(project_id)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}
