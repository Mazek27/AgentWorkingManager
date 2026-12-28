//! Which server process runs the background jobs: the one that holds a session advisory lock on a dedicated connection.
//! PostgreSQL frees the lock when that connection ends. The `leases` table holds the due times of jobs that run once
//! for all processes ([`seed_due_at`], [`claim_due_at`]).

use crate::log::logger;
use awm_db::Db;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::json;
use sqlx::{Connection, PgConnection, PgPool};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::JoinHandle;

pub const LEADER_LEASE_RENEW_MS: u64 = 5_000;

// "awm-lead": the advisory lock of the leader; distinct from the ones in `awm-db` ("awm-migr", "awm-evnt").
const LOCK: i64 = 0x6177_6d2d_6c65_6164;

// The server's default keepalive finds a leader host that vanished only after two hours. About 15 s,
// longer than the leader itself needs to notice (one renew interval plus the timeout of the check).
const KEEPALIVE: &str = "SET tcp_keepalives_idle = 5; SET tcp_keepalives_interval = 5; \
    SET tcp_keepalives_count = 2; SET tcp_user_timeout = 15000";

/// `Date.toISOString()`: `2026-01-02T03:04:05.678Z`.
pub fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn host_name() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "localhost".into())
}

/// Holder id unique per process: host (the container id under Docker) + pid + a random suffix.
pub fn process_holder_id() -> String {
    format!(
        "{}:{}:{}",
        host_name(),
        std::process::id(),
        nanoid::nanoid!(8)
    )
}

/// Stores the next due time of a job in a `leases` row (`expires_at`) when absent, and pulls a later one in.
pub async fn seed_due_at(
    conn: &mut awm_db::Conn,
    name: &str,
    holder: &str,
    next_iso: &str,
) -> Result<(), sqlx::Error> {
    awm_db::query(
        "INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    )
    .bind(name)
    .bind(holder)
    .bind(next_iso)
    .execute(&mut *conn)
    .await?;
    awm_db::query("UPDATE leases SET expires_at = ? WHERE name = ? AND expires_at > ?")
        .bind(next_iso)
        .bind(name)
        .bind(next_iso)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// `seed_due_at`, then, when the due time has passed, moves it to `next_iso` for `holder`
/// and returns true. One write transaction, so exactly one of several processes wins a due run.
pub async fn claim_due_at<E: Send + 'static>(
    db: &Db<E>,
    name: &str,
    holder: &str,
    next_iso: &str,
    now_ms: i64,
) -> Result<bool, sqlx::Error> {
    let (name, holder, next) = (name.to_string(), holder.to_string(), next_iso.to_string());
    db.mutate(|tx| {
        Box::pin(async move {
            seed_due_at(tx.conn(), &name, &holder, &next).await?;
            let r = awm_db::query(
                "UPDATE leases SET holder = ?, expires_at = ? WHERE name = ? AND expires_at <= ?",
            )
            .bind(&holder)
            .bind(&next)
            .bind(&name)
            .bind(iso(now_ms))
            .execute(tx.conn())
            .await?;
            Ok::<_, sqlx::Error>(r.rows_affected() > 0)
        })
    })
    .await
}

type Callback = Arc<dyn Fn() + Send + Sync>;

pub struct LeaderLeaseOptions {
    /// Called when this process becomes the leader (also right away, from `start_leader_lease`).
    pub on_acquire: Callback,
    /// Called when this process stops being the leader (lost the lease, or `release()`).
    pub on_lose: Callback,
    /// Time between attempts, and the longest one attempt may take.
    pub renew: Duration,
}

impl LeaderLeaseOptions {
    pub fn new(on_acquire: Callback, on_lose: Callback) -> Self {
        Self {
            on_acquire,
            on_lose,
            renew: Duration::from_millis(LEADER_LEASE_RENEW_MS),
        }
    }
}

struct Inner {
    pool: PgPool,
    opts: LeaderLeaseOptions,
    leader: AtomicBool,
    stopped: AtomicBool,
    /// Serialises ticks and `release` so a tick never re-acquires after release. Holds the connection that
    /// has the lock, `Some` only while leading.
    gate: tokio::sync::Mutex<Option<PgConnection>>,
}

pub struct LeaderLease {
    inner: Arc<Inner>,
    task: Mutex<Option<JoinHandle<()>>>,
}

fn log_failure(err: &dyn std::fmt::Display) {
    logger("server").error("leader lease failed", json!({"err": err.to_string()}));
}

/// One attempt to take the lock, at most `limit` long: the connection that holds it now, `None` when another process
/// has it.
async fn try_lock(pool: &PgPool, limit: Duration) -> Result<Option<PgConnection>, sqlx::Error> {
    let mut conn = None;
    let attempt = tokio::time::timeout(limit, async {
        let c = conn.insert(pool.acquire().await?);
        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
            .bind(LOCK)
            .fetch_one(&mut **c)
            .await?;
        if locked {
            sqlx::raw_sql(KEEPALIVE).execute(&mut **c).await?;
        }
        Ok(locked)
    })
    .await
    .unwrap_or(Err(sqlx::Error::PoolTimedOut));
    if let Ok(false) = attempt {
        return Ok(None); // back to the pool
    }
    // Detached also on an error: the lock may have been granted, and must not get into the pool.
    let conn = conn.map(|c| c.detach());
    attempt.map(|_| conn)
}

/// Whether the session that has the lock is still there.
async fn alive(conn: &mut PgConnection, limit: Duration) -> bool {
    match tokio::time::timeout(limit, conn.ping()).await {
        Ok(Ok(())) => true,
        Ok(Err(err)) => {
            log_failure(&err);
            false
        }
        Err(err) => {
            log_failure(&err);
            false
        }
    }
}

impl Inner {
    async fn tick(&self) {
        let mut conn = self.gate.lock().await;
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let leader = self.leader.load(Ordering::SeqCst);
        match conn.as_mut() {
            // Lost: the next tick competes again.
            Some(c) => {
                if !alive(c, self.opts.renew).await {
                    *conn = None;
                }
            }
            None => {
                *conn = try_lock(&self.pool, self.opts.renew)
                    .await
                    .unwrap_or_else(|err| {
                        log_failure(&err);
                        None
                    });
            }
        }
        let holds = conn.is_some();
        if holds && !leader {
            self.leader.store(true, Ordering::SeqCst);
            (self.opts.on_acquire)();
        } else if !holds && leader {
            self.leader.store(false, Ordering::SeqCst);
            (self.opts.on_lose)();
        }
    }
}

/// Keeps trying to hold the lease: one attempt before returning (a single process leads immediately), then one per
/// `renew`. Needs a tokio runtime.
pub async fn start_leader_lease(pool: &PgPool, opts: LeaderLeaseOptions) -> LeaderLease {
    let renew = opts.renew;
    let inner = Arc::new(Inner {
        pool: pool.clone(),
        opts,
        leader: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
        gate: tokio::sync::Mutex::new(None),
    });
    inner.tick().await;
    let i = inner.clone();
    let task = tokio::spawn(async move {
        let mut t = tokio::time::interval_at(tokio::time::Instant::now() + renew, renew);
        loop {
            t.tick().await;
            i.tick().await;
        }
    });
    LeaderLease {
        inner,
        task: Mutex::new(Some(task)),
    }
}

impl LeaderLease {
    pub fn is_leader(&self) -> bool {
        self.inner.leader.load(Ordering::SeqCst)
    }

    /// One acquire / renew attempt now (tests).
    pub async fn tick(&self) {
        self.inner.tick().await;
    }

    /// Stops renewing, calls `on_lose` if leading and closes the connection so another process
    /// takes over. Idempotent.
    pub async fn release(&self) {
        let mut conn = self.inner.gate.lock().await;
        if self.inner.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(t) = self.task.lock().ok().and_then(|mut t| t.take()) {
            t.abort();
        }
        if self.inner.leader.swap(false, Ordering::SeqCst) {
            (self.inner.opts.on_lose)();
        }
        if let Some(c) = conn.take() {
            // A failed or late close has dropped the socket, which frees the lock too.
            let _ = tokio::time::timeout(self.inner.opts.renew, c.close()).await;
        }
    }
}

#[cfg(test)]
mod tests;
