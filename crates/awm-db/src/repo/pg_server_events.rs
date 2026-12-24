//! The queries of [`super::server_events`] on PostgreSQL, where an insert also wakes the relays of all processes with
//! a `NOTIFY`.

use crate::rows::ServerEventsRow;
use sqlx::PgPool;

type R<T> = Result<T, sqlx::Error>;

/// `NOTIFY` channel of new rows; the message is the `seq` only (a `NOTIFY` message is limited to 8000 bytes).
pub const CHANNEL: &str = "awm_server_events";

// "awm-evnt": held from before `seq` is assigned until the commit, so rows become visible in `seq` order and a
// reader of `seq > last_seen` cannot skip a row that commits late (docs/plans/postgres-schema.md 1.4).
const LOCK: i64 = 0x6177_6d2d_6576_6e74;

pub async fn insert(
    pool: &PgPool,
    project_id: Option<&str>,
    origin: &str,
    payload: &str,
    created_at: &str,
) -> R<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(LOCK)
        .execute(&mut *tx)
        .await?;
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO server_events (project_id, origin, payload, created_at) VALUES ($1, $2, $3::json, $4) RETURNING seq",
    )
    .bind(project_id)
    .bind(origin)
    .bind(payload)
    .bind(created_at)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("SELECT pg_notify($1, $2)")
        .bind(CHANNEL)
        .bind(seq.to_string())
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

/// Highest `seq`, 0 for an empty table.
pub async fn max_seq(pool: &PgPool) -> R<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM server_events")
        .fetch_one(pool)
        .await
}

/// Rows after `seq`, oldest first.
pub async fn after(pool: &PgPool, seq: i64, limit: i64) -> R<Vec<ServerEventsRow>> {
    sqlx::query_as(
        "SELECT seq, project_id, origin, payload, created_at FROM server_events WHERE seq > $1 ORDER BY seq LIMIT $2",
    )
    .bind(seq)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// Deletes rows created before `cutoff` (ISO-8601 text compare); returns how many.
pub async fn prune(pool: &PgPool, cutoff: &str) -> R<u64> {
    sqlx::query("DELETE FROM server_events WHERE created_at < $1")
        .bind(cutoff)
        .execute(pool)
        .await
        .map(|r| r.rows_affected())
}
