//! PostgreSQL for tests, on the server in `AWM_TEST_DATABASE_URL`: `node scripts/cargo.mjs test` starts one (through
//! `scripts/pg-test.mjs`) when the variable is unset. [`test_db`] / [`test_url`] give a test its own migrated database,
//! [`with_pg`] an empty one. Other crates enable the feature `pgtest` in their dev-dependencies.

use crate::migrations::pg::{PG_MIGRATIONS, run_migrations};
use crate::{Db, Pool};
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgConnection, PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, Connection};
use std::cell::RefCell;
use std::future::Future;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::OnceCell;

// "awm-tmpl": only one test binary at a time makes the template database.
const TEMPLATE_LOCK: i64 = 0x6177_6d2d_746d_706c;

fn server_url() -> String {
    std::env::var("AWM_TEST_DATABASE_URL")
        .ok()
        .filter(|u| !u.is_empty())
        .expect("AWM_TEST_DATABASE_URL is not set: run the database tests with `node scripts/cargo.mjs test -p <crate>`, which starts a PostgreSQL for them")
}

fn server() -> PgConnectOptions {
    server_url().parse().expect("AWM_TEST_DATABASE_URL")
}

async fn connect() -> PgConnection {
    server().connect().await.expect("connect to PostgreSQL")
}

/// The connection string of database `name` on the test server.
fn url_of(name: &str) -> String {
    let mut url = url::Url::parse(&server_url()).expect("AWM_TEST_DATABASE_URL");
    url.set_path(name);
    url.into()
}

/// A name no other test has; the start time tells a run from a killed one with the same pid.
fn new_name() -> String {
    static RUN: LazyLock<String> = LazyLock::new(|| {
        let started = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        format!("{}_{:x}", std::process::id(), started.as_micros())
    });
    static N: AtomicU32 = AtomicU32::new(0);
    format!("awm_test_{}_{}", *RUN, N.fetch_add(1, Ordering::Relaxed))
}

/// The migrated database the ones of the tests are copies of. Named by the migrations, so a long-lived server never
/// serves the one of another schema.
async fn template() -> &'static str {
    static NAME: OnceCell<String> = OnceCell::const_new();
    NAME.get_or_init(|| async {
        let mut hash = Sha256::new();
        for m in PG_MIGRATIONS {
            hash.update(m.id);
            hash.update(m.sql);
        }
        let hash: String = hash.finalize()[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let name = format!("awm_template_{hash}");
        let mut admin = connect().await;
        // Released when `admin` closes.
        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(TEMPLATE_LOCK)
            .execute(&mut admin)
            .await
            .unwrap();
        let made: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
                .bind(&name)
                .fetch_one(&mut admin)
                .await
                .unwrap();
        if !made {
            // Gets its name last, so an interrupted run leaves no half-migrated template.
            let new = format!("{name}_new");
            exec(
                &mut admin,
                format!("DROP DATABASE IF EXISTS {new} WITH (FORCE)"),
            )
            .await;
            exec(&mut admin, format!("CREATE DATABASE {new}")).await;
            let pool = PgPoolOptions::new().connect_lazy_with(server().database(&new));
            run_migrations(&pool).await.expect("migrate the template");
            pool.close().await;
            // A template with a connection (autovacuum has some too) cannot be copied.
            exec(
                &mut admin,
                format!("ALTER DATABASE {new} ALLOW_CONNECTIONS false"),
            )
            .await;
            exec(&mut admin, format!("ALTER DATABASE {new} RENAME TO {name}")).await;
        }
        let _ = admin.close().await;
        name
    })
    .await
}

/// The URL of a new migrated database, for a test that opens it more than once or passes it on. It is dropped when the
/// test's thread ends.
pub async fn test_url() -> String {
    let template = template().await;
    let name = new_name();
    let mut admin = connect().await;
    exec(
        &mut admin,
        format!("CREATE DATABASE {name} TEMPLATE {template}"),
    )
    .await;
    let _ = admin.close().await;
    DROPPED_LATER.with(|d| d.borrow_mut().0.push(name.clone()));
    url_of(&name)
}

/// A new migrated database; see [`test_url`].
pub async fn test_db<E: Send + 'static>() -> Db<E> {
    let options: PgConnectOptions = test_url().await.parse().unwrap();
    Db::from_pool(Pool::Pg(
        PgPoolOptions::new()
            .max_connections(8)
            .connect_lazy_with(options),
    ))
}

/// Trigger `name`: an INSERT into `table` fails with `message` when `when` (a condition on `NEW`) holds.
pub async fn fail_inserts(pool: &Pool, name: &str, table: &str, when: &str, message: &str) {
    let sql = format!(
        "CREATE OR REPLACE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION '{message}'; END $$;
         CREATE TRIGGER {name} BEFORE INSERT ON {table} FOR EACH ROW WHEN ({when}) EXECUTE FUNCTION {name}()"
    );
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(pool.pg().unwrap())
        .await
        .unwrap();
}

/// Runs `test` on a new empty database and drops the database afterwards, also when `test` panics.
pub async fn with_pg<F, Fut>(test: F)
where
    F: FnOnce(PgPool) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let name = new_name();
    let mut admin = connect().await;
    exec(&mut admin, format!("CREATE DATABASE {name}")).await;

    let pool = PgPoolOptions::new()
        .max_connections(8)
        .connect_lazy_with(server().database(&name));
    // A task of its own, so that a panic comes back as an error and the database is still dropped.
    let result = tokio::spawn(test(pool)).await;

    // FORCE: connections the test left open do not block it.
    exec(&mut admin, format!("DROP DATABASE {name} WITH (FORCE)")).await;
    let _ = admin.close().await;
    if let Err(e) = result {
        std::panic::resume_unwind(e.into_panic());
    }
}

/// The name of the database behind `pool`.
pub async fn database_name(pool: &PgPool) -> String {
    sqlx::query_scalar("SELECT current_database()::text")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The environment of a backup of test database `name` (see `pg_backup`). The tools are those in `AWM_PG_DUMP` /
/// `AWM_PG_RESTORE`, else the ones of the image `scripts/pg-test.mjs` runs, so the versions match and the host needs
/// no PostgreSQL client.
pub fn backup_env(name: &str) -> Vec<(&'static str, String)> {
    let tool = |key: &'static str, bin: &str| {
        let docker = "docker run --rm -i --network host -e PGPASSWORD postgres:17-alpine";
        (
            key,
            std::env::var(key).unwrap_or_else(|_| format!("{docker} {bin}")),
        )
    };
    vec![
        ("AWM_DATABASE_URL", url_of(name)),
        tool("AWM_PG_DUMP", "pg_dump"),
        tool("AWM_PG_RESTORE", "pg_restore"),
    ]
}

async fn exec(conn: &mut PgConnection, sql: String) {
    if let Err(e) = sqlx::query(AssertSqlSafe(sql.as_str())).execute(conn).await {
        panic!("{sql}: {e}");
    }
}

struct Databases(Vec<String>);

impl Drop for Databases {
    fn drop(&mut self) {
        let made = std::mem::take(&mut self.0);
        // A thread of its own: this one is ending, and may still be inside a runtime.
        let _ = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime");
            rt.block_on(async {
                let mut admin = connect().await;
                for name in made {
                    exec(&mut admin, format!("DROP DATABASE {name} WITH (FORCE)")).await;
                }
            });
        })
        .join();
    }
}

thread_local! {
    static DROPPED_LATER: RefCell<Databases> = const { RefCell::new(Databases(Vec::new())) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn pg_databases_are_isolated() {
        with_pg(|a| async move {
            with_pg(|b| async move {
                for pool in [&a, &b] {
                    // Fails on the second one if both were the same database.
                    sqlx::query("CREATE TABLE t (id bigint)")
                        .execute(pool)
                        .await
                        .unwrap();
                }
                assert_ne!(database_name(&a).await, database_name(&b).await);
            })
            .await;
        })
        .await;
    }

    async fn exists(name: &str) -> bool {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
            .bind(name)
            .fetch_one(&mut connect().await)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn test_databases_are_migrated_isolated_and_dropped_with_their_thread() {
        let (a, b) = (test_db::<()>().await, test_db::<()>().await);
        assert!(a.migrate().await.unwrap().is_empty());
        crate::query("CREATE TABLE only_here (id bigint)")
            .execute(a.pool())
            .await
            .unwrap();
        assert!(
            crate::query("SELECT 1 FROM only_here")
                .execute(b.pool())
                .await
                .is_err()
        );

        let name = std::thread::spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let db = test_db::<()>().await;
                let name = database_name(db.pool().pg().unwrap()).await;
                assert!(exists(&name).await);
                name
            })
        })
        .join()
        .unwrap();
        assert!(!exists(&name).await);
    }

    #[tokio::test]
    async fn pg_database_is_dropped_after_a_panic() {
        static NAME: Mutex<String> = Mutex::new(String::new());
        let failed = tokio::spawn(with_pg(|pool| async move {
            *NAME.lock().unwrap() = database_name(&pool).await;
            panic!("expected by this test");
        }))
        .await;
        let name = NAME.lock().unwrap().clone();
        assert!(failed.is_err());
        assert!(!name.is_empty() && !exists(&name).await);
    }
}
