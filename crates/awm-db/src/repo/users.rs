//! Queries of the `users` service (`services/users.ts`). Users are global (no project id), so no activity rows.

use crate::rows::UsersRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<UsersRow>> {
    sqlx::query_as("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The user named `name` (already trimmed), case-insensitively.
pub async fn by_name(conn: &mut SqliteConnection, name: &str) -> R<Option<UsersRow>> {
    // -- dialect: sqlite (COLLATE NOCASE; PostgreSQL: lower() = lower() or citext)
    sqlx::query_as("SELECT * FROM users WHERE name = ? COLLATE NOCASE")
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// The user holding the token with this sha256 hex (unique index).
pub async fn by_token_hash(conn: &mut SqliteConnection, hash: &str) -> R<Option<UsersRow>> {
    sqlx::query_as("SELECT * FROM users WHERE token_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

pub async fn bootstrap(conn: &mut SqliteConnection) -> R<Option<UsersRow>> {
    sqlx::query_as("SELECT * FROM users WHERE is_bootstrap = 1")
        .fetch_optional(conn)
        .await
}

/// Every user (deactivated ones too), by name case-insensitively.
pub async fn list(conn: &mut SqliteConnection) -> R<Vec<UsersRow>> {
    sqlx::query_as("SELECT * FROM users ORDER BY lower(name)")
        .fetch_all(conn)
        .await
}

/// Names of the active users, case-insensitively sorted: `activeUserNames` of `services/task-queries.ts`, kept here
/// because the users service is its main caller (task-queries may call this one).
pub async fn active_names(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM users WHERE deactivated_at IS NULL ORDER BY lower(name)")
        .fetch_all(conn)
        .await
}

pub async fn count_active_admins(conn: &mut SqliteConnection) -> R<i64> {
    sqlx::query_scalar("SELECT count(*) FROM users WHERE role = 'admin' AND deactivated_at IS NULL")
        .fetch_one(conn)
        .await
}

pub async fn has_active(conn: &mut SqliteConnection) -> R<bool> {
    let id: Option<String> =
        sqlx::query_scalar("SELECT id FROM users WHERE deactivated_at IS NULL LIMIT 1")
            .fetch_optional(conn)
            .await?;
    Ok(id.is_some())
}

pub async fn insert(conn: &mut SqliteConnection, row: &UsersRow) -> R<UsersRow> {
    sqlx::query_as(
        "INSERT INTO users (id, name, token_hash, role, is_bootstrap, created_at, last_seen_at, deactivated_at, email) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
    .bind(&row.id)
    .bind(&row.name)
    .bind(&row.token_hash)
    .bind(&row.role)
    .bind(row.is_bootstrap)
    .bind(&row.created_at)
    .bind(&row.last_seen_at)
    .bind(&row.deactivated_at)
    .bind(&row.email)
    .fetch_one(conn)
    .await
}

/// Writes the editable columns (`name`, `role`, `email`, `deactivated_at`) of `row` (the patched current row).
pub async fn update_profile(conn: &mut SqliteConnection, row: &UsersRow) -> R<UsersRow> {
    sqlx::query_as(
        "UPDATE users SET name = ?, role = ?, email = ?, deactivated_at = ? WHERE id = ? RETURNING *",
    )
    .bind(&row.name)
    .bind(&row.role)
    .bind(&row.email)
    .bind(&row.deactivated_at)
    .bind(&row.id)
    .fetch_one(conn)
    .await
}

pub async fn set_token_hash(conn: &mut SqliteConnection, id: &str, hash: &str) -> R<UsersRow> {
    sqlx::query_as("UPDATE users SET token_hash = ? WHERE id = ? RETURNING *")
        .bind(hash)
        .bind(id)
        .fetch_one(conn)
        .await
}

pub async fn clear_bootstrap(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("UPDATE users SET is_bootstrap = 0 WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Makes `id` the bootstrap user: the server token's hash, an active admin.
pub async fn make_bootstrap(conn: &mut SqliteConnection, id: &str, hash: &str) -> R<UsersRow> {
    sqlx::query_as(
        "UPDATE users SET token_hash = ?, is_bootstrap = 1, role = 'admin', deactivated_at = NULL WHERE id = ? RETURNING *",
    )
    .bind(hash)
    .bind(id)
    .fetch_one(conn)
    .await
}

/// Sets `last_seen_at = now` unless it is already at or after `cutoff` (one conditional UPDATE, no read-modify-write).
pub async fn touch_last_seen(
    conn: &mut SqliteConnection,
    id: &str,
    now: &str,
    cutoff: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
    )
    .bind(now)
    .bind(id)
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|_| ())
}
