//! Queries of the Web Push subscriptions (`services/push.ts`): `push_subscriptions`.

use crate::rows::PushSubscriptionsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

const COLS: &str = PushSubscriptionsRow::COLS;

/// Insert, or replace keys / kinds / user of the row with the same endpoint and reset its failure state.
#[allow(clippy::too_many_arguments)]
pub async fn upsert(
    conn: &mut SqliteConnection,
    id: &str,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    kinds_json: &str,
    user_id: Option<&str>,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, kinds, user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, kinds = excluded.kinds, \
         user_id = excluded.user_id, updated_at = excluded.updated_at, last_error = NULL, consecutive_failures = 0",
    )
    .bind(id)
    .bind(endpoint)
    .bind(p256dh)
    .bind(auth)
    .bind(kinds_json)
    .bind(user_id)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn by_endpoint(
    conn: &mut SqliteConnection,
    endpoint: &str,
) -> R<Option<PushSubscriptionsRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM push_subscriptions WHERE endpoint = ?"
    )))
    .bind(endpoint)
    .fetch_optional(conn)
    .await
}

/// `true` when a row was deleted.
pub async fn delete_by_endpoint(conn: &mut SqliteConnection, endpoint: &str) -> R<bool> {
    sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = ?")
        .bind(endpoint)
        .execute(conn)
        .await
        .map(|r| r.rows_affected() > 0)
}

/// Anonymous subscriptions (no user) whose `kinds` list `kind`.
pub async fn anonymous_for_kind(
    conn: &mut SqliteConnection,
    kind: &str,
) -> R<Vec<PushSubscriptionsRow>> {
    // -- dialect: sqlite (json_each over the JSON text column)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM push_subscriptions WHERE user_id IS NULL \
         AND EXISTS (SELECT 1 FROM json_each(push_subscriptions.kinds) WHERE json_each.value = ?)"
    )))
    .bind(kind)
    .fetch_all(conn)
    .await
}

/// Ids of the active admins.
pub async fn active_admin_ids(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM users WHERE role = 'admin' AND deactivated_at IS NULL")
        .fetch_all(conn)
        .await
}

pub async fn anonymous(conn: &mut SqliteConnection) -> R<Vec<PushSubscriptionsRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM push_subscriptions WHERE user_id IS NULL"
    )))
    .fetch_all(conn)
    .await
}

pub async fn of_user(conn: &mut SqliteConnection, user_id: &str) -> R<Vec<PushSubscriptionsRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM push_subscriptions WHERE user_id = ?"
    )))
    .bind(user_id)
    .fetch_all(conn)
    .await
}

pub async fn record_success(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE push_subscriptions SET last_success_at = ?, last_error = NULL, consecutive_failures = 0 WHERE id = ?",
    )
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn record_failure(conn: &mut SqliteConnection, id: &str, error: &str) -> R<()> {
    sqlx::query(
        "UPDATE push_subscriptions SET last_error = ?, consecutive_failures = consecutive_failures + 1 WHERE id = ?",
    )
    .bind(error)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete_by_id(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM push_subscriptions WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}
