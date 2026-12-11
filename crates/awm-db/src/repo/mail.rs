//! Queries of the mail outbox (`services/mail.ts`): `mail_deliveries`.

use crate::rows::MailDeliveriesRow;
use sqlx::sqlite::SqliteRow;
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

const COLS: &str = MailDeliveriesRow::COLS;

pub async fn insert(conn: &mut SqliteConnection, r: &MailDeliveriesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO mail_deliveries (id, user_id, to_email, kind, project_id, payload, status, send_after, next_attempt_at, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.user_id)
    .bind(&r.to_email)
    .bind(&r.kind)
    .bind(&r.project_id)
    .bind(&r.payload)
    .bind(&r.status)
    .bind(&r.send_after)
    .bind(&r.next_attempt_at)
    .bind(&r.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<MailDeliveriesRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM mail_deliveries WHERE id = ?"
    )))
    .bind(id)
    .fetch_optional(conn)
    .await
}

/// `created_at` of the user's newest `test` mail (`rowid` breaks ties of one millisecond).
pub async fn last_test_created_at(conn: &mut SqliteConnection, user_id: &str) -> R<Option<String>> {
    // -- dialect: sqlite (rowid; PostgreSQL gets a sequence column)
    sqlx::query_scalar(
        "SELECT created_at FROM mail_deliveries WHERE user_id = ? AND kind = 'test' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(conn)
    .await
}

/// A due, pending, unleased row (an expired lease counts as free) with the owner's `deactivated_at`.
pub struct Claimable {
    pub row: MailDeliveriesRow,
    pub deactivated_at: Option<String>,
}

impl<'r> FromRow<'r, SqliteRow> for Claimable {
    fn from_row(row: &'r SqliteRow) -> R<Self> {
        Ok(Self {
            row: MailDeliveriesRow::from_row(row)?,
            deactivated_at: row.try_get("u_deactivated_at")?,
        })
    }
}

/// Due rows, oldest `next_attempt_at` first (`rowid` as tie-break), at most `limit`.
pub async fn claimable(
    conn: &mut SqliteConnection,
    now_iso: &str,
    limit: i64,
) -> R<Vec<Claimable>> {
    // -- dialect: sqlite (rowid; PostgreSQL gets a sequence column)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {}, u.deactivated_at AS u_deactivated_at FROM mail_deliveries m LEFT JOIN users u ON u.id = m.user_id \
         WHERE m.status = 'pending' AND m.next_attempt_at <= ?1 AND (m.lease_until IS NULL OR m.lease_until <= ?1) \
         ORDER BY m.next_attempt_at, m.rowid LIMIT ?2",
        COLS.split(", ").map(|c| format!("m.{c}")).collect::<Vec<_>>().join(", ")
    )))
    .bind(now_iso)
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn fail_deactivated(conn: &mut SqliteConnection, id: &str, error: &str) -> R<()> {
    sqlx::query(
        "UPDATE mail_deliveries SET status = 'failed', error = ?, next_attempt_at = NULL, lease_until = NULL WHERE id = ?",
    )
    .bind(error)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn lease(
    conn: &mut SqliteConnection,
    id: &str,
    lease_until: &str,
    batch_id: &str,
) -> R<()> {
    sqlx::query("UPDATE mail_deliveries SET lease_until = ?, batch_id = ? WHERE id = ?")
        .bind(lease_until)
        .bind(batch_id)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn pending_of_batch(
    conn: &mut SqliteConnection,
    batch_id: &str,
) -> R<Vec<MailDeliveriesRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLS} FROM mail_deliveries WHERE batch_id = ? AND status = 'pending'"
    )))
    .bind(batch_id)
    .fetch_all(conn)
    .await
}

/// The outcome of one attempt (`recordAttempt`): the lease is always dropped.
pub struct Attempt<'a> {
    pub status: &'a str,
    pub attempts: i64,
    pub last_attempt_at: &'a str,
    pub sent_at: Option<&'a str>,
    pub message_id: Option<&'a str>,
    pub error: Option<&'a str>,
    pub next_attempt_at: Option<&'a str>,
}

pub async fn record_attempt(conn: &mut SqliteConnection, id: &str, a: &Attempt<'_>) -> R<()> {
    // `sent_at` / `message_id` are only written by a success (a pending row has neither).
    sqlx::query(
        "UPDATE mail_deliveries SET status = ?, attempts = ?, last_attempt_at = ?, lease_until = NULL, \
         sent_at = COALESCE(?, sent_at), message_id = COALESCE(?, message_id), error = ?, next_attempt_at = ? WHERE id = ?",
    )
    .bind(a.status)
    .bind(a.attempts)
    .bind(a.last_attempt_at)
    .bind(a.sent_at)
    .bind(a.message_id)
    .bind(a.error)
    .bind(a.next_attempt_at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn recover_expired_leases(conn: &mut SqliteConnection, now_iso: &str) -> R<u64> {
    sqlx::query(
        "UPDATE mail_deliveries SET lease_until = NULL, batch_id = NULL WHERE status = 'pending' AND lease_until < ?",
    )
    .bind(now_iso)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Drops `sent` / `failed` rows created before `cutoff_iso`.
pub async fn prune(conn: &mut SqliteConnection, cutoff_iso: &str) -> R<u64> {
    sqlx::query("DELETE FROM mail_deliveries WHERE status IN ('sent', 'failed') AND created_at < ?")
        .bind(cutoff_iso)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Earliest time the dispatcher has work: a due row, or the end of a lease.
pub async fn next_wake_at(conn: &mut SqliteConnection) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT MIN(CASE WHEN lease_until IS NOT NULL AND lease_until > next_attempt_at THEN lease_until ELSE next_attempt_at END) \
         FROM mail_deliveries WHERE status = 'pending'",
    )
    .fetch_one(conn)
    .await
}

pub async fn count_status(conn: &mut SqliteConnection, status: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM mail_deliveries WHERE status = ?")
        .bind(status)
        .fetch_one(conn)
        .await
}

/// Failed rows whose last attempt (else creation) is at or after `since_iso`.
pub async fn failed_since(conn: &mut SqliteConnection, since_iso: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM mail_deliveries WHERE status = 'failed' AND COALESCE(last_attempt_at, created_at) >= ?",
    )
    .bind(since_iso)
    .fetch_one(conn)
    .await
}

/// `(created_at, rowid)` of a row: its place in the newest-first order.
pub async fn cursor_of(conn: &mut SqliteConnection, id: &str) -> R<Option<(String, i64)>> {
    // -- dialect: sqlite (rowid; PostgreSQL gets a sequence column)
    sqlx::query_as("SELECT created_at, rowid FROM mail_deliveries WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The log, newest first; `before` = cursor of the last row of the previous page.
pub async fn list(
    conn: &mut SqliteConnection,
    status: Option<&str>,
    before: Option<&(String, i64)>,
    limit: i64,
) -> R<Vec<MailDeliveriesRow>> {
    // -- dialect: sqlite (rowid; PostgreSQL gets a sequence column)
    let mut conds = Vec::new();
    if status.is_some() {
        conds.push("status = ?");
    }
    if before.is_some() {
        conds.push("(created_at < ? OR (created_at = ? AND rowid < ?))");
    }
    let wh = if conds.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conds.join(" AND "))
    };
    let sql = format!(
        "SELECT {COLS} FROM mail_deliveries {wh} ORDER BY created_at DESC, rowid DESC LIMIT ?"
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    if let Some(s) = status {
        q = q.bind(s);
    }
    if let Some((c, rid)) = before {
        q = q.bind(c).bind(c).bind(rid);
    }
    q.bind(limit).fetch_all(conn).await
}

/// `retry`: back to `pending` now with a fresh attempt budget, to `to_email`.
pub async fn reset_for_retry(
    conn: &mut SqliteConnection,
    id: &str,
    to_email: &str,
    now_iso: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE mail_deliveries SET status = 'pending', to_email = ?, attempts = 0, next_attempt_at = ?, lease_until = NULL, \
         batch_id = NULL, error = NULL, last_attempt_at = NULL WHERE id = ?",
    )
    .bind(to_email)
    .bind(now_iso)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}
