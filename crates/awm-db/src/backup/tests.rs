use super::*;
use crate::Db;
use crate::testutil::TempDir;
use chrono::TimeZone;

async fn seeded(dir: &TempDir, tasks: usize) -> Db<()> {
    let db = Db::<()>::open(dir.path().join("awm.db")).await.unwrap();
    db.migrate().await.unwrap();
    sqlx::query(
        "insert into projects (id, name, created_at, updated_at) values ('p1', 'Live', 'x', 'x')",
    )
    .execute(db.sqlite_pool())
    .await
    .unwrap();
    add_tasks(&db, "b", tasks).await;
    db
}

async fn add_tasks(db: &Db<()>, prefix: &str, n: usize) {
    let mut tx = db.sqlite_pool().begin().await.unwrap();
    for i in 0..n {
        sqlx::query("insert into tasks (id, project_id, title, description, created_at, updated_at) values (?, 'p1', ?, ?, 'x', 'x')")
            .bind(format!("{prefix}{i}"))
            .bind(format!("t{i}"))
            .bind("x".repeat(2000))
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
}

/// Opens a backup read-only through a plain connection: journal mode, integrity and the task count.
async fn inspect(path: &Path) -> (String, Vec<String>, i64) {
    let mut c = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .connect()
        .await
        .unwrap();
    let jm = sqlx::query_scalar("pragma journal_mode")
        .fetch_one(&mut c)
        .await
        .unwrap();
    let ic = sqlx::query_scalar("pragma integrity_check")
        .fetch_all(&mut c)
        .await
        .unwrap();
    let n = sqlx::query_scalar("select count(*) from tasks")
        .fetch_one(&mut c)
        .await
        .unwrap();
    (jm, ic, n)
}

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    v.sort();
    v
}

#[tokio::test]
async fn snapshot_includes_wal_data_and_is_a_valid_delete_mode_db() {
    let dir = TempDir::new("bk");
    let db = seeded(&dir, 0).await;
    sqlx::query("pragma wal_autocheckpoint = 0")
        .execute(db.sqlite_pool())
        .await
        .unwrap();
    add_tasks(&db, "w", 5).await;
    assert!(
        std::fs::metadata(dir.path().join("awm.db-wal"))
            .unwrap()
            .len()
            > 0
    );
    let out = dir.path().join("backups").join("b.db");
    let r = backup_db(db.sqlite_pool(), &out, false).await.unwrap();
    assert_eq!((r.projects, r.tasks), (1, 5));
    assert_eq!(r.bytes, std::fs::metadata(&out).unwrap().len());
    assert_eq!(inspect(&out).await, ("delete".into(), vec!["ok".into()], 5));
    assert_eq!(names(&dir.path().join("backups")), ["b.db"]);
}

#[tokio::test]
async fn refuses_existing_out_without_force_and_overwrites_with_force() {
    let dir = TempDir::new("bk");
    let db = seeded(&dir, 1).await;
    let out = dir.path().join("b.db");
    std::fs::write(&out, "old").unwrap();
    let e = backup_db(db.sqlite_pool(), &out, false).await.unwrap_err();
    assert!(
        e.0.contains("already exists") && e.0.contains("--force"),
        "{e}"
    );
    assert_eq!(
        backup_db(db.sqlite_pool(), &out, true).await.unwrap().tasks,
        1
    );
}

#[tokio::test]
async fn a_failure_leaves_no_tmp_or_partial_out() {
    let dir = TempDir::new("bk");
    let db = seeded(&dir, 1).await;
    let out = dir.path().join("isadir");
    std::fs::create_dir(&out).unwrap(); // rename onto a directory fails after the tmp file was verified
    assert!(backup_db(db.sqlite_pool(), &out, true).await.is_err());
    assert!(!names(dir.path()).iter().any(|n| n.contains(".tmp-")));
    assert!(out.is_dir());
}

#[tokio::test]
async fn rejects_an_in_memory_source() {
    let db = Db::<()>::open(":memory:").await.unwrap();
    let dir = TempDir::new("bk");
    let out = dir.path().join("m.db");
    let e = backup_db(db.sqlite_pool(), &out, false).await.unwrap_err();
    assert!(e.0.contains("in-memory"));
    assert!(!out.exists());
}

/// ADR-6: a backup taken while another connection writes is a consistent, openable database.
#[tokio::test(flavor = "multi_thread")]
async fn copy_is_consistent_while_another_connection_writes() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = TempDir::new("bk");
    let db = seeded(&dir, 3000).await;
    let writer = db.clone();
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let w = tokio::spawn(async move {
        let mut n = 0;
        while !flag.load(Ordering::Relaxed) {
            add_tasks(&writer, &format!("w{n}-"), 1).await;
            n += 1;
        }
        n
    });
    let r = backup_db(db.sqlite_pool(), &dir.path().join("c.db"), false)
        .await
        .unwrap();
    stop.store(true, Ordering::Relaxed);
    let written = w.await.unwrap();
    assert!(
        r.tasks >= 3000 && r.tasks <= 3000 + written as i64,
        "{} {written}",
        r.tasks
    );
    let (jm, ic, n) = inspect(&r.path).await;
    assert_eq!(
        (jm.as_str(), ic, n),
        ("delete", vec!["ok".to_string()], r.tasks)
    );
}

#[test]
fn default_backup_path_names_and_env() {
    let now = Local.with_ymd_and_hms(2026, 10, 8, 7, 5, 3).unwrap();
    let none = |_: &str| None;
    let db = Path::new("/d/awm.db");
    assert_eq!(
        default_backup_path(db, now, &none),
        Path::new("/d/backups/awm-20261008-070503.db.gz")
    );
    let elsewhere = |k: &str| (k == "AWM_BACKUP_DIR").then(|| "/e".to_string());
    assert_eq!(
        default_backup_path(db, now, &elsewhere),
        Path::new("/e/awm-20261008-070503.db.gz")
    );
    let off = |k: &str| (k == "AWM_BACKUP_COMPRESS").then(|| "off".to_string());
    assert_eq!(
        default_backup_path(db, now, &off),
        Path::new("/d/backups/awm-20261008-070503.db")
    );
    assert!(backup_compress(&none));
    let on = |_: &str| Some("on".to_string());
    assert!(backup_compress(&on));
    for v in ["off", "OFF", "false", "0", "none", "no"] {
        let e = |_: &str| Some(v.to_string());
        assert!(!backup_compress(&e), "{v}");
    }
}

#[test]
fn unique_path_numbers_before_the_extension() {
    let dir = TempDir::new("bk");
    for f in ["awm-1.db.gz", "awm-1.db", "awm-1.dump", "awm-1-2.dump"] {
        std::fs::write(dir.path().join(f), "x").unwrap();
    }
    let p = |f: &str| dir.path().join(f);
    assert_eq!(unique_path(&p("awm-1.db.gz")), p("awm-1-2.db.gz"));
    assert_eq!(unique_path(&p("awm-1.db")), p("awm-1-2.db"));
    assert_eq!(unique_path(&p("awm-1.dump")), p("awm-1-3.dump"));
    assert_eq!(unique_path(&p("awm-2.db.gz")), p("awm-2.db.gz"));
}

#[tokio::test]
async fn gz_backup_is_gzip_smaller_than_the_db_and_leaves_no_temp_files() {
    let dir = TempDir::new("bk");
    let db = seeded(&dir, 200).await;
    let out = dir.path().join("out").join("awm-20260101-000000.db.gz");
    let r = backup_db(db.sqlite_pool(), &out, false).await.unwrap();
    assert_eq!((r.projects, r.tasks), (1, 200));
    assert_eq!(r.bytes, std::fs::metadata(&out).unwrap().len());
    assert!(r.bytes < std::fs::metadata(dir.path().join("awm.db")).unwrap().len() / 3);
    assert!(is_gzip_file(&out));
    assert_eq!(
        names(&dir.path().join("out")),
        ["awm-20260101-000000.db.gz"]
    );
    let plain = dir.path().join("plain.db");
    gunzip_file(&out, &plain).unwrap();
    assert_eq!(
        inspect(&plain).await,
        ("delete".into(), vec!["ok".into()], 200)
    );
    assert!(!is_gzip_file(&plain));
}
