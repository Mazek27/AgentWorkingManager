//! Port of `packages/server/src/leader.ts`: the `leases` table is the lock a Node and a Rust process share during the
//! cutover (ADR-6), so the row shape (`name`, `holder`, `expires_at` as `Date.toISOString()` text) and the timing
//! rules (compare ISO text, take over when `expires_at <= now`, ttl 15 s, renew 5 s) are the Node ones.

use crate::log::logger;
use awm_db::Db;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::json;
use sqlx::SqlitePool;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::JoinHandle;

pub const LEADER_LEASE_NAME: &str = "leader";
pub const LEADER_LEASE_TTL_MS: i64 = 15_000;
pub const LEADER_LEASE_RENEW_MS: u64 = 5_000;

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

/// Takes `name` for `holder` until `now_ms + ttl_ms` in one statement: inserts it when absent, renews it when `holder`
/// already has it, takes it over when it expired. Returns whether `holder` holds the lease now.
pub async fn acquire_lease(
    pool: &SqlitePool,
    name: &str,
    holder: &str,
    ttl_ms: i64,
    now_ms: i64,
) -> Result<bool, sqlx::Error> {
    let r = sqlx::query(
        "INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
         WHERE leases.holder = excluded.holder OR leases.expires_at <= ?",
    )
    .bind(name)
    .bind(holder)
    .bind(iso(now_ms + ttl_ms))
    .bind(iso(now_ms))
    .execute(pool)
    .await?;
    Ok(r.rows_affected() > 0)
}

/// Deletes `name` if `holder` has it (another process then acquires it on its next renew).
pub async fn release_lease(
    pool: &SqlitePool,
    name: &str,
    holder: &str,
) -> Result<bool, sqlx::Error> {
    let r = sqlx::query("DELETE FROM leases WHERE name = ? AND holder = ?")
        .bind(name)
        .bind(holder)
        .execute(pool)
        .await?;
    Ok(r.rows_affected() > 0)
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

/// Cron variant of `claim_due`: `seed_due_at`, then, when the due time has passed, moves it to `next_iso` for `holder`
/// and returns true. One IMMEDIATE transaction, so exactly one of several processes wins a due run.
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

/// Due time of a job that runs at most once per `every_ms` across every process sharing the DB (`seedDue` + `claimDue`).
pub async fn claim_due<E: Send + 'static>(
    db: &Db<E>,
    name: &str,
    holder: &str,
    every_ms: i64,
    now_ms: i64,
) -> Result<bool, sqlx::Error> {
    claim_due_at(db, name, holder, &iso(now_ms + every_ms), now_ms).await
}

type Callback = Arc<dyn Fn() + Send + Sync>;

pub struct LeaderLeaseOptions {
    /// Called when this process becomes the leader (also right away, from `start_leader_lease`).
    pub on_acquire: Callback,
    /// Called when this process stops being the leader (lost the lease, or `release()`).
    pub on_lose: Callback,
    pub name: String,
    pub holder: String,
    pub ttl_ms: i64,
    pub renew: Duration,
    /// Clock in epoch ms (tests).
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl LeaderLeaseOptions {
    pub fn new(on_acquire: Callback, on_lose: Callback) -> Self {
        Self {
            on_acquire,
            on_lose,
            name: LEADER_LEASE_NAME.into(),
            holder: process_holder_id(),
            ttl_ms: LEADER_LEASE_TTL_MS,
            renew: Duration::from_millis(LEADER_LEASE_RENEW_MS),
            now: Arc::new(now_ms),
        }
    }
}

struct Inner {
    pool: SqlitePool,
    opts: LeaderLeaseOptions,
    leader: AtomicBool,
    expires_at: AtomicI64,
    stopped: AtomicBool,
    /// Serialises ticks and `release` so a tick never re-acquires after release.
    gate: tokio::sync::Mutex<()>,
}

pub struct LeaderLease {
    inner: Arc<Inner>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl Inner {
    async fn tick(&self) {
        let _g = self.gate.lock().await;
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let at = (self.opts.now)();
        let leader = self.leader.load(Ordering::SeqCst);
        let holds = match acquire_lease(
            &self.pool,
            &self.opts.name,
            &self.opts.holder,
            self.opts.ttl_ms,
            at,
        )
        .await
        {
            Ok(h) => {
                if h {
                    self.expires_at
                        .store(at + self.opts.ttl_ms, Ordering::SeqCst);
                }
                h
            }
            Err(err) => {
                logger("server").error("leader lease failed", json!({"err": err.to_string()}));
                // A failed attempt (e.g. SQLITE_BUSY) keeps the leader until the lease it last wrote expires.
                leader && at < self.expires_at.load(Ordering::SeqCst)
            }
        };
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
pub async fn start_leader_lease(pool: SqlitePool, opts: LeaderLeaseOptions) -> LeaderLease {
    let renew = opts.renew;
    let inner = Arc::new(Inner {
        pool,
        opts,
        leader: AtomicBool::new(false),
        expires_at: AtomicI64::new(0),
        stopped: AtomicBool::new(false),
        gate: tokio::sync::Mutex::new(()),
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
    pub fn holder(&self) -> &str {
        &self.inner.opts.holder
    }

    pub fn is_leader(&self) -> bool {
        self.inner.leader.load(Ordering::SeqCst)
    }

    /// One acquire / renew attempt now (tests).
    pub async fn tick(&self) {
        self.inner.tick().await;
    }

    /// Stops renewing, calls `on_lose` if leading and deletes the row so another process takes over. Idempotent.
    pub async fn release(&self) {
        let _g = self.inner.gate.lock().await;
        if self.inner.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(t) = self.task.lock().ok().and_then(|mut t| t.take()) {
            t.abort();
        }
        if self.inner.leader.swap(false, Ordering::SeqCst) {
            (self.inner.opts.on_lose)();
        }
        let o = &self.inner.opts;
        if let Err(err) = release_lease(&self.inner.pool, &o.name, &o.holder).await {
            logger("server").error("leader lease failed", json!({"err": err.to_string()}));
        }
    }
}

#[cfg(test)]
mod tests;
