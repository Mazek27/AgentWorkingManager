//! PostgreSQL access of the server (ADR-7).
//!
//! # Model
//! * Reads use the pool ([`Db::pool`]) beside a writer.
//! * Every mutation goes through [`Db::mutate`]: a transaction that holds the advisory write lock, so writers run one
//!   at a time. Events queued with [`Tx::emit`] and callbacks queued with [`Tx::after_commit`] run only after the
//!   outermost commit and are dropped on rollback. Nested [`Tx::nested`] is a savepoint; on error only what it queued is
//!   dropped. Activity rows are plain inserts inside the closure. Event de-duplication / merging is a service concern:
//!   the sink gets the raw list in order.
//! * No embeddings (ADR-8).
//!
//! # SQL stays here
//! Services call repository functions of this crate; nothing outside it writes SQL.

pub mod backup;
pub mod backup_copy;
pub mod cols;
pub mod migrations;
pub mod pg_backup;
#[cfg(any(test, feature = "pgtest"))]
pub mod pgtest;
pub mod repo;
// First generated from the Node server's schema; kept out of rustfmt so its one-field-per-line layout stays.
#[rustfmt::skip]
pub mod rows;
mod sql;

pub use sql::{
    Conn, Decode, Done, IntoSql, Pool, Query, QueryAs, QueryScalar, Row, Target, Value, query,
    query_as, query_scalar, write_lock,
};

use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub use sqlx;

/// `SERVER_PROBE_TIMEOUT_MS` of the Node server.
pub const SERVER_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
// Writers are serialised, so this is for reads beside one writer.
const POOL_SIZE: u32 = 10;

/// The future a [`Db::mutate`] / [`Tx::nested`] closure returns (`Box::pin(async move { .. })`).
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
type After = Box<dyn FnOnce() + Send>;

/// `AWM_DB_PATH` or `~/.awm/awm.db`: no database, but the path that places the default backup directory beside it.
pub fn default_db_path() -> PathBuf {
    if let Some(p) = std::env::var_os("AWM_DB_PATH").filter(|p| !p.is_empty()) {
        return p.into();
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .unwrap_or_default();
    PathBuf::from(home).join(".awm").join("awm.db")
}

/// Database handle; `E` is the event type queued by mutations (`ServerEvent` in the server).
pub struct Db<E> {
    pool: Pool,
    /// One writer of this process at a time, so queued writers do not each hold a pooled connection.
    writer: Arc<tokio::sync::Mutex<()>>,
    sink: Arc<dyn Fn(Vec<E>) + Send + Sync>,
}

impl<E> Clone for Db<E> {
    fn clone(&self) -> Self {
        Self {
            pool: self.pool.clone(),
            writer: self.writer.clone(),
            sink: self.sink.clone(),
        }
    }
}

/// What [`Db::open`] was given is not a `postgres://` / `postgresql://` URL. It arrives as the source of a
/// [`sqlx::Error::Configuration`], for a caller that wants to say more (`downcast_ref`).
#[derive(Debug)]
pub struct NotPostgresUrl;

impl std::fmt::Display for NotPostgresUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("not a postgres:// or postgresql:// URL")
    }
}

impl std::error::Error for NotPostgresUrl {}

impl<E: Send + 'static> Db<E> {
    /// Opens the database at a `postgres://` / `postgresql://` URL; anything else is a [`NotPostgresUrl`] error.
    /// Migrations are not run here ([`Db::migrate`]).
    pub async fn open(url: &str) -> Result<Self, sqlx::Error> {
        if !is_pg_url(url) {
            return Err(sqlx::Error::Configuration(NotPostgresUrl.into()));
        }
        let pool = PgPoolOptions::new()
            .max_connections(POOL_SIZE)
            .connect(url)
            .await?;
        Ok(Self::from_pool(pool))
    }

    /// A handle on an already open pool.
    pub fn from_pool(pool: PgPool) -> Self {
        Self {
            pool: Pool(pool),
            writer: Arc::default(),
            sink: Arc::new(|_| {}),
        }
    }

    /// Where committed events go (called once per outermost commit, after its transaction ended).
    pub fn with_sink(mut self, sink: impl Fn(Vec<E>) + Send + Sync + 'static) -> Self {
        self.sink = Arc::new(sink);
        self
    }

    /// The pool for reads (never for writes: use [`Db::mutate`]).
    pub fn pool(&self) -> &Pool {
        &self.pool
    }

    /// Applies the pending migrations and returns their ids.
    pub async fn migrate(&self) -> Result<Vec<String>, sqlx::Error> {
        migrations::run_migrations(self.pool.pg()).await
    }

    /// Applied migrations this build does not know (a newer release ran them).
    pub async fn unknown_migrations(&self) -> Result<Vec<String>, sqlx::Error> {
        migrations::unknown_migrations(self.pool.pg()).await
    }

    /// Runs `f` in a transaction that is the only writer (the advisory lock of [`write_lock`]), so a check followed by
    /// a write stays correct. `Ok` commits, then the queued events reach the sink and the
    /// `after_commit` callbacks run (a panic in one is caught and does not reach the caller); `Err` rolls back and
    /// drops both. Write `|tx| Box::pin(async move { ... })`.
    pub async fn mutate<T, Er, F>(&self, f: F) -> Result<T, Er>
    where
        Er: From<sqlx::Error>,
        F: for<'a> FnOnce(&'a mut Tx<E>) -> BoxFut<'a, Result<T, Er>>,
    {
        let turn = self.writer.lock().await;
        let mut inner = Conn::Tx(self.pool.pg().begin().await?);
        write_lock(&mut inner).await?;
        let mut tx = Tx {
            inner,
            depth: 0,
            events: Vec::new(),
            after: Vec::new(),
        };
        let out = f(&mut tx).await;
        let Tx {
            inner,
            events,
            after,
            ..
        } = tx;
        match out {
            Ok(v) => {
                inner.commit().await?;
                // Before the sink and the callbacks: they may write.
                drop(turn);
                (self.sink)(events);
                for cb in after {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cb));
                }
                Ok(v)
            }
            Err(e) => {
                let _ = inner.rollback().await;
                Err(e)
            }
        }
    }
}

/// The open write transaction handed to [`Db::mutate`].
pub struct Tx<E> {
    inner: Conn,
    depth: u32,
    events: Vec<E>,
    after: Vec<After>,
}

impl<E: Send + 'static> Tx<E> {
    /// The connection of the transaction: `sqlx::query(..).execute(tx.conn())`.
    pub fn conn(&mut self) -> &mut Conn {
        &mut self.inner
    }

    /// Queues an event, published after the outermost commit.
    pub fn emit(&mut self, event: E) {
        self.events.push(event);
    }

    /// Queues a side effect outside the database, run after the events were published.
    pub fn after_commit(&mut self, f: impl FnOnce() + Send + 'static) {
        self.after.push(Box::new(f));
    }

    /// A savepoint: on `Err` its writes, events and callbacks are dropped, the transaction goes on.
    pub async fn nested<T, Er, F>(&mut self, f: F) -> Result<T, Er>
    where
        Er: From<sqlx::Error>,
        F: for<'a> FnOnce(&'a mut Tx<E>) -> BoxFut<'a, Result<T, Er>>,
    {
        self.depth += 1;
        let sp = format!("awm_sp{}", self.depth);
        let (ev, af) = (self.events.len(), self.after.len());
        let begun = self.sql(format!("SAVEPOINT {sp}")).await;
        if let Err(e) = begun {
            self.depth -= 1;
            return Err(e.into());
        }
        let out = f(self).await;
        let done = if out.is_ok() {
            self.sql(format!("RELEASE {sp}")).await
        } else {
            self.events.truncate(ev);
            self.after.truncate(af);
            let r = self.sql(format!("ROLLBACK TO {sp}")).await;
            let _ = self.sql(format!("RELEASE {sp}")).await;
            r
        };
        self.depth -= 1;
        done?;
        out
    }

    async fn sql(&mut self, sql: String) -> Result<(), sqlx::Error> {
        query(sqlx::AssertSqlSafe(sql))
            .execute(self.conn())
            .await
            .map(|_| ())
    }
}

/// True for a PostgreSQL connection string (the value of `AWM_DATABASE_URL`).
pub fn is_pg_url(s: &str) -> bool {
    s.starts_with("postgres://") || s.starts_with("postgresql://")
}

/// True when anything answers HTTP on `127.0.0.1:<port>` (any status counts), like `isServerRunning`.
pub async fn is_server_running(port: u16, timeout: Duration) -> bool {
    let probe = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .ok()?;
        s.write_all(b"GET /api/projects HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await
            .ok()?;
        let mut head = [0u8; 5];
        s.read_exact(&mut head).await.ok()?;
        (&head == b"HTTP/").then_some(())
    };
    matches!(tokio::time::timeout(timeout, probe).await, Ok(Some(())))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod testutil;
