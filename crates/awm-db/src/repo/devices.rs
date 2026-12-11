//! Queries of the `devices` service (`services/devices.ts`): devices, their host sessions and one-time callback codes.
//! Only hashes of tokens, secrets and codes are stored. Timestamps are ISO strings made by the service.

use crate::rows::{DeviceCodesRow, DeviceSessionsRow, DevicesRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn find(conn: &mut SqliteConnection, id: &str) -> R<Option<DevicesRow>> {
    sqlx::query_as("SELECT * FROM devices WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn by_token_hash(conn: &mut SqliteConnection, hash: &str) -> R<Option<DevicesRow>> {
    sqlx::query_as("SELECT * FROM devices WHERE token_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

pub async fn by_request_secret_hash(
    conn: &mut SqliteConnection,
    hash: &str,
) -> R<Option<DevicesRow>> {
    sqlx::query_as("SELECT * FROM devices WHERE request_secret_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

/// Pending devices first, then newest first.
pub async fn list(conn: &mut SqliteConnection) -> R<Vec<DevicesRow>> {
    sqlx::query_as(
        "SELECT * FROM devices ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC",
    )
    .fetch_all(conn)
    .await
}

pub async fn count_pending(conn: &mut SqliteConnection) -> R<i64> {
    sqlx::query_scalar("SELECT count(*) FROM devices WHERE status = 'pending'")
        .fetch_one(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, row: &DevicesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO devices (id, name, status, user_id, token_hash, request_secret_hash, created_at, approved_at, \
         approved_by_user_id, token_issued_at, rejected_at, revoked_at, last_seen_at, last_ip, user_agent) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.name)
    .bind(&row.status)
    .bind(&row.user_id)
    .bind(&row.token_hash)
    .bind(&row.request_secret_hash)
    .bind(&row.created_at)
    .bind(&row.approved_at)
    .bind(&row.approved_by_user_id)
    .bind(&row.token_issued_at)
    .bind(&row.rejected_at)
    .bind(&row.revoked_at)
    .bind(&row.last_seen_at)
    .bind(&row.last_ip)
    .bind(&row.user_agent)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Stores the issued token hash and clears the request secret; only for an approved device without a token. Returns
/// the rows changed (0 = somebody else issued it first).
pub async fn issue_token(
    conn: &mut SqliteConnection,
    id: &str,
    token_hash: &str,
    ts: &str,
) -> R<u64> {
    sqlx::query(
        "UPDATE devices SET token_hash = ?, token_issued_at = ?, request_secret_hash = NULL \
         WHERE id = ? AND token_hash IS NULL AND status = 'approved'",
    )
    .bind(token_hash)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

pub async fn approve(
    conn: &mut SqliteConnection,
    id: &str,
    user_id: Option<&str>,
    ts: &str,
    approved_by: Option<&str>,
) -> R<()> {
    sqlx::query(
        "UPDATE devices SET status = 'approved', user_id = ?, approved_at = ?, approved_by_user_id = ? WHERE id = ?",
    )
    .bind(user_id)
    .bind(ts)
    .bind(approved_by)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn reject(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE devices SET status = 'rejected', rejected_at = ? WHERE id = ?")
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Marks the device revoked and drops its token hash.
pub async fn revoke(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE devices SET status = 'revoked', revoked_at = ?, token_hash = NULL WHERE id = ?",
    )
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn rename(conn: &mut SqliteConnection, id: &str, name: &str) -> R<()> {
    sqlx::query("UPDATE devices SET name = ? WHERE id = ?")
        .bind(name)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Deletes the device; its sessions and codes go with it (ON DELETE CASCADE).
pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM devices WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `last_seen_at` (and `last_ip` when given) of a device, only when it was not written since `cutoff`.
pub async fn touch(
    conn: &mut SqliteConnection,
    id: &str,
    ts: &str,
    ip: Option<&str>,
    cutoff: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE devices SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) \
         WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
    )
    .bind(ts)
    .bind(ip)
    .bind(id)
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(id, name)` of a user, for the `user` / `approvedBy` fields.
pub async fn user_name(conn: &mut SqliteConnection, id: &str) -> R<Option<(String, String)>> {
    sqlx::query_as("SELECT id, name FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(id, deactivated_at)` of a user.
pub async fn user_state(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT id, deactivated_at FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

// --- sessions

pub async fn sessions_of(
    conn: &mut SqliteConnection,
    device_id: &str,
) -> R<Vec<DeviceSessionsRow>> {
    sqlx::query_as("SELECT * FROM device_sessions WHERE device_id = ?")
        .bind(device_id)
        .fetch_all(conn)
        .await
}

pub async fn session_of_device(
    conn: &mut SqliteConnection,
    device_id: &str,
    session_id: &str,
) -> R<Option<DeviceSessionsRow>> {
    sqlx::query_as("SELECT * FROM device_sessions WHERE id = ? AND device_id = ?")
        .bind(session_id)
        .bind(device_id)
        .fetch_optional(conn)
        .await
}

pub async fn session_by_token_hash(
    conn: &mut SqliteConnection,
    hash: &str,
) -> R<Option<DeviceSessionsRow>> {
    sqlx::query_as("SELECT * FROM device_sessions WHERE token_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

pub async fn insert_session(conn: &mut SqliteConnection, row: &DeviceSessionsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO device_sessions (id, device_id, host, token_hash, created_at, last_seen_at, last_ip, revoked_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.device_id)
    .bind(&row.host)
    .bind(&row.token_hash)
    .bind(&row.created_at)
    .bind(&row.last_seen_at)
    .bind(&row.last_ip)
    .bind(&row.revoked_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn revoke_session(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE device_sessions SET revoked_at = ? WHERE id = ?")
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Revokes every live session of the device.
pub async fn revoke_sessions_of(conn: &mut SqliteConnection, device_id: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE device_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL",
    )
    .bind(ts)
    .bind(device_id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Revokes the live sessions of the device on `host`.
pub async fn revoke_host_sessions(
    conn: &mut SqliteConnection,
    device_id: &str,
    host: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE device_sessions SET revoked_at = ? WHERE device_id = ? AND host = ? AND revoked_at IS NULL",
    )
    .bind(ts)
    .bind(device_id)
    .bind(host)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `last_seen_at` (and `last_ip` when given) of a session, throttled like [`touch`].
pub async fn touch_session(
    conn: &mut SqliteConnection,
    id: &str,
    ts: &str,
    ip: Option<&str>,
    cutoff: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE device_sessions SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) \
         WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
    )
    .bind(ts)
    .bind(ip)
    .bind(id)
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- callback codes

pub async fn insert_code(conn: &mut SqliteConnection, row: &DeviceCodesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO device_codes (code_hash, device_id, host, rd, created_at, expires_at, used_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.code_hash)
    .bind(&row.device_id)
    .bind(&row.host)
    .bind(&row.rd)
    .bind(&row.created_at)
    .bind(&row.expires_at)
    .bind(&row.used_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn code_by_hash(conn: &mut SqliteConnection, hash: &str) -> R<Option<DeviceCodesRow>> {
    sqlx::query_as("SELECT * FROM device_codes WHERE code_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

/// Marks a code used; returns the rows changed (0 = already used).
pub async fn use_code(conn: &mut SqliteConnection, hash: &str, ts: &str) -> R<u64> {
    sqlx::query("UPDATE device_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
        .bind(ts)
        .bind(hash)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Deletes the codes created before `cutoff`; returns how many.
pub async fn sweep_codes(conn: &mut SqliteConnection, cutoff: &str) -> R<u64> {
    sqlx::query("DELETE FROM device_codes WHERE created_at < ?")
        .bind(cutoff)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}
