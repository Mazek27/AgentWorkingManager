//! SQLite access of the Rust server (ADR-3, `docs/plans/rust-rewrite-adr.md` 2.3).
//!
//! Port of `packages/server/src/db/index.ts` (`openDb`, `defaultDbPath`), of `ServiceContext.mutate/emit/afterCommit`
//! (`services/context.ts`) and of `isServerRunning` (`db/maintenance.ts`).
//!
//! # Model
//! * sqlx `SqlitePool`; every connection runs on its own sqlx worker thread, so **no database call blocks an async
//!   worker thread**. Reads use the pool (`Db::pool`), WAL lets them run beside a writer.
//! * Per connection: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000` (the Node
//!   pragmas; the file may be shared with another process during the blue/green switch).
//! * sqlite-vec 0.1.9 is linked statically and registered once per process via `sqlite3_auto_extension`.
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
//! `snippet`, `highlight`: `services/search.ts`), sqlite-vec `vec0` (`db/vec.ts`, `services/embeddings.ts`,
//! `services/search.ts`), `json_extract` / `json_each` (digest, overlap, task-queries, timeline, budget,
//! time-travel, search), `COLLATE NOCASE` (leases, task-queries, search, templates, sprints, users, schema),
//! `strftime` and `PRAGMA` use (migrations, maintenance, time-travel), the online backup / `VACUUM INTO`
//! (`db/maintenance.ts`), `INSERT OR ...` / `rowid` tricks (leader, embeddings, migrations).

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{Sqlite, SqliteConnection, SqlitePool, Transaction};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Once};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub use sqlx;

/// `SERVER_PROBE_TIMEOUT_MS` of the Node server.
pub const SERVER_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const BUSY_TIMEOUT: Duration = Duration::from_millis(5000);
const POOL_SIZE: u32 = 8;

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

#[allow(unsafe_code)]
fn register_vec() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        type Init = unsafe extern "C" fn(
            *mut libsqlite3_sys::sqlite3,
            *mut *mut std::ffi::c_char,
            *const libsqlite3_sys::sqlite3_api_routines,
        ) -> std::ffi::c_int;
        // SAFETY: sqlite3_vec_init has the extension-entry signature (the crate declares it without
        // arguments); it is handed to sqlite3_auto_extension once, before the first connection is opened.
        unsafe {
            libsqlite3_sys::sqlite3_auto_extension(Some(std::mem::transmute::<*const (), Init>(
                sqlite_vec::sqlite3_vec_init as *const (),
            )));
        }
    });
}

/// Database handle; `E` is the event type queued by mutations (`ServerEvent` in the server).
pub struct Db<E> {
    pool: SqlitePool,
    sink: Arc<dyn Fn(Vec<E>) + Send + Sync>,
}

impl<E> Clone for Db<E> {
    fn clone(&self) -> Self {
        Self {
            pool: self.pool.clone(),
            sink: self.sink.clone(),
        }
    }
}

impl<E: Send + 'static> Db<E> {
    /// Opens (creating it and its directory when missing) the database; `":memory:"` is a private in-memory one.
    /// Migrations are not run here (the migration runner of the schema ticket does that).
    pub async fn open(path: impl AsRef<Path>) -> Result<Self, sqlx::Error> {
        register_vec();
        let path = path.as_ref();
        let memory = path == Path::new(":memory:");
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
        Ok(Self {
            pool,
            sink: Arc::new(|_| {}),
        })
    }

    /// Where committed events go (called once per outermost commit, after its transaction ended).
    pub fn with_sink(mut self, sink: impl Fn(Vec<E>) + Send + Sync + 'static) -> Self {
        self.sink = Arc::new(sink);
        self
    }

    /// The pool for reads (never for writes: use [`Db::mutate`]).
    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Runs `f` in a `BEGIN IMMEDIATE` transaction. `Ok` commits, then the queued events reach the sink and the
    /// `after_commit` callbacks run (a panic in one is caught and does not reach the caller); `Err` rolls back and
    /// drops both. Write `|tx| Box::pin(async move { ... })`.
    pub async fn mutate<T, Er, F>(&self, f: F) -> Result<T, Er>
    where
        Er: From<sqlx::Error>,
        F: for<'a> FnOnce(&'a mut Tx<E>) -> BoxFut<'a, Result<T, Er>>,
    {
        let inner = self.pool.begin_with("BEGIN IMMEDIATE").await?;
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
    inner: Transaction<'static, Sqlite>,
    depth: u32,
    events: Vec<E>,
    after: Vec<After>,
}

impl<E: Send + 'static> Tx<E> {
    /// The connection of the transaction: `sqlx::query(..).execute(tx.conn())`.
    pub fn conn(&mut self) -> &mut SqliteConnection {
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
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(self.conn())
            .await
            .map(|_| ())
    }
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
