//! Queries of the `webhooks` service (`services/webhooks.ts`): webhook configs, the delivery outbox and the few
//! rows of other tables it reads (project name, task / subtask title and status, user name, digest schedule).

use crate::rows::{WebhookDeliveriesRow, WebhooksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

// --- webhooks

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<WebhooksRow>> {
    sqlx::query_as("SELECT * FROM webhooks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn count_in_project(conn: &mut SqliteConnection, project_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM webhooks WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(conn)
        .await
}

/// By creation time; `rowid` breaks ties of one millisecond.
pub async fn list_in_project(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<WebhooksRow>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as("SELECT * FROM webhooks WHERE project_id = ? ORDER BY created_at ASC, rowid ASC")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The enabled project-wide (not personal) webhooks: the targets of the activity outbox.
pub async fn enabled_shared(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<WebhooksRow>> {
    sqlx::query_as(
        "SELECT * FROM webhooks WHERE project_id = ? AND enabled = 1 AND user_id IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// The enabled personal webhooks of `user_id` in the project (targets of routed notifications).
pub async fn enabled_personal(
    conn: &mut SqliteConnection,
    project_id: &str,
    user_id: &str,
) -> R<Vec<WebhooksRow>> {
    sqlx::query_as("SELECT * FROM webhooks WHERE project_id = ? AND enabled = 1 AND user_id = ?")
        .bind(project_id)
        .bind(user_id)
        .fetch_all(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &WebhooksRow) -> R<()> {
    sqlx::query(
        "INSERT INTO webhooks (id, project_id, name, url, format, events, to_statuses, secret, headers, enabled, \
         consecutive_failures, disabled_reason, created_at, updated_at, user_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.url)
    .bind(&r.format)
    .bind(&r.events)
    .bind(&r.to_statuses)
    .bind(&r.secret)
    .bind(&r.headers)
    .bind(r.enabled)
    .bind(r.consecutive_failures)
    .bind(&r.disabled_reason)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.user_id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes every editable column of `r` (the service diffs first and passes the merged row).
pub async fn update(conn: &mut SqliteConnection, r: &WebhooksRow) -> R<()> {
    sqlx::query(
        "UPDATE webhooks SET name = ?, url = ?, format = ?, events = ?, to_statuses = ?, secret = ?, headers = ?, \
         enabled = ?, consecutive_failures = ?, disabled_reason = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.url)
    .bind(&r.format)
    .bind(&r.events)
    .bind(&r.to_statuses)
    .bind(&r.secret)
    .bind(&r.headers)
    .bind(r.enabled)
    .bind(r.consecutive_failures)
    .bind(&r.disabled_reason)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM webhooks WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_consecutive_failures(
    conn: &mut SqliteConnection,
    id: &str,
    failures: i64,
) -> R<()> {
    sqlx::query("UPDATE webhooks SET consecutive_failures = ? WHERE id = ?")
        .bind(failures)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn auto_disable(
    conn: &mut SqliteConnection,
    id: &str,
    failures: i64,
    reason: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE webhooks SET consecutive_failures = ?, enabled = 0, disabled_reason = ?, updated_at = ? WHERE id = ?",
    )
    .bind(failures)
    .bind(reason)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- rows of other tables

/// `(id, name)` of the project.
pub async fn project_ref(conn: &mut SqliteConnection, id: &str) -> R<Option<(String, String)>> {
    sqlx::query_as("SELECT id, name FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn user_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(title, status, in the trash)` of a task.
pub async fn task_entity(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, String, bool)>> {
    sqlx::query_as("SELECT title, status, deleted_at IS NOT NULL FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(title, status, in the trash)` of a subtask.
pub async fn subtask_entity(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, String, bool)>> {
    sqlx::query_as("SELECT title, status, deleted_at IS NOT NULL FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Whether the project's digest schedule names this webhook (it cascades away with the webhook).
pub async fn has_digest(conn: &mut SqliteConnection, webhook_id: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM project_digests WHERE webhook_id = ?")
        .bind(webhook_id)
        .fetch_one(conn)
        .await?;
    Ok(n > 0)
}

/// The notice that survives the deleted webhook's digest schedule until dismissed.
pub async fn upsert_digest_notice(
    conn: &mut SqliteConnection,
    project_id: &str,
    webhook_name: &str,
    created_at: &str,
) -> R<()> {
    // -- dialect: sqlite (ON CONFLICT upsert syntax also exists in PostgreSQL; kept for the grep)
    sqlx::query(
        "INSERT INTO project_digest_notices (project_id, reason, webhook_name, created_at) \
         VALUES (?, 'webhook_deleted', ?, ?) \
         ON CONFLICT (project_id) DO UPDATE SET reason = excluded.reason, webhook_name = excluded.webhook_name, \
         created_at = excluded.created_at",
    )
    .bind(project_id)
    .bind(webhook_name)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- deliveries

pub async fn get_delivery(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<WebhookDeliveriesRow>> {
    sqlx::query_as("SELECT * FROM webhook_deliveries WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(status, last_attempt_at, created_at, response_status)` of the newest delivery.
pub async fn last_delivery(
    conn: &mut SqliteConnection,
    webhook_id: &str,
) -> R<Option<(String, Option<String>, String, Option<i64>)>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as(
        "SELECT status, last_attempt_at, created_at, response_status FROM webhook_deliveries \
         WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(webhook_id)
    .fetch_optional(conn)
    .await
}

/// Newest first, optionally of one status.
pub async fn list_deliveries(
    conn: &mut SqliteConnection,
    webhook_id: &str,
    status: Option<&str>,
    limit: i64,
) -> R<Vec<WebhookDeliveriesRow>> {
    // -- dialect: sqlite (rowid)
    match status {
        Some(s) => {
            sqlx::query_as(
                "SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND status = ? \
             ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .bind(webhook_id)
            .bind(s)
            .bind(limit)
            .fetch_all(conn)
            .await
        }
        None => {
            sqlx::query_as(
                "SELECT * FROM webhook_deliveries WHERE webhook_id = ? \
             ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .bind(webhook_id)
            .bind(limit)
            .fetch_all(conn)
            .await
        }
    }
}

pub async fn insert_delivery(conn: &mut SqliteConnection, r: &WebhookDeliveriesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO webhook_deliveries (id, webhook_id, project_id, activity_id, event, envelope, status, attempts, \
         next_attempt_at, lease_until, last_attempt_at, response_status, response_snippet, error, duration_ms, \
         created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.webhook_id)
    .bind(&r.project_id)
    .bind(&r.activity_id)
    .bind(&r.event)
    .bind(&r.envelope)
    .bind(&r.status)
    .bind(r.attempts)
    .bind(&r.next_attempt_at)
    .bind(&r.lease_until)
    .bind(&r.last_attempt_at)
    .bind(r.response_status)
    .bind(&r.response_snippet)
    .bind(&r.error)
    .bind(r.duration_ms)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn count_pending(conn: &mut SqliteConnection, webhook_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND status = 'pending'",
    )
    .bind(webhook_id)
    .fetch_one(conn)
    .await
}

/// Pending deliveries of the webhook -> `failed` with `error`; returns how many.
pub async fn cancel_pending(
    conn: &mut SqliteConnection,
    webhook_id: &str,
    error: &str,
    ts: &str,
) -> R<u64> {
    sqlx::query(
        "UPDATE webhook_deliveries SET status = 'failed', error = ?, next_attempt_at = NULL, updated_at = ? \
         WHERE webhook_id = ? AND status = 'pending'",
    )
    .bind(error)
    .bind(ts)
    .bind(webhook_id)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// `(status, count)` of the `pending`, `sending` and `failed` deliveries.
pub async fn queue_counts(conn: &mut SqliteConnection) -> R<Vec<(String, i64)>> {
    sqlx::query_as(
        "SELECT status, COUNT(*) FROM webhook_deliveries WHERE status IN ('pending', 'sending', 'failed') GROUP BY status",
    )
    .fetch_all(conn)
    .await
}

/// `failed` -> `pending` with a fresh attempt budget.
pub async fn reset_for_retry(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, lease_until = NULL, \
         response_status = NULL, response_snippet = NULL, error = NULL, duration_ms = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(ts)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Ids of the deliveries the dispatcher may lease now: at most one per webhook, none for a webhook that already has
/// one `sending`; disabled webhooks only send `ping`. Oldest due first.
pub async fn claim_due_ids(
    conn: &mut SqliteConnection,
    now_iso: &str,
    limit: i64,
) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid, ROW_NUMBER tie-break)
    sqlx::query_scalar(
        "SELECT id FROM (
           SELECT d.id AS id, d.next_attempt_at AS due, d.rowid AS rid,
                  ROW_NUMBER() OVER (PARTITION BY d.webhook_id ORDER BY d.next_attempt_at, d.rowid) AS rn
           FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
           WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND (w.enabled = 1 OR d.event = 'ping')
             AND NOT EXISTS (SELECT 1 FROM webhook_deliveries s WHERE s.webhook_id = d.webhook_id AND s.status = 'sending')
         ) WHERE rn = 1 ORDER BY due, rid LIMIT ?",
    )
    .bind(now_iso)
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn lease(conn: &mut SqliteConnection, id: &str, lease_until: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE webhook_deliveries SET status = 'sending', lease_until = ?, updated_at = ? WHERE id = ?",
    )
    .bind(lease_until)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The outcome of one attempt, as written to the delivery row.
#[derive(Debug, Clone)]
pub struct AttemptRow<'a> {
    pub status: &'a str,
    pub attempts: i64,
    pub next_attempt_at: Option<&'a str>,
    pub last_attempt_at: &'a str,
    pub response_status: Option<i64>,
    pub response_snippet: Option<&'a str>,
    pub error: Option<&'a str>,
    pub duration_ms: i64,
}

/// Stores an attempt (the lease is released).
pub async fn record_attempt(conn: &mut SqliteConnection, id: &str, a: &AttemptRow<'_>) -> R<()> {
    sqlx::query(
        "UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_attempt_at = ?, \
         lease_until = NULL, response_status = ?, response_snippet = ?, error = ?, duration_ms = ?, updated_at = ? \
         WHERE id = ?",
    )
    .bind(a.status)
    .bind(a.attempts)
    .bind(a.next_attempt_at)
    .bind(a.last_attempt_at)
    .bind(a.response_status)
    .bind(a.response_snippet)
    .bind(a.error)
    .bind(a.duration_ms)
    .bind(a.last_attempt_at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `sending` rows whose lease ran out -> `pending`; returns how many.
pub async fn recover_expired_leases(conn: &mut SqliteConnection, now_iso: &str) -> R<u64> {
    sqlx::query(
        "UPDATE webhook_deliveries SET status = 'pending', lease_until = NULL, updated_at = ? \
         WHERE status = 'sending' AND lease_until < ?",
    )
    .bind(now_iso)
    .bind(now_iso)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Finished deliveries created before `cutoff`.
pub async fn prune_older_than(conn: &mut SqliteConnection, cutoff: &str) -> R<u64> {
    sqlx::query(
        "DELETE FROM webhook_deliveries WHERE status IN ('success', 'failed') AND created_at < ?",
    )
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Finished deliveries beyond the newest `keep` of their webhook.
pub async fn prune_beyond_newest(conn: &mut SqliteConnection, keep: i64) -> R<u64> {
    // -- dialect: sqlite (rowid, ROW_NUMBER tie-break)
    sqlx::query(
        "DELETE FROM webhook_deliveries WHERE status IN ('success', 'failed') AND id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY webhook_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM webhook_deliveries
           ) WHERE rn > ?
         )",
    )
    .bind(keep)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Earliest ISO time the dispatcher has work: a due pending delivery or an expiring lease.
pub async fn next_wake(conn: &mut SqliteConnection) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT MIN(t) FROM (
           SELECT MIN(d.next_attempt_at) AS t FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
             WHERE d.status = 'pending' AND (w.enabled = 1 OR d.event = 'ping')
           UNION ALL
           SELECT MIN(lease_until) AS t FROM webhook_deliveries WHERE status = 'sending'
         )",
    )
    .fetch_one(conn)
    .await
}
