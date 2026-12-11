//! Queries of the cross-process event outbox (`server_events`, `event-relay.ts`). The Node server writes and reads
//! the same table during the blue/green switch, so columns and value formats must stay as Node has them.

use crate::rows::ServerEventsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn insert(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    origin: &str,
    payload: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO server_events (project_id, origin, payload, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(project_id)
    .bind(origin)
    .bind(payload)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Highest `seq`, 0 for an empty table.
pub async fn max_seq(conn: &mut SqliteConnection) -> R<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM server_events")
        .fetch_one(conn)
        .await
}

/// Rows after `seq`, oldest first.
pub async fn after(conn: &mut SqliteConnection, seq: i64, limit: i64) -> R<Vec<ServerEventsRow>> {
    sqlx::query_as(
        "SELECT seq, project_id, origin, payload, created_at FROM server_events WHERE seq > ? ORDER BY seq LIMIT ?",
    )
    .bind(seq)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Deletes rows created before `cutoff` (ISO-8601 text compare, as Node); returns how many.
pub async fn prune(conn: &mut SqliteConnection, cutoff: &str) -> R<u64> {
    sqlx::query("DELETE FROM server_events WHERE created_at < ?")
        .bind(cutoff)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}
