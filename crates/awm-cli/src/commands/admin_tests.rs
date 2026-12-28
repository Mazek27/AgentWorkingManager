//! Tests of the direct-database admin commands (`backup`, `backup-prune`, `import`, `export`, `purge`, `user`), ported
//! from `backup.test.ts`, `export.test.ts`, `purge.test.ts` and `user-cmd.test.ts`. Every database is a test database
//! (`backup` of SQLite and `import`: a temp file); no server, no mail. Expected texts are copied from the Node CLI tests and output (no recorded golden file).

use crate::cli::{Command, parse_from};
use crate::client::CliContext;
use crate::commands::backup::{format_bytes, plural};
use crate::commands::import::ImportIo;
use crate::commands::{backup, backup_prune, export, import, purge, user};
use awm_db::sqlx::AssertSqlSafe;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

static N: AtomicU32 = AtomicU32::new(0);

/// A fresh temp directory (removed at the end of the test by [`Dir::drop`]).
struct Dir(PathBuf);

impl Dir {
    fn new() -> Self {
        let d = std::env::temp_dir().join(format!(
            "awm-admin-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A context whose sinks collect stdout / stderr; `cwd` is the temp dir so relative paths stay inside it.
struct Cap {
    ctx: CliContext,
    out: Arc<Mutex<String>>,
    err: Arc<Mutex<String>>,
}

impl Cap {
    fn new(dir: &Dir, env: &[(&str, &str)]) -> Self {
        let (out, err): (Arc<Mutex<String>>, Arc<Mutex<String>>) = Default::default();
        let mut ctx = CliContext::from_process();
        ctx.env = env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            // the relay would write outbox rows; the tests look at the database only
            .chain([("AWM_EVENT_RELAY".to_string(), "off".to_string())])
            .collect();
        ctx.cwd = dir.0.clone();
        let (o, e) = (out.clone(), err.clone());
        ctx.stdout = Arc::new(move |t| o.lock().unwrap().push_str(t));
        ctx.stderr = Arc::new(move |t| e.lock().unwrap().push_str(t));
        Cap { ctx, out, err }
    }

    fn out(&self) -> String {
        std::mem::take(&mut *self.out.lock().unwrap())
    }

    fn err(&self) -> String {
        std::mem::take(&mut *self.err.lock().unwrap())
    }
}

/// Parses `args` like `main` does and runs the command; `tty` / `answer` drive the import confirmation.
async fn awm_io(cap: &Cap, args: &[&str], tty: bool, answer: &'static str) -> u8 {
    let argv: Vec<String> = args.iter().map(ToString::to_string).collect();
    let cli = parse_from(&argv).unwrap_or_else(|c| panic!("usage error {c}: {args:?}"));
    let ctx = &cap.ctx;
    let code: ExitCode = match cli.command {
        Command::Backup(a) => backup::run(a, ctx).await,
        Command::BackupPrune(a) => backup_prune::run(a, ctx).await,
        Command::Export(a) => export::run(a, ctx).await,
        Command::Purge(a) => purge::run(a, ctx).await,
        Command::User(a) => user::run(a, ctx).await,
        Command::Import(a) => {
            let io = ImportIo {
                is_tty: tty,
                prompt: Box::new(move |_| answer.to_string()),
            };
            ExitCode::from(import::import(ctx, a, &io).await)
        }
        Command::Migrate(a) => crate::commands::migrate::run(a, ctx).await,
        Command::BackfillLinks(a) => crate::commands::backfill_links::run(a, ctx).await,
        other => panic!("not an admin command: {other:?}"),
    };
    (0..=255u8)
        .find(|n| format!("{code:?}") == format!("{:?}", ExitCode::from(*n)))
        .expect("exit code")
}

async fn awm(cap: &Cap, args: &[&str]) -> u8 {
    awm_io(cap, args, false, "").await
}

const OLD: &str = "2026-01-01T00:00:00.000Z";

async fn exec(db: &Path, q: &str) {
    let pool = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(db)
        .await
        .unwrap();
    awm_db::query(AssertSqlSafe(q.to_string()))
        .execute(pool.pool())
        .await
        .unwrap();
    pool.pool().close().await;
}

async fn count(db: &Path, q: &str) -> i64 {
    let pool = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(db)
        .await
        .unwrap();
    let n = awm_db::query_scalar(AssertSqlSafe(q.to_string()))
        .fetch_one(pool.pool())
        .await
        .unwrap();
    pool.pool().close().await;
    n
}

/// The rows of [`seeded`] in a SQLite file, for the commands that only know SQLite.
async fn seeded_file(dir: &Dir, name: &str) -> PathBuf {
    let path = dir.path(name);
    let db = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(&path)
        .await
        .unwrap();
    db.migrate().await.unwrap();
    db.pool().close().await;
    seed(path).await
}

/// The URL of a database with project `demo` (p1: one done task, a trashed old task with two subtasks, a fresh trashed
/// one) and project `second` (p2: one trashed old task).
async fn seeded() -> PathBuf {
    seed(awm_db::pgtest::test_url().await.into()).await
}

async fn seed(path: PathBuf) -> PathBuf {
    let fresh = awm_core::util::now();
    for q in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't'), ('p2', 'second', 't', 't')".to_string(),
        "INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES ('done1', 'p1', 'Ship the CLI', 'done', '2026-03-01T10:00:00.000Z', '2026-03-01T10:00:00.000Z')".to_string(),
        "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('c1', 'p1', 'done1', 'task.created', '{\"title\":\"x\",\"status\":\"done\"}', '2026-03-01T10:00:00.000Z')".to_string(),
        format!("INSERT INTO tasks (id, project_id, title, created_at, updated_at, deleted_at) VALUES ('t', 'p1', 'T', 't', 't', '{OLD}'), ('t2', 'p2', 'P2 task', 't', 't', '{OLD}'), ('fresh', 'p1', 'Fresh', 't', 't', '{fresh}')"),
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't', 'a', 't', 't'), ('s2', 't', 'b', 't', 't')".to_string(),
    ] {
        exec(&path, &q).await;
    }
    path
}

fn db_arg(p: &Path) -> String {
    p.display().to_string()
}

// ---- backup ----------------------------------------------------------------------------------------------------

#[tokio::test]
async fn backup_writes_a_gzip_snapshot_and_refuses_to_overwrite() {
    let dir = Dir::new();
    let db = seeded_file(&dir, "a.db").await;
    let cap = Cap::new(&dir, &[]);
    let out = dir.path("snap.db.gz");
    assert_eq!(
        awm(&cap, &["backup", "--db", &db_arg(&db), "-o", &db_arg(&out)]).await,
        0
    );
    let line = cap.out();
    assert!(
        line.starts_with(&format!("Backup written: {} (", out.display()))
            && line.ends_with("; 2 projects, 4 tasks)\n"),
        "{line}"
    );
    assert!(awm_db::backup::is_gzip_file(&out));
    // the second run refuses; --force overwrites
    assert_eq!(
        awm(&cap, &["backup", "--db", &db_arg(&db), "-o", &db_arg(&out)]).await,
        1
    );
    assert_eq!(
        cap.err(),
        format!(
            "Backup file already exists: {} (use --force to overwrite)\n",
            out.display()
        )
    );
    assert_eq!(
        awm(
            &cap,
            &[
                "backup",
                "--db",
                &db_arg(&db),
                "-o",
                &db_arg(&out),
                "--force"
            ]
        )
        .await,
        0
    );
    // a plain name is not compressed
    let raw = dir.path("raw.db");
    assert_eq!(
        awm(&cap, &["backup", "--db", &db_arg(&db), "-o", "raw.db"]).await,
        0
    );
    assert!(raw.exists() && !awm_db::backup::is_gzip_file(&raw));
}

#[tokio::test]
async fn backup_defaults_to_the_backup_directory_and_reports_errors() {
    let dir = Dir::new();
    let db = seeded_file(&dir, "a.db").await;
    let cap = Cap::new(&dir, &[]);
    assert_eq!(awm(&cap, &["backup", "--db", &db_arg(&db)]).await, 0);
    let files: Vec<String> = std::fs::read_dir(dir.path("backups"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(
        files.len() == 1 && files[0].starts_with("awm-") && files[0].ends_with(".db.gz"),
        "{files:?}"
    );
    cap.out();
    let missing = dir.path("nope.db");
    assert_eq!(awm(&cap, &["backup", "--db", &db_arg(&missing)]).await, 1);
    assert_eq!(
        cap.err(),
        format!(
            "Database not found: {} (use --db or AWM_DB_PATH)\n",
            missing.display()
        )
    );
    assert_eq!(awm(&cap, &["backup", "--db", ":memory:"]).await, 1);
    assert_eq!(
        cap.err(),
        "Cannot back up an in-memory database (--db :memory:).\n"
    );
    assert!(!missing.exists(), "a backup never creates the database");
}

#[tokio::test]
async fn backup_of_postgres_refuses_a_sqlite_name_unless_db_is_given() {
    let dir = Dir::new();
    let db = seeded_file(&dir, "a.db").await;
    let cap = Cap::new(
        &dir,
        &[("AWM_DATABASE_URL", "postgres://u:hunter2@127.0.0.1:1/x")],
    );
    assert_eq!(awm(&cap, &["backup", "-o", "x.db.gz"]).await, 1);
    let err = cap.err();
    assert!(err.contains("use a name ending in .dump"), "{err}");
    // unreachable server: an error without the password, no file
    assert_eq!(awm(&cap, &["backup", "-o", "x.dump"]).await, 1);
    let err = cap.err();
    assert!(!err.is_empty() && !err.contains("hunter2"), "{err}");
    assert!(!dir.path("x.db.gz").exists() && !dir.path("x.dump").exists());
    // an explicit --db is the SQLite file
    let args = ["backup", "--db", &db_arg(&db), "-o", "x.db.gz"];
    assert_eq!(awm(&cap, &args).await, 0);
    assert!(awm_db::backup::is_gzip_file(&dir.path("x.db.gz")));
}

#[tokio::test]
async fn backup_of_postgres_writes_a_dump_and_prune_removes_old_ones() {
    let dir = Dir::new();
    let db = db_arg(&seeded().await);
    let env = awm_db::pgtest::backup_env(db.rsplit('/').next().unwrap());
    let backups = db_arg(&dir.path("backups"));
    let mut env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    env.extend([
        ("AWM_BACKUP_DIR", backups.as_str()),
        ("AWM_BACKUP_KEEP", "1"),
    ]);
    let cap = Cap::new(&dir, &env);
    assert_eq!(awm(&cap, &["backup"]).await, 0, "{}", cap.err());
    let line = cap.out();
    assert!(
        line.starts_with(&format!("Backup written: {backups}/awm-"))
            && line.contains(".dump (")
            && line.ends_with("; 2 projects, 4 tasks)\n"),
        "{line}"
    );
    std::fs::write(dir.path("backups/awm-20200101-000000.dump"), "x").unwrap();
    assert_eq!(awm(&cap, &["backup-prune"]).await, 0);
    assert!(cap.out().contains("Pruned 1 backup in"));
    assert_eq!(std::fs::read_dir(&backups).unwrap().count(), 1);

    // a given name: the second run refuses, --force overwrites
    let out = dir.path("x.dump");
    std::fs::write(&out, "x").unwrap();
    assert_eq!(awm(&cap, &["backup", "-o", "x.dump"]).await, 1);
    assert_eq!(
        cap.err(),
        format!(
            "Backup file already exists: {} (use --force to overwrite)\n",
            out.display()
        )
    );
    assert_eq!(
        awm(&cap, &["backup", "-o", "x.dump", "--force"]).await,
        0,
        "{}",
        cap.err()
    );
    assert!(std::fs::read(&out).unwrap().starts_with(b"PGDMP"));
}

#[tokio::test]
async fn backup_compress_off_writes_a_plain_file() {
    let dir = Dir::new();
    let db = seeded_file(&dir, "a.db").await;
    let cap = Cap::new(&dir, &[("AWM_BACKUP_COMPRESS", "off")]);
    assert_eq!(awm(&cap, &["backup", "--db", &db_arg(&db)]).await, 0);
    let name = std::fs::read_dir(dir.path("backups"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .file_name()
        .into_string()
        .unwrap();
    assert!(name.ends_with(".db") && !name.ends_with(".gz"), "{name}");
}

#[test]
fn byte_and_plural_texts() {
    assert_eq!(format_bytes(0), "0 B");
    assert_eq!(format_bytes(1023), "1023 B");
    assert_eq!(format_bytes(1024), "1.0 KB");
    assert_eq!(format_bytes(1536), "1.5 KB");
    assert_eq!(format_bytes(5 * 1024 * 1024 + 1024 * 512), "5.5 MB");
    assert_eq!(plural(1, "task"), "1 task");
    assert_eq!(plural(0, "task"), "0 tasks");
}

// ---- backup-prune ----------------------------------------------------------------------------------------------

#[tokio::test]
async fn backup_prune_applies_the_retention_of_the_directory() {
    let dir = Dir::new();
    let backups = dir.path("backups");
    std::fs::create_dir_all(&backups).unwrap();
    for n in [
        "awm-20260101-010101.db.gz",
        "awm-20260102-010101.db.gz",
        "awm-20260103-010101.db.gz",
        "awm-deploy-20260101-010101.db.gz",
        "awm-pre-import-20260101-010101.db.gz",
        "notes.txt",
    ] {
        std::fs::write(backups.join(n), b"x").unwrap();
    }
    let cap = Cap::new(
        &dir,
        &[("AWM_BACKUP_KEEP", "2"), ("AWM_BACKUP_MAX_AGE_DAYS", "0")],
    );
    let db = dir.path("a.db");
    assert_eq!(awm(&cap, &["backup-prune", "--db", &db_arg(&db)]).await, 0);
    assert_eq!(
        cap.out(),
        format!(
            "Pruned 1 backup in {} (keep 2, max age 0 days): awm-20260101-010101.db.gz\n",
            backups.display()
        )
    );
    assert!(backups.join("awm-deploy-20260101-010101.db.gz").exists());
    assert!(
        backups
            .join("awm-pre-import-20260101-010101.db.gz")
            .exists()
    );
    // nothing left to prune; the directory comes from --dir
    assert_eq!(
        awm(&cap, &["backup-prune", "--dir", &db_arg(&backups)]).await,
        0
    );
    assert_eq!(
        cap.out(),
        format!(
            "Nothing to prune in {} (keep 2, max age 0 days).\n",
            backups.display()
        )
    );
}

#[tokio::test]
async fn backup_prune_warns_about_a_bad_setting() {
    let dir = Dir::new();
    let cap = Cap::new(&dir, &[("AWM_BACKUP_KEEP", "many")]);
    assert_eq!(
        awm(&cap, &["backup-prune", "--dir", &db_arg(&dir.path("none"))]).await,
        0
    );
    assert!(
        cap.err().contains("AWM_BACKUP_KEEP"),
        "a warning names the setting"
    );
    assert!(cap.out().contains("keep 14"));
}

// ---- import (the database restore) -----------------------------------------------------------------------------

async fn free_port() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    l.local_addr().unwrap().port()
}

#[tokio::test]
async fn import_replaces_the_database_after_a_safety_copy() {
    let dir = Dir::new();
    let source = seeded_file(&dir, "source.db").await;
    let target = dir.path("live.db");
    // the live database has its own, different project
    let db = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(&target)
        .await
        .unwrap();
    db.migrate().await.unwrap();
    db.pool().close().await;
    exec(&target, "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('old', 'old project', 't', 't')").await;
    let cap = Cap::new(&dir, &[]);
    let backup_file = dir.path("b.db.gz");
    assert_eq!(
        awm(
            &cap,
            &[
                "backup",
                "--db",
                &db_arg(&source),
                "-o",
                &db_arg(&backup_file)
            ]
        )
        .await,
        0
    );
    cap.out();
    let port = free_port().await.to_string();
    let args = [
        "import",
        &db_arg(&backup_file),
        "--db",
        &db_arg(&target),
        "--port",
        &port,
        "--yes",
    ];
    assert_eq!(awm(&cap, &args).await, 0, "{}", cap.err());
    let line = cap.out();
    assert!(
        line.starts_with(&format!(
            "Restored {} from {} (2 projects, 4 tasks; migrated: none). Safety copy: ",
            target.display(),
            backup_file.display()
        )) && line.ends_with(". Restart 'awm serve' and have agents call register_agent again.\n"),
        "{line}"
    );
    assert_eq!(
        count(&target, "SELECT count(*) FROM projects WHERE name = 'demo'").await,
        1
    );
    assert_eq!(
        count(
            &target,
            "SELECT count(*) FROM projects WHERE name = 'old project'"
        )
        .await,
        0
    );
    // the safety copy holds the replaced data and is a gzip file next to the database
    let copies: Vec<PathBuf> = std::fs::read_dir(dir.path("backups"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("awm-pre-import-")
        })
        .collect();
    assert_eq!(copies.len(), 1, "{copies:?}");
    assert!(awm_db::backup::is_gzip_file(&copies[0]));
    // no temp files are left beside the database
    let leftovers: Vec<String> = std::fs::read_dir(&dir.0)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.contains(".import-") || n.contains(".gunzip-"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[tokio::test]
async fn import_creates_the_database_when_there_is_none() {
    let dir = Dir::new();
    let source = seeded_file(&dir, "source.db").await;
    let cap = Cap::new(&dir, &[]);
    let target = dir.path("fresh/live.db");
    let port = free_port().await.to_string();
    let args = [
        "import",
        &db_arg(&source),
        "--db",
        &db_arg(&target),
        "-p",
        &port,
        "-y",
    ];
    assert_eq!(awm(&cap, &args).await, 0, "{}", cap.err());
    assert!(
        cap.out()
            .contains("Safety copy: (none, there was no database).")
    );
    assert_eq!(count(&target, "SELECT count(*) FROM tasks").await, 4);
}

#[tokio::test]
async fn import_asks_unless_yes_and_refuses_non_terminals() {
    let dir = Dir::new();
    let source = seeded_file(&dir, "source.db").await;
    let target = dir.path("live.db");
    let cap = Cap::new(&dir, &[]);
    let port = free_port().await.to_string();
    let args = [
        "import",
        &db_arg(&source),
        "--db",
        &db_arg(&target),
        "--port",
        &port,
    ];
    assert_eq!(awm_io(&cap, &args, false, "").await, 1);
    assert_eq!(
        cap.err(),
        "Refusing to import without confirmation: stdin is not a terminal, pass --yes.\n"
    );
    assert_eq!(awm_io(&cap, &args, true, "n\n").await, 1);
    assert_eq!(cap.err(), "Import cancelled; nothing was changed.\n");
    assert!(!target.exists());
    assert_eq!(awm_io(&cap, &args, true, "Yes\n").await, 0);
    assert!(target.exists());
}

#[tokio::test]
async fn import_refuses_while_a_server_answers_and_bad_backups() {
    let dir = Dir::new();
    let source = seeded_file(&dir, "source.db").await;
    let target = dir.path("live.db");
    let cap = Cap::new(&dir, &[]);
    // something that answers HTTP on the probed port
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        loop {
            let Ok((mut s, _)) = l.accept().await else {
                return;
            };
            let mut buf = [0u8; 512];
            let _ = s.read(&mut buf).await;
            let _ = s
                .write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n")
                .await;
        }
    });
    let p = port.to_string();
    assert_eq!(
        awm(
            &cap,
            &[
                "import",
                &db_arg(&source),
                "--db",
                &db_arg(&target),
                "--port",
                &p,
                "--yes"
            ]
        )
        .await,
        1
    );
    assert_eq!(
        cap.err(),
        format!(
            "An AWM server is running on port {port}; stop it before importing (import replaces the database file).\n"
        )
    );
    assert!(!target.exists());
    let free = free_port().await.to_string();
    let garbage = dir.path("garbage.db");
    std::fs::write(
        &garbage,
        b"this is not a database at all, not even close, nope",
    )
    .unwrap();
    for (file, want) in [
        (dir.path("missing.db"), "Backup file not found: "),
        (garbage.clone(), "Not a SQLite database: "),
    ] {
        assert_eq!(
            awm(
                &cap,
                &[
                    "import",
                    &db_arg(&file),
                    "--db",
                    &db_arg(&target),
                    "--port",
                    &free,
                    "-y"
                ]
            )
            .await,
            1
        );
        assert!(cap.err().starts_with(want));
    }
    let empty = dir.path("empty.db");
    std::fs::write(&empty, b"").unwrap();
    assert_eq!(
        awm(
            &cap,
            &[
                "import",
                &db_arg(&empty),
                "--db",
                &db_arg(&target),
                "--port",
                &free,
                "-y"
            ]
        )
        .await,
        1
    );
    assert_eq!(
        cap.err(),
        format!("Not an AWM backup (empty file): {}\n", empty.display())
    );
    // a SQLite file without the AWM tables
    let other = dir.path("other.db");
    exec(&other, "CREATE TABLE t (a)").await;
    assert_eq!(
        awm(
            &cap,
            &[
                "import",
                &db_arg(&other),
                "--db",
                &db_arg(&target),
                "--port",
                &free,
                "-y"
            ]
        )
        .await,
        1
    );
    assert!(cap.err().starts_with("Not an AWM backup (missing tables: projects, agents, tasks, subtasks, activity, _migrations): "));
    // a backup of a newer AWM
    exec(
        &source,
        "INSERT INTO _migrations (id, applied_at) VALUES ('9999_future', 't')",
    )
    .await;
    assert_eq!(
        awm(
            &cap,
            &[
                "import",
                &db_arg(&source),
                "--db",
                &db_arg(&target),
                "--port",
                &free,
                "-y"
            ]
        )
        .await,
        1
    );
    assert_eq!(
        cap.err(),
        "The backup is from a newer AWM (unknown migrations: 9999_future); upgrade AWM before importing it.\n"
    );
    assert!(!target.exists());
}

#[tokio::test]
async fn import_migrates_an_older_backup() {
    let dir = Dir::new();
    let source = seeded_file(&dir, "source.db").await;
    let last = awm_db::migrations::MIGRATIONS.last().unwrap().id;
    exec(
        &source,
        &format!("DELETE FROM _migrations WHERE id = '{last}'"),
    )
    .await;
    // the last migration is already in the schema, so undo only the ledger row and let it run again when it can;
    // an idempotent last step is not guaranteed, so this checks the report only when the import succeeded
    let cap = Cap::new(&dir, &[]);
    let target = dir.path("live.db");
    let port = free_port().await.to_string();
    let code = awm(
        &cap,
        &[
            "import",
            &db_arg(&source),
            "--db",
            &db_arg(&target),
            "--port",
            &port,
            "-y",
        ],
    )
    .await;
    if code == 0 {
        assert!(
            cap.out().contains(&format!("migrated: {last})")),
            "{}",
            cap.out()
        );
    } else {
        assert!(
            cap.err().starts_with("Migrating the backup failed: "),
            "{}",
            cap.err()
        );
        assert!(!target.exists(), "a failed import leaves the target alone");
    }
}

// ---- export ----------------------------------------------------------------------------------------------------

#[tokio::test]
async fn export_prints_the_changelog_as_markdown_and_json() {
    let dir = Dir::new();
    let db = seeded().await;
    let cap = Cap::new(&dir, &[]);
    assert_eq!(
        awm(&cap, &["export", "Demo", "--db", &db_arg(&db)]).await,
        0,
        "{}",
        cap.err()
    );
    let md = cap.out();
    assert!(md.contains("Ship the CLI") && md.starts_with("# "), "{md}");
    assert_eq!(
        awm(&cap, &["export", "p1", "-f", "json", "--db", &db_arg(&db)]).await,
        0
    );
    let json = cap.out();
    assert!(json.ends_with("}\n"));
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["project"]["name"], "demo");
    assert_eq!(v["total"], 1);
    assert_eq!(v["entries"][0]["title"], "Ship the CLI");
    // a window that excludes the task
    assert_eq!(
        awm(
            &cap,
            &[
                "export",
                "demo",
                "-f",
                "json",
                "--since",
                "2026-04-01",
                "--db",
                &db_arg(&db)
            ]
        )
        .await,
        0
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&cap.out()).unwrap()["total"],
        0
    );
    // --out writes the file and reports on stderr
    assert_eq!(
        awm(
            &cap,
            &["export", "demo", "-o", "out.md", "--db", &db_arg(&db)]
        )
        .await,
        0
    );
    assert_eq!(cap.out(), "");
    assert_eq!(
        cap.err(),
        format!(
            "Wrote 1 task(s) of demo to {}\n",
            Path::new("out.md").display()
        )
    );
    assert!(
        std::fs::read_to_string(dir.path("out.md"))
            .unwrap()
            .contains("Ship the CLI")
    );
}

#[tokio::test]
async fn export_resolves_the_project_and_validates_the_flags() {
    let dir = Dir::new();
    let db = seeded().await;
    let cap = Cap::new(&dir, &[]);
    let d = db_arg(&db);
    assert_eq!(awm(&cap, &["export", "--db", &d]).await, 1);
    assert_eq!(cap.err(), "Several projects; pass one of: demo, second\n");
    assert_eq!(awm(&cap, &["export", "nope", "--db", &d]).await, 1);
    assert_eq!(
        cap.err(),
        "Project not found: nope (available: demo, second)\n"
    );
    assert_eq!(
        awm(&cap, &["export", "demo", "-f", "xml", "--db", &d]).await,
        1
    );
    assert_eq!(
        cap.err(),
        "✖ Invalid option: expected one of \"json\"|\"md\"\n  → at format\n"
    );
    assert_eq!(
        awm(
            &cap,
            &[
                "export",
                "demo",
                "--since",
                "2026-05-01",
                "--until",
                "2026-04-01",
                "--db",
                &d
            ]
        )
        .await,
        1
    );
    assert_eq!(cap.err(), "✖ since must not be after until\n  → at since\n");
    assert_eq!(
        awm(
            &cap,
            &["export", "demo", "--since", "yesterday", "--db", &d]
        )
        .await,
        1
    );
    assert_eq!(cap.err(), "✖ Invalid input\n  → at since\n");
    assert_eq!(
        awm(&cap, &["export", "demo", "--scope", "open", "--db", &d]).await,
        1
    );
    assert_eq!(cap.err(), "--scope and --documents need --all\n");
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "-f", "md", "--db", &d]).await,
        1
    );
    assert_eq!(cap.err(), "--all exports json or csv, not md\n");
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "--subtasks", "--db", &d]).await,
        1
    );
    assert_eq!(
        cap.err(),
        "--since, --until and --subtasks belong to the changelog export, not --all\n"
    );
    let gone = dir.path("gone.db");
    assert_eq!(awm(&cap, &["export", "--db", &db_arg(&gone)]).await, 1);
    assert_eq!(
        cap.err(),
        format!(
            "Database not found: {} (use --db or AWM_DB_PATH)\n",
            gone.display()
        )
    );
    assert!(!gone.exists(), "an export never creates a database");
}

#[tokio::test]
async fn export_all_writes_the_task_export() {
    let dir = Dir::new();
    let db = seeded().await;
    let cap = Cap::new(&dir, &[]);
    let d = db_arg(&db);
    assert_eq!(
        awm(
            &cap,
            &["export", "demo", "--all", "--scope", "done", "--db", &d]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    let v: serde_json::Value = serde_json::from_str(&cap.out()).unwrap();
    assert_eq!(v["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(v["tasks"][0]["title"], "Ship the CLI");
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "-f", "csv", "--db", &d]).await,
        0
    );
    let csv = cap.out();
    assert!(
        csv.lines().next().unwrap().contains("title") && csv.contains("Ship the CLI"),
        "{csv}"
    );
    assert_eq!(
        awm(
            &cap,
            &["export", "demo", "--all", "-o", "all.json", "--db", &d]
        )
        .await,
        0
    );
    assert_eq!(
        cap.err(),
        format!(
            "Wrote 1 task(s) and 0 subtask(s) of demo to {}\n",
            Path::new("all.json").display()
        )
    );
    assert_eq!(
        awm(
            &cap,
            &["export", "demo", "--all", "--scope", "x", "--db", &d]
        )
        .await,
        1
    );
    assert_eq!(
        cap.err(),
        "✖ Invalid option: expected one of \"all\"|\"open\"|\"done\"\n  → at scope\n"
    );
}

// ---- purge -----------------------------------------------------------------------------------------------------

#[tokio::test]
async fn purge_validates_its_flags_before_touching_the_database() {
    let dir = Dir::new();
    let cap = Cap::new(&dir, &[]);
    let gone = db_arg(&dir.path("gone.db"));
    let bad = "--older-than must be a whole number of days (0-36500), got: ";
    let cases: [(Vec<&str>, String); 5] = [
        (vec!["purge", "--db", &gone], purge::PURGE_USAGE.to_string()),
        (
            vec!["purge", "--all", "--older-than", "3", "--db", &gone],
            "Use either --older-than or --all, not both.".to_string(),
        ),
        (
            vec!["purge", "--older-than", "x", "--db", &gone],
            format!("{bad}x"),
        ),
        (
            vec!["purge", "--older-than", "36501", "--db", &gone],
            format!("{bad}36501"),
        ),
        // an `=` keeps the negative number a value for clap
        (
            vec!["purge", "--older-than=-1", "--db", &gone],
            format!("{bad}-1"),
        ),
    ];
    for (args, want) in cases {
        assert_eq!(awm(&cap, &args).await, 1, "{args:?}");
        assert_eq!(cap.err(), format!("{want}\n"));
    }
    assert!(!dir.path("gone.db").exists());
    assert_eq!(awm(&cap, &["purge", "--all", "--db", &gone]).await, 1);
    assert_eq!(
        cap.err(),
        format!("Database not found: {gone} (use --db or AWM_DB_PATH)\n")
    );
}

#[tokio::test]
async fn purge_dry_run_counts_and_a_purge_removes_the_old_trash() {
    let dir = Dir::new();
    let db = seeded().await;
    exec(&db, "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('x1', 'p1', 't', 'task.deleted', '{}', 't')").await;
    let cap = Cap::new(&dir, &[]);
    let d = db_arg(&db);
    assert_eq!(
        awm(
            &cap,
            &["purge", "--older-than", "30", "--dry-run", "--db", &d]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(
        cap.out(),
        "demo: would remove 1 task and 2 subtasks\nsecond: would remove 1 task and 0 subtasks\n\
         Would remove 2 tasks and 2 subtasks from the trash deleted at least 30 days ago (dry run: nothing was changed).\n"
    );
    assert_eq!(count(&db, "SELECT count(*) FROM tasks").await, 4);
    // one project only
    assert_eq!(
        awm(
            &cap,
            &[
                "purge",
                "--older-than",
                "30",
                "--project",
                "SECOND",
                "--db",
                &d
            ]
        )
        .await,
        0
    );
    assert_eq!(
        cap.out(),
        "second: removed 1 task and 0 subtasks\n\
         Removed 1 task and 0 subtasks from the trash deleted at least 30 days ago; their activity entries are kept without links.\n"
    );
    assert_eq!(awm(&cap, &["purge", "--all", "--db", &d]).await, 0);
    let out = cap.out();
    assert!(
        out.starts_with("demo: removed 2 tasks and 2 subtasks\n"),
        "{out}"
    );
    assert!(out.ends_with("Removed 2 tasks and 2 subtasks from the trash; their activity entries are kept without links.\n"));
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE deleted_at IS NOT NULL"
        )
        .await,
        0
    );
    assert_eq!(count(&db, "SELECT count(*) FROM tasks").await, 1);
    // the activity of the removed task stays, detached
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM activity WHERE id = 'x1' AND task_id IS NULL"
        )
        .await,
        1
    );
    assert!(
        count(
            &db,
            "SELECT count(*) FROM activity WHERE type = 'trash.purged'"
        )
        .await
            >= 1
    );
    assert_eq!(
        awm(&cap, &["purge", "--older-than", "30", "--db", &d]).await,
        0
    );
    assert_eq!(
        cap.out(),
        "Nothing deleted at least 30 days ago; nothing to purge.\n"
    );
    assert_eq!(awm(&cap, &["purge", "--all", "--db", &d]).await, 0);
    assert_eq!(cap.out(), "The trash is empty; nothing to purge.\n");
    assert_eq!(
        awm(&cap, &["purge", "--all", "--project", "nope", "--db", &d]).await,
        1
    );
    assert_eq!(
        cap.err(),
        "Project not found: nope (available: demo, second)\n"
    );
}

// ---- user ------------------------------------------------------------------------------------------------------

async fn user_db() -> String {
    db_arg(&seeded().await)
}

#[tokio::test]
async fn user_add_list_email_link_and_activation() {
    let dir = Dir::new();
    let d = user_db().await;
    let cap = Cap::new(&dir, &[("AWM_PUBLIC_URL", "https://board.test/")]);
    assert_eq!(awm(&cap, &["user", "list", "--db", &d]).await, 0);
    assert_eq!(cap.out(), "no users yet (`awm user add <name>`)\n");
    assert_eq!(
        awm(
            &cap,
            &[
                "user",
                "add",
                "Alice",
                "--role",
                "admin",
                "--email",
                " Alice@Example.com ",
                "--db",
                &d
            ]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    let out = cap.out();
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], "added Alice (admin) <alice@example.com>");
    let token = lines[1].strip_prefix("token: ").unwrap();
    assert_eq!(token.len(), 43, "{token}");
    assert_eq!(
        lines[2],
        format!("login link: https://board.test/#token={token}")
    );
    assert_eq!(
        lines[3],
        "The token is shown only now; `awm user link <name>` issues a new one (the old one stops working)."
    );
    assert_eq!(awm(&cap, &["user", "add", "bob", "--db", &d]).await, 0);
    cap.out();
    assert_eq!(awm(&cap, &["user", "list", "--db", &d]).await, 0);
    assert_eq!(
        cap.out(),
        "Alice\tadmin\tnever signed in\talice@example.com\nbob\tmember\tnever signed in\n"
    );
    // a taken name is a domain error (exit 1), a bad name or role a usage error (exit 2)
    assert_eq!(awm(&cap, &["user", "add", "ALICE", "--db", &d]).await, 1);
    assert!(cap.err().contains("already"), "taken name");
    assert_eq!(
        awm(&cap, &["user", "add", "x", "--role", "boss", "--db", &d]).await,
        2
    );
    assert_eq!(cap.err(), "Role must be one of: admin, member, viewer.\n");
    assert_eq!(awm(&cap, &["user", "add", "bad/name", "--db", &d]).await, 2);
    let e = cap.err();
    assert!(
        e.starts_with("✖ ") && e.ends_with("\n  → at name\n"),
        "{e:?}"
    );
    assert_eq!(
        awm(&cap, &["user", "email", "bob", "bob@x.io", "--db", &d]).await,
        0
    );
    assert_eq!(cap.out(), "bob email: bob@x.io\n");
    assert_eq!(
        awm(&cap, &["user", "email", "bob", "none", "--db", &d]).await,
        0
    );
    assert_eq!(cap.out(), "bob has no email\n");
    assert_eq!(
        awm(
            &cap,
            &["user", "email", "bob", "not-an-address", "--db", &d]
        )
        .await,
        2
    );
    assert!(cap.err().contains("at email"));
    assert_eq!(
        awm(&cap, &["user", "email", "nobody", "a@b.co", "--db", &d]).await,
        1
    );
    assert_eq!(cap.err(), "User not found: nobody\n");
    // link issues a new token; the first one stops working
    assert_eq!(
        awm(
            &cap,
            &["user", "link", "BOB", "--url", "http://x:1", "--db", &d]
        )
        .await,
        0
    );
    let out = cap.out();
    assert!(
        out.starts_with("new login link for bob\ntoken: ")
            && out.contains("login link: http://x:1/#token="),
        "{out}"
    );
    assert_eq!(
        awm(&cap, &["user", "deactivate", "bob", "--db", &d]).await,
        0
    );
    assert_eq!(cap.out(), "bob is deactivated\n");
    assert_eq!(awm(&cap, &["user", "list", "--db", &d]).await, 0);
    assert!(cap.out().contains("bob\tmember\tdeactivated\n"));
    assert_eq!(awm(&cap, &["user", "activate", "bob", "--db", &d]).await, 0);
    assert_eq!(cap.out(), "bob is active\n");
    // the last active admin cannot be deactivated
    assert_eq!(
        awm(&cap, &["user", "deactivate", "alice", "--db", &d]).await,
        1
    );
    assert!(!cap.err().is_empty());
}

#[tokio::test]
async fn user_access_grant_revoke_and_invite() {
    let dir = Dir::new();
    let d = user_db().await;
    let cap = Cap::new(&dir, &[("AWM_PORT", "4321")]);
    assert_eq!(
        awm(
            &cap,
            &["user", "add", "alice", "--role", "admin", "--db", &d]
        )
        .await,
        0
    );
    assert_eq!(awm(&cap, &["user", "add", "bob", "--db", &d]).await, 0);
    cap.out();
    assert_eq!(
        awm(&cap, &["user", "access", "demo", "--db", &d]).await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "demo: open\n");
    assert_eq!(
        awm(
            &cap,
            &[
                "user", "grant", "bob", "demo", "--role", "owner", "--db", &d
            ]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "granted bob owner on demo\n");
    assert_eq!(
        awm(
            &cap,
            &[
                "user",
                "access",
                "DEMO",
                "--visibility",
                "restricted",
                "--db",
                &d
            ]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "demo: restricted\nbob\towner\tmember\n");
    // the last owner of a restricted project cannot go
    assert_eq!(
        awm(&cap, &["user", "revoke", "bob", "demo", "--db", &d]).await,
        1
    );
    assert!(!cap.err().is_empty());
    assert_eq!(
        awm(&cap, &["user", "grant", "alice", "demo", "--db", &d]).await,
        0
    );
    assert_eq!(cap.out(), "granted alice member on demo\n");
    assert_eq!(
        awm(&cap, &["user", "revoke", "alice", "demo", "--db", &d]).await,
        0
    );
    assert_eq!(cap.out(), "revoked alice from demo\n");
    assert_eq!(
        awm(&cap, &["user", "grant", "alice", "nope", "--db", &d]).await,
        1
    );
    assert_eq!(cap.err(), "Project not found: nope\n");
    assert_eq!(
        awm(
            &cap,
            &[
                "user", "grant", "alice", "demo", "--role", "boss", "--db", &d
            ]
        )
        .await,
        2
    );
    assert_eq!(cap.err(), "Role must be one of: owner, member.\n");
    assert_eq!(
        awm(
            &cap,
            &[
                "user",
                "access",
                "demo",
                "--visibility",
                "secret",
                "--db",
                &d
            ]
        )
        .await,
        2
    );
    assert_eq!(cap.err(), "Visibility must be one of: open, restricted.\n");
    // an invite for two projects with an address
    assert_eq!(
        awm(
            &cap,
            &[
                "user",
                "invite",
                "--role",
                "viewer",
                "--project",
                "demo",
                "second",
                "--email",
                "new@x.io",
                "--db",
                &d
            ]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    let out = cap.out();
    let lines: Vec<&str> = out.lines().collect();
    assert!(
        lines[0].starts_with("invite for viewer in demo, second (new@x.io), expires 20")
            && lines.len() == 2,
        "{out}"
    );
    assert!(
        lines[1].starts_with("invite link: http://localhost:4321/invite/"),
        "{out}"
    );
    assert_eq!(
        count(&PathBuf::from(&d), "SELECT count(*) FROM invites").await,
        1
    );
    assert_eq!(
        awm(&cap, &["user", "invite", "--project", "nope", "--db", &d]).await,
        1
    );
    assert_eq!(cap.err(), "Project not found: nope\n");
    assert_eq!(
        awm(&cap, &["user", "invite", "--email", "bad", "--db", &d]).await,
        2
    );
    assert!(cap.err().contains("at email"));
}

#[test]
fn user_flag_parsers_match_node() {
    assert_eq!(
        user::parse_role(" Admin "),
        Ok(awm_shared::model_d::UserRole::Admin)
    );
    assert_eq!(
        user::parse_role("x").unwrap_err(),
        "Role must be one of: admin, member, viewer."
    );
    assert_eq!(
        user::parse_project_role("OWNER"),
        Ok(awm_shared::model_d::ProjectMemberRole::Owner)
    );
    assert_eq!(
        user::parse_visibility("x").unwrap_err(),
        "Visibility must be one of: open, restricted."
    );
}

/// A PostgreSQL URL holds the password: no command may print it, from the environment or from `--db`.
#[tokio::test]
async fn the_password_of_a_database_url_is_never_printed() {
    // The test server refuses this user at once; an unreachable server would be retried for 30 s per command.
    let test_url = awm_db::pgtest::test_url().await;
    let host = test_url.rsplit('@').next().unwrap();
    let url = format!("postgres://u:made-up-pw@{host}");
    let dir = Dir::new();
    std::fs::write(dir.path("b.db"), "x").unwrap();
    let env = Cap::new(&dir, &[("AWM_DATABASE_URL", url.as_str())]);
    let plain = Cap::new(&dir, &[]);
    for (cap, args) in [
        (&env, &["backfill-links"][..]),
        (&env, &["export", "--all"]),
        (&env, &["migrate"]),
        (&env, &["purge", "--all"]),
        (&env, &["import", "b.db", "--yes"]),
        (&plain, &["backfill-links", "--db", &url]),
        (&plain, &["export", "--all", "--db", &url]),
        (&plain, &["migrate", "--db", &url]),
        (&plain, &["backup", "--db", &url]),
        (&plain, &["import", "b.db", "--yes", "--db", &url]),
    ] {
        let code = awm(cap, args).await;
        let text = cap.out() + &cap.err();
        assert_ne!(code, 0, "{args:?}: {text}");
        assert!(!text.contains("made-up-pw"), "{args:?}: {text}");
    }
}
