//! `pgtest::backup_env` says where the round trip takes `pg_dump` / `pg_restore` from.

use super::*;
use crate::pgtest::{backup_env, database_name, with_pg};
use crate::testutil::TempDir;
use sqlx::PgPool;

fn source(vars: Vec<(&'static str, String)>) -> Option<PgBackup> {
    PgBackup::from_env(&|k| vars.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()))
}

fn files(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    v.sort();
    v
}

#[test]
fn pg_backup_is_selected_by_the_url_scheme() {
    let of = |u: &str| source(vec![("AWM_DATABASE_URL", u.into())]).is_some();
    assert!(of("postgres://h/db") && of("postgresql://h/db"));
    assert!(!of("") && !of("/data/awm.db") && !of("sqlite:///data/awm.db"));
    assert!(source(vec![]).is_none());
}

#[test]
fn pg_backup_takes_the_password_out_of_the_url() {
    let split = |u| split_password(u).unwrap();
    assert_eq!(
        split("postgres://awm:p%40s%2Fs@db:5432/awm?sslmode=disable"),
        (
            "postgres://awm@db:5432/awm?sslmode=disable".into(),
            Some("p@s/s".into())
        )
    );
    assert_eq!(
        split("postgres://awm@db/awm?p%61ssword=a%26b&sslmode=disable"),
        (
            "postgres://awm@db/awm?sslmode=disable".into(),
            Some("a&b".into())
        )
    );
    assert_eq!(
        split("postgres://db/awm"),
        ("postgres://db/awm".into(), None)
    );
    let err = split_password("postgres://awm:hunter2@db:port/awm").unwrap_err();
    assert!(!err.0.contains("hunter2"), "{err}");
}

#[tokio::test]
async fn pg_backup_refuses_an_old_name_and_an_existing_file() {
    let dir = TempDir::new("pg-backup-names");
    // Nothing listens there: both checks come before the connection.
    let pg = source(vec![(
        "AWM_DATABASE_URL",
        "postgres://127.0.0.1:1/x".into(),
    )])
    .unwrap();
    for name in ["a.db", "a.db.gz", "A.DB", "a.dump.gz"] {
        let err = pg.backup(&dir.path().join(name), true).await.unwrap_err();
        assert!(err.0.contains("name ending in .dump"), "{err}");
    }
    let out = dir.path().join("a.dump");
    std::fs::write(&out, "old").unwrap();
    let err = pg.backup(&out, false).await.unwrap_err();
    assert!(err.0.contains("already exists"), "{err}");
    assert_eq!(files(dir.path()), ["a.dump"]);
}

async fn row_counts(pool: &PgPool) -> Vec<(String, i64)> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let mut out = vec![];
    for t in tables {
        let n = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM \"{t}\"")))
            .fetch_one(pool)
            .await
            .unwrap();
        out.push((t, n));
    }
    out
}

#[tokio::test]
async fn pg_backup_round_trip() {
    with_pg(|a| async move {
        with_pg(|b| async move {
            crate::migrations::run_migrations(&a).await.unwrap();
            sqlx::raw_sql(
                "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't');
                 INSERT INTO tasks (id, project_id, title, created_at, updated_at)
                 SELECT 't' || i, 'p1', 'Zażółć ' || i, 't', 't' FROM generate_series(1, 500) i;",
            )
            .execute(&a)
            .await
            .unwrap();
            let expected = row_counts(&a).await;

            let dir = TempDir::new("pg-backup");
            let out = dir.path().join("sub/awm-x.dump");
            let pg = source(backup_env(&database_name(&a).await)).unwrap();
            let r = pg.backup(&out, false).await.unwrap();
            assert_eq!((r.projects, r.tasks), (1, 500));
            assert_eq!(r.bytes, std::fs::metadata(&out).unwrap().len());
            assert!(std::fs::read(&out).unwrap().starts_with(b"PGDMP"));
            // --force replaces the file.
            std::fs::write(&out, "old").unwrap();
            let r = pg.backup(&out, true).await.unwrap();
            assert_eq!(r.bytes, std::fs::metadata(&out).unwrap().len());
            assert!(std::fs::read(&out).unwrap().starts_with(b"PGDMP"));

            // A failing tool leaves the old file and no temp file, also with --force.
            for (key, tool) in [("AWM_PG_DUMP", "false"), ("AWM_PG_RESTORE", "false")] {
                let mut vars = backup_env(&database_name(&a).await);
                vars.iter_mut().find(|v| v.0 == key).unwrap().1 = tool.into();
                let err = source(vars).unwrap().backup(&out, true).await.unwrap_err();
                assert!(err.0.starts_with("false failed"), "{err}");
                assert_eq!(files(&dir.path().join("sub")), ["awm-x.dump"]);
                assert_eq!(std::fs::metadata(&out).unwrap().len(), r.bytes);
            }

            // The documented restore: into an empty database, then over the filled one.
            let target = source(backup_env(&database_name(&b).await)).unwrap();
            let (url, password) = split_password(&target.url).unwrap();
            let base = ["--no-owner", "--exit-on-error", "--single-transaction", "-d", &url];
            for extra in [&[][..], &["--clean", "--if-exists"]] {
                let args = [&base[..], extra].concat();
                run_tool(&target.pg_restore, &args, password.as_deref(), Some(&out), None)
                    .await
                    .unwrap();
                assert_eq!(row_counts(&b).await, expected);
                let title: String = sqlx::query_scalar("SELECT title FROM tasks WHERE id = 't7'")
                    .fetch_one(&b)
                    .await
                    .unwrap();
                assert_eq!(title, "Zażółć 7");
                sqlx::query("DELETE FROM tasks WHERE id = 't8'")
                    .execute(&b)
                    .await
                    .unwrap();
            }

            target.restore(&out).await.unwrap();
            let analyzed: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stats WHERE schemaname = 'public' AND tablename = 'tasks')",
            )
            .fetch_one(&b)
            .await
            .unwrap();
            assert!(analyzed, "a restored database has planner statistics");
        })
        .await;
    })
    .await;
}
