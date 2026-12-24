//! SQLite access of the Rust server (ADR-3, `docs/plans/rust-rewrite-adr.md` 2.3).
//!
//! Port of `packages/server/src/db/index.ts` (`openDb`, `defaultDbPath`), of `ServiceContext.mutate/emit/afterCommit`
//! (`services/context.ts`) and of `isServerRunning` (`db/maintenance.ts`).
//!
//! # Model
//! * SQLite or PostgreSQL behind one query layer (`sql.rs`). sqlx SQLite: every connection runs on its own sqlx worker thread, so **no database call blocks an async
//!   worker thread**. Reads use the pool (`Db::pool`), WAL lets them run beside a writer.
//! * Per connection: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000` (the Node
//!   pragmas; the file may be shared with another process during the blue/green switch).
//! * No sqlite-vec / vec0 (ADR-8: the Rust server has no embeddings). A database written by the Node server may
//!   hold a `search_vec` virtual table; it opens and migrates fine without the module as long as nothing touches that
//!   table (see `migrate` for the one operation that does).
//! * Every mutation goes through [`Db::mutate`]: `BEGIN IMMEDIATE`, events queued with [`Tx::emit`] and callbacks
//!   queued with [`Tx::after_commit`] run only after the outermost commit and are dropped on rollback. Nested
//!   [`Tx::nested`] is a savepoint; on error only what it queued is dropped. Activity rows are plain inserts inside
//!   the closure. Event de-duplication / merging is a service concern: the sink gets the raw list in order.
//! * `:memory:` (tests) uses one connection (a second one would see another empty database), so do not read through
//!   `Db::pool` while a `mutate` closure runs there; use `Tx::conn`.
//!
//! # SQL stays here
//! Services call repository functions of this crate; nothing outside it writes SQL, so the PostgreSQL stage
//! (ADR-7) replaces this crate. Statements that only SQLite accepts carry `-- dialect: sqlite`. SQLite-only
//! constructs of the Node server that the port must replace for PostgreSQL: FTS5 (`search_index`, `bm25`,
//! `snippet`, `highlight`: `services/search.ts`), `json_extract` / `json_each` (digest, overlap, task-queries, timeline, budget,
//! time-travel, search), `COLLATE NOCASE` (leases, task-queries, search, templates, sprints, users, schema),
//! `strftime` and `PRAGMA` use (migrations, maintenance, time-travel), the online backup / `VACUUM INTO`
//! (`db/maintenance.ts`), `INSERT OR ...` / `rowid` tricks (leader, embeddings, migrations).

pub mod backup;
pub mod backup_copy;
pub mod cols;
pub mod maintenance;
pub mod migrations;
pub mod pg_backup;
pub mod pg_copy;
#[cfg(any(test, feature = "pgtest"))]
pub mod pgtest;
pub mod repo;
// First generated from the Node server's schema; kept out of rustfmt so its one-field-per-line layout stays.
#[rustfmt::skip]
pub mod rows;
mod sql;

pub use sql::{
    Conn, Decode, Done, IntoSql, Pool, Query, QueryAs, QueryScalar, Row, Target, Value,
    dialect_sql, query, query_as, query_scalar, write_lock,
};

use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub use sqlx;

/// `SERVER_PROBE_TIMEOUT_MS` of the Node server.
pub const SERVER_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const BUSY_TIMEOUT: Duration = Duration::from_millis(5000);
const POOL_SIZE: u32 = 8;
// Writers are serialised, so this is for reads beside one writer.
const PG_POOL_SIZE: u32 = 10;

/// The future a [`Db::mutate`] / [`Tx::nested`] closure returns (`Box::pin(async move { .. })`).
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
type After = Box<dyn FnOnce() + Send>;

/// `AWM_DB_PATH` or `~/.awm/awm.db`.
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
    /// One writer of this process at a time on PostgreSQL, so queued writers do not each hold a pooled connection.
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

impl<E: Send + 'static> Db<E> {
    /// Opens (creating it and its directory when missing) the database; `":memory:"` is a private in-memory one, a
    /// `postgres://` / `postgresql://` URL a PostgreSQL database.
    /// Migrations are not run here (the migration runner of the schema ticket does that).
    pub async fn open(path: impl AsRef<Path>) -> Result<Self, sqlx::Error> {
        let path = path.as_ref();
        if let Some(url) = path.to_str().filter(|p| is_pg_url(p)) {
            let pool = PgPoolOptions::new()
                .max_connections(PG_POOL_SIZE)
                .connect(url)
                .await?;
            return Ok(Self::from_pool(Pool::Pg(pool)));
        }
        let memory = path == Path::new(":memory:");
        #[cfg(any(test, feature = "pgtest"))]
        if memory && let Some(pool) = pgtest::memory_stand_in().await {
            return Ok(Self::from_pool(Pool::Pg(pool)));
        }
        let opts = if memory {
            SqliteConnectOptions::new().in_memory(true)
        } else {
            if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
                std::fs::create_dir_all(dir).map_err(sqlx::Error::Io)?;
            }
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true)
        }
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(BUSY_TIMEOUT);
        let pool = SqlitePoolOptions::new()
            .max_connections(if memory { 1 } else { POOL_SIZE })
            .connect_with(opts)
            .await?;
        Ok(Self::from_pool(Pool::Lite(pool)))
    }

    /// A handle on an already open pool.
    pub fn from_pool(pool: Pool) -> Self {
        Self {
            pool,
            writer: Arc::default(),
            sink: Arc::new(|_| {}),
        }
    }

    /// True on PostgreSQL.
    pub fn is_pg(&self) -> bool {
        self.pool.is_pg()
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

    /// The SQLite pool, for code that only runs on SQLite (file backups, maintenance, SQLite migrations).
    ///
    /// # Panics
    /// On PostgreSQL: a caller that can meet one checks [`Pool::sqlite`] instead.
    pub fn sqlite_pool(&self) -> &sqlx::SqlitePool {
        self.pool.sqlite().expect("this operation needs SQLite")
    }

    /// Applies the pending migrations of the database's own ledger and returns their ids.
    pub async fn migrate(&self) -> Result<Vec<String>, migrations::MigrateError> {
        match &self.pool {
            Pool::Lite(p) => migrations::run_migrations(p).await,
            Pool::Pg(p) => Ok(migrations::pg::run_migrations(p).await?),
        }
    }

    /// Applied migrations this build does not know (a newer release ran them).
    pub async fn unknown_migrations(&self) -> Result<Vec<String>, sqlx::Error> {
        match &self.pool {
            Pool::Lite(p) => migrations::unknown_migrations(p).await,
            Pool::Pg(p) => migrations::pg::unknown_migrations(p).await,
        }
    }

    /// Runs `f` in a transaction that is the only writer (`BEGIN IMMEDIATE`; on PostgreSQL the advisory lock of
    /// [`write_lock`]), so a check followed by a write stays correct. `Ok` commits, then the queued events reach the sink and the
    /// `after_commit` callbacks run (a panic in one is caught and does not reach the caller); `Err` rolls back and
    /// drops both. Write `|tx| Box::pin(async move { ... })`.
    pub async fn mutate<T, Er, F>(&self, f: F) -> Result<T, Er>
    where
        Er: From<sqlx::Error>,
        F: for<'a> FnOnce(&'a mut Tx<E>) -> BoxFut<'a, Result<T, Er>>,
    {
        let mut turn = None;
        let inner = match &self.pool {
            Pool::Lite(p) => Conn::LiteTx(p.begin_with("BEGIN IMMEDIATE").await?),
            Pool::Pg(p) => {
                turn = Some(self.writer.lock().await);
                let mut conn = Conn::PgTx(p.begin().await?);
                write_lock(&mut conn).await?;
                conn
            }
        };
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
