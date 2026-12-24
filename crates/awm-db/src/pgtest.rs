//! PostgreSQL for tests: every test gets its own empty database on the server in `AWM_TEST_DATABASE_URL`, which
//! `node scripts/pg-test.mjs -- <command>` starts. Other crates enable the feature `pgtest` in their dev-dependencies.

use sqlx::postgres::{PgConnectOptions, PgConnection, PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, Connection};
use std::cell::RefCell;
use std::future::Future;
use std::io::Write;
use std::sync::Once;
use std::sync::atomic::{AtomicU32, Ordering};

/// Runs `test` on a new database and drops the database afterwards, also when `test` panics. Without
/// `AWM_TEST_DATABASE_URL` the test is skipped with a notice, or fails when `AWM_REQUIRE_PG=1`.
pub async fn with_pg<F, Fut>(test: F)
where
    F: FnOnce(PgPool) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let Some(url) = std::env::var("AWM_TEST_DATABASE_URL")
        .ok()
        .filter(|u| !u.is_empty())
    else {
        assert!(
            std::env::var("AWM_REQUIRE_PG").as_deref() != Ok("1"),
            "AWM_REQUIRE_PG=1 but AWM_TEST_DATABASE_URL is not set: run through `node scripts/pg-test.mjs -- <command>`"
        );
        static NOTICE: Once = Once::new();
        // Not eprintln!: the test harness hides its output for passing tests.
        NOTICE.call_once(|| {
            let _ = std::io::stderr().write_all(
                b"\n[pgtest] AWM_TEST_DATABASE_URL is not set: PostgreSQL tests SKIPPED (node scripts/pg-test.mjs -- <command>)\n",
            );
        });
        return;
    };

    static N: AtomicU32 = AtomicU32::new(0);
    let name = format!(
        "awm_test_{}_{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    );
    let server: PgConnectOptions = url.parse().expect("AWM_TEST_DATABASE_URL");
    let mut admin = server.connect().await.expect("connect to PostgreSQL");
    // Once there is a schema, a migrated template database (`CREATE DATABASE .. TEMPLATE ..`) goes here.
    exec(&mut admin, format!("CREATE DATABASE {name}")).await;

    let pool = PgPoolOptions::new()
        .max_connections(8)
        .connect_lazy_with(server.database(&name));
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
    let mut url = url::Url::parse(&std::env::var("AWM_TEST_DATABASE_URL").unwrap()).unwrap();
    url.set_path(name);
    let tool = |key: &'static str, bin: &str| {
        let docker = "docker run --rm -i --network host -e PGPASSWORD postgres:17-alpine";
        (
            key,
            std::env::var(key).unwrap_or_else(|_| format!("{docker} {bin}")),
        )
    };
    vec![
        ("AWM_DATABASE_URL", url.into()),
        tool("AWM_PG_DUMP", "pg_dump"),
        tool("AWM_PG_RESTORE", "pg_restore"),
    ]
}

async fn exec(conn: &mut PgConnection, sql: String) {
    if let Err(e) = sqlx::query(AssertSqlSafe(sql.as_str())).execute(conn).await {
        panic!("{sql}: {e}");
    }
}

/// With `AWM_TEST_ON_PG=1` every `:memory:` database of a test is a new PostgreSQL database instead, so the tests of
/// the services check their PostgreSQL side: `AWM_TEST_ON_PG=1 node scripts/pg-test.mjs -- node scripts/cargo.mjs
/// test -p awm-core`. The database is dropped when the test's thread ends.
pub(crate) async fn memory_stand_in() -> Option<PgPool> {
    if std::env::var("AWM_TEST_ON_PG").as_deref() != Ok("1") {
        return None;
    }
    let url =
        std::env::var("AWM_TEST_DATABASE_URL").expect("AWM_TEST_ON_PG needs AWM_TEST_DATABASE_URL");
    let server: PgConnectOptions = url.parse().expect("AWM_TEST_DATABASE_URL");
    static N: AtomicU32 = AtomicU32::new(0);
    let name = format!(
        "awm_mem_{}_{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    );
    let mut admin = server.connect().await.expect("connect to PostgreSQL");
    exec(&mut admin, format!("CREATE DATABASE {name}")).await;
    let _ = admin.close().await;
    DROPPED_LATER.with(|d| d.borrow_mut().0.push((server.clone(), name.clone())));
    Some(
        PgPoolOptions::new()
            .max_connections(6)
            .connect_lazy_with(server.database(&name)),
    )
}

struct Databases(Vec<(PgConnectOptions, String)>);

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
                for (server, name) in made {
                    if let Ok(mut admin) = server.connect().await {
                        exec(&mut admin, format!("DROP DATABASE {name} WITH (FORCE)")).await;
                    }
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

    #[tokio::test]
    async fn pg_database_is_dropped_after_a_panic() {
        static NAME: Mutex<String> = Mutex::new(String::new());
        let failed = tokio::spawn(with_pg(|pool| async move {
            *NAME.lock().unwrap() = database_name(&pool).await;
            panic!("expected by this test");
        }))
        .await;
        let name = NAME.lock().unwrap().clone();
        if name.is_empty() {
            // Skipped: no server. With AWM_REQUIRE_PG=1 that is an error.
            failed.unwrap();
            return;
        }
        assert!(failed.is_err());
        with_pg(|pool| async move {
            let left: i64 =
                sqlx::query_scalar("SELECT count(*) FROM pg_database WHERE datname = $1")
                    .bind(name)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(left, 0);
        })
        .await;
    }
}
