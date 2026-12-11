//! Queries of the notification router (`services/notifications.ts`): in-app rows, per-user settings, retention.

use crate::rows::{NotificationsRow, UserNotificationSettingsRow};
use sqlx::{AssertSqlSafe, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// Which projects a user's rows are limited to (rows of hidden projects are kept, they come back with access).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Visible {
    All,
    /// An empty list matches nothing.
    Only(Vec<String>),
}

/// `?, ?, ?` for `n` binds (a constant of the query text, never user input).
fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// `Some(deleted_at)` of a task; `None` for an unknown id.
pub async fn task_deleted_at(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

pub async fn task_title(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT title FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn subtask_title(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT title FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn project_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// A project id for a global `notification.changed` (the hub routes it by user, not project).
pub async fn any_project_id(conn: &mut SqliteConnection) -> R<Option<String>> {
    sqlx::query_scalar("SELECT id FROM projects LIMIT 1")
        .fetch_optional(conn)
        .await
}

pub async fn project_exists(conn: &mut SqliteConnection, id: &str) -> R<bool> {
    let found: Option<String> = sqlx::query_scalar("SELECT id FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(found.is_some())
}

/// `(id, name)` of every active user: the candidates of the router.
pub async fn active_users(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT id, name FROM users WHERE deactivated_at IS NULL")
        .fetch_all(conn)
        .await
}

/// The settings rows of the global scope (`*`) and of `project_id`, of every user.
pub async fn settings_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<UserNotificationSettingsRow>> {
    sqlx::query_as("SELECT * FROM user_notification_settings WHERE scope IN ('*', ?)")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn settings_of_user(
    conn: &mut SqliteConnection,
    user_id: &str,
) -> R<Vec<UserNotificationSettingsRow>> {
    sqlx::query_as("SELECT * FROM user_notification_settings WHERE user_id = ?")
        .bind(user_id)
        .fetch_all(conn)
        .await
}

pub async fn upsert_settings(
    conn: &mut SqliteConnection,
    user_id: &str,
    scope: &str,
    settings: &str,
    at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES (?, ?, ?, ?) \
         ON CONFLICT (user_id, scope) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(scope)
    .bind(settings)
    .bind(at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Rows removed (0 or 1).
pub async fn delete_settings(conn: &mut SqliteConnection, user_id: &str, scope: &str) -> R<u64> {
    sqlx::query("DELETE FROM user_notification_settings WHERE user_id = ? AND scope = ?")
        .bind(user_id)
        .bind(scope)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Projects with an enabled personal webhook of the user (distinct, unsorted).
pub async fn personal_webhook_projects(
    conn: &mut SqliteConnection,
    user_id: &str,
) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT DISTINCT project_id FROM webhooks WHERE user_id = ? AND enabled = 1")
        .bind(user_id)
        .fetch_all(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &NotificationsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO notifications (id, user_id, project_id, task_id, subtask_id, activity_id, kind, reason, title, body, url, actor_name, created_at, read_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.user_id)
    .bind(&r.project_id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.activity_id)
    .bind(&r.kind)
    .bind(&r.reason)
    .bind(&r.title)
    .bind(&r.body)
    .bind(&r.url)
    .bind(&r.actor_name)
    .bind(&r.created_at)
    .bind(&r.read_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(created_at, rowid)` of the user's notification `id`: the keyset position of a feed page.
pub async fn feed_cursor(
    conn: &mut SqliteConnection,
    user_id: &str,
    id: &str,
) -> R<Option<(String, i64)>> {
    // -- dialect: sqlite (rowid breaks ties between rows of one millisecond: insertion order)
    sqlx::query_as("SELECT created_at, rowid FROM notifications WHERE user_id = ? AND id = ?")
        .bind(user_id)
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Appends ` AND project_id IN (..)` for a restricted `Visible`; the binds follow in the same order.
fn visible_sql(sql: &mut String, visible: &Visible) {
    if let Visible::Only(ids) = visible {
        sql.push_str(&format!(" AND project_id IN ({})", marks(ids.len())));
    }
}

/// The user's rows newest first (`limit` of them), optionally unread only / one kind / older than `before`.
pub async fn feed(
    conn: &mut SqliteConnection,
    user_id: &str,
    unread: bool,
    kind: Option<&str>,
    before: Option<&(String, i64)>,
    visible: &Visible,
    limit: i64,
) -> R<Vec<NotificationsRow>> {
    if matches!(visible, Visible::Only(ids) if ids.is_empty()) {
        return Ok(Vec::new());
    }
    // -- dialect: sqlite (rowid)
    let mut sql = String::from("SELECT * FROM notifications WHERE user_id = ?");
    if unread {
        sql.push_str(" AND read_at IS NULL");
    }
    if kind.is_some() {
        sql.push_str(" AND kind = ?");
    }
    if before.is_some() {
        sql.push_str(" AND (created_at < ? OR (created_at = ? AND rowid < ?))");
    }
    visible_sql(&mut sql, visible);
    sql.push_str(" ORDER BY created_at DESC, rowid DESC LIMIT ?");
    let mut q = sqlx::query_as(AssertSqlSafe(sql)).bind(user_id);
    if let Some(k) = kind {
        q = q.bind(k);
    }
    if let Some((at, rowid)) = before {
        q = q.bind(at).bind(at).bind(*rowid);
    }
    if let Visible::Only(ids) = visible {
        for id in ids {
            q = q.bind(id);
        }
    }
    q.bind(limit).fetch_all(conn).await
}

pub async fn unread_count(conn: &mut SqliteConnection, user_id: &str, visible: &Visible) -> R<i64> {
    if matches!(visible, Visible::Only(ids) if ids.is_empty()) {
        return Ok(0);
    }
    let mut sql =
        String::from("SELECT count(*) FROM notifications WHERE user_id = ? AND read_at IS NULL");
    visible_sql(&mut sql, visible);
    let mut q = sqlx::query_scalar(AssertSqlSafe(sql)).bind(user_id);
    if let Visible::Only(ids) = visible {
        for id in ids {
            q = q.bind(id);
        }
    }
    q.fetch_one(conn).await
}

/// `AND id IN (..)` for `ids` (`None` = every unread row of the user).
fn ids_sql(sql: &mut String, ids: Option<&[String]>) {
    if let Some(ids) = ids {
        sql.push_str(&format!(" AND id IN ({})", marks(ids.len())));
    }
}

/// Projects of the user's unread rows (of `ids`, or all).
pub async fn unread_projects(
    conn: &mut SqliteConnection,
    user_id: &str,
    ids: Option<&[String]>,
) -> R<Vec<String>> {
    let mut sql = String::from(
        "SELECT DISTINCT project_id FROM notifications WHERE user_id = ? AND read_at IS NULL",
    );
    ids_sql(&mut sql, ids);
    let mut q = sqlx::query_scalar(AssertSqlSafe(sql)).bind(user_id);
    for id in ids.unwrap_or_default() {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

pub async fn mark_read(
    conn: &mut SqliteConnection,
    user_id: &str,
    ids: Option<&[String]>,
    at: &str,
) -> R<()> {
    let mut sql =
        String::from("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL");
    ids_sql(&mut sql, ids);
    let mut q = sqlx::query(AssertSqlSafe(sql)).bind(at).bind(user_id);
    for id in ids.unwrap_or_default() {
        q = q.bind(id);
    }
    q.execute(conn).await.map(|_| ())
}

/// Deletes read rows created before `cutoff`; the count removed.
pub async fn delete_old_read(conn: &mut SqliteConnection, cutoff: &str) -> R<u64> {
    sqlx::query("DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < ?")
        .bind(cutoff)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Deletes everything beyond the newest `keep` rows per user; the count removed.
pub async fn delete_over_cap(conn: &mut SqliteConnection, keep: i64) -> R<u64> {
    // -- dialect: sqlite (rowid in the window order)
    sqlx::query(
        "DELETE FROM notifications WHERE id IN (\
           SELECT id FROM (\
             SELECT id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS n FROM notifications\
           ) WHERE n > ?\
         )",
    )
    .bind(keep)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}
