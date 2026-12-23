//! Queries of the project leases (`services/leases.ts`): `project_leases` (the holder) and `project_lease_waiters` (the
//! FIFO queue). The leader lease (`leader.rs`) uses the separate `leases` table and shares nothing with these.

use crate::rows::{AgentsRow, ProjectLeaseWaitersRow, ProjectLeasesRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `ids` as the JSON array `json_each` reads (an `IN` list of any length with one bind).
fn json_ids(ids: &[String]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".into())
}

pub async fn lease(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<ProjectLeasesRow>> {
    sqlx::query_as("SELECT * FROM project_leases WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// Waiter rows in FIFO order (enqueued_at, ties: insertion order).
pub async fn waiters(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Vec<ProjectLeaseWaitersRow>> {
    // -- dialect: sqlite (rowid as the insertion-order tie-break)
    sqlx::query_as(
        "SELECT * FROM project_lease_waiters WHERE project_id = ? AND name = ? ORDER BY enqueued_at ASC, rowid ASC",
    )
    .bind(project_id)
    .bind(name)
    .fetch_all(conn)
    .await
}

pub async fn agents_by_ids(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<AgentsRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // -- dialect: sqlite (json_each as an IN list)
    sqlx::query_as("SELECT * FROM agents WHERE id IN (SELECT value FROM json_each(?))")
        .bind(json_ids(ids))
        .fetch_all(conn)
        .await
}

/// `(task id, task key)` of the given tasks (`taskKeySql`).
pub async fn task_keys(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> R<Vec<(String, Option<String>)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // -- dialect: sqlite (json_each as an IN list)
    sqlx::query_as(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number \
         FROM tasks t WHERE t.id IN (SELECT value FROM json_each(?))",
    )
    .bind(json_ids(ids))
    .fetch_all(conn)
    .await
}

/// The id of live task `id` in `project_id`.
pub async fn live_task_by_id(
    conn: &mut SqliteConnection,
    project_id: &str,
    id: &str,
) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT id FROM tasks WHERE id = ? AND project_id = ? AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

/// The id of the live task `<project_key>-<number>` in `project_id` (key compared case-insensitively).
pub async fn live_task_by_key(
    conn: &mut SqliteConnection,
    project_id: &str,
    project_key: &str,
    number: i64,
) -> R<Option<String>> {
    // -- dialect: sqlite (COLLATE NOCASE)
    sqlx::query_scalar(
        "SELECT t.id FROM tasks t INNER JOIN projects p ON p.id = t.project_id \
         WHERE p.key = ? COLLATE NOCASE AND t.number = ? AND t.project_id = ? AND t.deleted_at IS NULL",
    )
    .bind(project_key)
    .bind(number)
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert_lease(conn: &mut SqliteConnection, r: &ProjectLeasesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO project_leases (project_id, name, holder_agent_id, task_id, note, ttl_seconds, acquired_at, renewed_at, expires_at, process_bound) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.holder_agent_id)
    .bind(&r.task_id)
    .bind(&r.note)
    .bind(r.ttl_seconds)
    .bind(&r.acquired_at)
    .bind(&r.renewed_at)
    .bind(&r.expires_at)
    .bind(r.process_bound)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Renews the lease: new TTL, times and `process_bound`; `task_id` / `note` replace the stored ones only when `Some`.
#[allow(clippy::too_many_arguments)]
pub async fn renew_lease(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
    ttl_seconds: i64,
    renewed_at: &str,
    expires_at: &str,
    task_id: Option<&str>,
    note: Option<&str>,
    process_bound: bool,
) -> R<()> {
    sqlx::query(
        "UPDATE project_leases SET ttl_seconds = ?, renewed_at = ?, expires_at = ?, process_bound = ?, \
         task_id = COALESCE(?, task_id), note = COALESCE(?, note) WHERE project_id = ? AND name = ?",
    )
    .bind(ttl_seconds)
    .bind(renewed_at)
    .bind(expires_at)
    .bind(process_bound)
    .bind(task_id)
    .bind(note)
    .bind(project_id)
    .bind(name)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete_lease(conn: &mut SqliteConnection, project_id: &str, name: &str) -> R<()> {
    sqlx::query("DELETE FROM project_leases WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn insert_waiter(conn: &mut SqliteConnection, r: &ProjectLeaseWaitersRow) -> R<()> {
    sqlx::query(
        "INSERT INTO project_lease_waiters (id, project_id, name, agent_id, task_id, note, ttl_seconds, enqueued_at, seen_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.agent_id)
    .bind(&r.task_id)
    .bind(&r.note)
    .bind(r.ttl_seconds)
    .bind(&r.enqueued_at)
    .bind(&r.seen_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// A queued caller called again: refresh `seen_at`; TTL, task and note replace the stored ones only when `Some`.
pub async fn update_waiter(
    conn: &mut SqliteConnection,
    id: &str,
    seen_at: &str,
    ttl_seconds: Option<i64>,
    task_id: Option<&str>,
    note: Option<&str>,
) -> R<()> {
    sqlx::query(
        "UPDATE project_lease_waiters SET seen_at = ?, ttl_seconds = COALESCE(?, ttl_seconds), \
         task_id = COALESCE(?, task_id), note = COALESCE(?, note) WHERE id = ?",
    )
    .bind(seen_at)
    .bind(ttl_seconds)
    .bind(task_id)
    .bind(note)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Refreshes `agent_id`'s waiter `seen_at` when it is at or before `cutoff` (a throttled long-poll heartbeat).
pub async fn refresh_seen(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
    agent_id: &str,
    seen_at: &str,
    cutoff: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_lease_waiters SET seen_at = ? \
         WHERE project_id = ? AND name = ? AND agent_id = ? AND seen_at <= ?",
    )
    .bind(seen_at)
    .bind(project_id)
    .bind(name)
    .bind(agent_id)
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete_waiters(conn: &mut SqliteConnection, ids: &[String]) -> R<()> {
    if ids.is_empty() {
        return Ok(());
    }
    // -- dialect: sqlite (json_each as an IN list)
    sqlx::query("DELETE FROM project_lease_waiters WHERE id IN (SELECT value FROM json_each(?))")
        .bind(json_ids(ids))
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn held_by(conn: &mut SqliteConnection, agent_id: &str) -> R<Vec<ProjectLeasesRow>> {
    sqlx::query_as("SELECT * FROM project_leases WHERE holder_agent_id = ?")
        .bind(agent_id)
        .fetch_all(conn)
        .await
}

pub async fn waiting_of(
    conn: &mut SqliteConnection,
    agent_id: &str,
) -> R<Vec<ProjectLeaseWaitersRow>> {
    sqlx::query_as("SELECT * FROM project_lease_waiters WHERE agent_id = ?")
        .bind(agent_id)
        .fetch_all(conn)
        .await
}

/// Every lease name of the project with a holder row or a waiter row (unsorted, unique).
pub async fn names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT name FROM project_leases WHERE project_id = ? \
         UNION SELECT name FROM project_lease_waiters WHERE project_id = ?",
    )
    .bind(project_id)
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Leases of every project with `expires_at <= now_iso`.
pub async fn expired(conn: &mut SqliteConnection, now_iso: &str) -> R<Vec<ProjectLeasesRow>> {
    sqlx::query_as("SELECT * FROM project_leases WHERE expires_at <= ?")
        .bind(now_iso)
        .fetch_all(conn)
        .await
}

pub async fn all_waiters(conn: &mut SqliteConnection) -> R<Vec<ProjectLeaseWaitersRow>> {
    sqlx::query_as("SELECT * FROM project_lease_waiters")
        .fetch_all(conn)
        .await
}
