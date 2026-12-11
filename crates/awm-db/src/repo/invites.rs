//! Queries of the `invites` service (`services/invites.ts`).

use crate::rows::InvitesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<InvitesRow>> {
    sqlx::query_as("SELECT * FROM invites WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The invite holding the token with this sha256 hex (unique index).
pub async fn by_token_hash(conn: &mut SqliteConnection, hash: &str) -> R<Option<InvitesRow>> {
    sqlx::query_as("SELECT * FROM invites WHERE token_hash = ?")
        .bind(hash)
        .fetch_optional(conn)
        .await
}

/// Newest first; the rowid breaks ties of one millisecond.
pub async fn list_all(conn: &mut SqliteConnection) -> R<Vec<InvitesRow>> {
    // -- dialect: sqlite (rowid as the tie-break of one millisecond)
    sqlx::query_as("SELECT * FROM invites ORDER BY created_at DESC, rowid DESC")
        .fetch_all(conn)
        .await
}

/// The invites a user created, newest first.
pub async fn list_by_creator(conn: &mut SqliteConnection, user_id: &str) -> R<Vec<InvitesRow>> {
    // -- dialect: sqlite (rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT * FROM invites WHERE created_by = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(user_id)
    .fetch_all(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, row: &InvitesRow) -> R<InvitesRow> {
    sqlx::query_as(
        "INSERT INTO invites (id, token_hash, role, project_ids, email, created_by, created_at, expires_at, used_at, used_by_user_id, revoked_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
    .bind(&row.id)
    .bind(&row.token_hash)
    .bind(&row.role)
    .bind(&row.project_ids)
    .bind(&row.email)
    .bind(&row.created_by)
    .bind(&row.created_at)
    .bind(&row.expires_at)
    .bind(&row.used_at)
    .bind(&row.used_by_user_id)
    .bind(&row.revoked_at)
    .fetch_one(conn)
    .await
}

/// Marks the invite used unless it was used, revoked or expired meanwhile; returns the rows changed (0 = lost the
/// race). One conditional UPDATE, no read-modify-write.
pub async fn mark_used(
    conn: &mut SqliteConnection,
    id: &str,
    used_at: &str,
    user_id: &str,
) -> R<u64> {
    sqlx::query(
        "UPDATE invites SET used_at = ?, used_by_user_id = ? \
         WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    )
    .bind(used_at)
    .bind(user_id)
    .bind(id)
    .bind(used_at)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Resend: a new token hash and expiry; with `new_creator` `Some`, also the inviter (`Some(None)` = anonymous).
pub async fn rotate(
    conn: &mut SqliteConnection,
    id: &str,
    token_hash: &str,
    expires_at: &str,
    new_creator: Option<Option<&str>>,
) -> R<InvitesRow> {
    sqlx::query_as(
        "UPDATE invites SET token_hash = ?, expires_at = ?, created_by = CASE WHEN ? THEN ? ELSE created_by END \
         WHERE id = ? RETURNING *",
    )
    .bind(token_hash)
    .bind(expires_at)
    .bind(new_creator.is_some())
    .bind(new_creator.flatten())
    .bind(id)
    .fetch_one(conn)
    .await
}

pub async fn revoke(conn: &mut SqliteConnection, id: &str, at: &str) -> R<InvitesRow> {
    sqlx::query_as("UPDATE invites SET revoked_at = ? WHERE id = ? RETURNING *")
        .bind(at)
        .bind(id)
        .fetch_one(conn)
        .await
}

/// The name of a project, `None` when it no longer exists.
pub async fn project_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Ids of the projects the user owns (`project_members.role = 'owner'`).
pub async fn owned_project_ids(conn: &mut SqliteConnection, user_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT project_id FROM project_members WHERE user_id = ? AND role = 'owner'",
    )
    .bind(user_id)
    .fetch_all(conn)
    .await
}
