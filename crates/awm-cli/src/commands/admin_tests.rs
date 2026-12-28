//! Tests of the direct-database admin commands (`backup`, `backup-prune`, `import`, `export`, `purge`, `user`), ported
//! from `backup.test.ts`, `export.test.ts`, `purge.test.ts` and `user-cmd.test.ts`. Every database is a test database;
//! no server, no mail. Expected texts are copied from the Node CLI tests and output (no recorded golden file).

use crate::cli::{Command, parse_from};
use crate::client::CliContext;
use crate::commands::backup::{format_bytes, plural};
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

    /// With the database of the test.
    fn on(mut self, url: &str) -> Self {
        self.ctx.env.insert("AWM_DATABASE_URL".into(), url.into());
        self
    }

    fn out(&self) -> String {
        std::mem::take(&mut *self.out.lock().unwrap())
    }

    fn err(&self) -> String {
        std::mem::take(&mut *self.err.lock().unwrap())
    }
}

/// Parses `args` like `main` does and runs the command.
async fn awm(cap: &Cap, args: &[&str]) -> u8 {
    let argv: Vec<String> = args.iter().map(ToString::to_string).collect();
    let cli = parse_from(&argv).unwrap_or_else(|c| panic!("usage error {c}: {args:?}"));
    let ctx = &cap.ctx;
    let code: ExitCode = match cli.command {
        Command::Backup(a) => backup::run(a, ctx).await,
        Command::BackupPrune(a) => backup_prune::run(a, ctx).await,
        Command::Export(a) => export::run(a, ctx).await,
        Command::Purge(a) => purge::run(a, ctx).await,
        Command::User(a) => user::run(a, ctx).await,
        Command::Import(a) => import::run(a, ctx).await,
        Command::Migrate(a) => crate::commands::migrate::run(a, ctx).await,
        Command::BackfillLinks(a) => crate::commands::backfill_links::run(a, ctx).await,
        other => panic!("not an admin command: {other:?}"),
    };
    (0..=255u8)
        .find(|n| format!("{code:?}") == format!("{:?}", ExitCode::from(*n)))
        .expect("exit code")
}

const OLD: &str = "2026-01-01T00:00:00.000Z";

async fn exec(db: &Path, q: &str) {
    let pool = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(&db.to_string_lossy())
        .await
        .unwrap();
    awm_db::query(AssertSqlSafe(q.to_string()))
        .execute(pool.pool())
        .await
        .unwrap();
    pool.pool().close().await;
}

async fn count(db: &Path, q: &str) -> i64 {
    let pool = awm_db::Db::<awm_shared::model_d::ServerEvent>::open(&db.to_string_lossy())
        .await
        .unwrap();
    let n = awm_db::query_scalar(AssertSqlSafe(q.to_string()))
        .fetch_one(pool.pool())
        .await
        .unwrap();
    pool.pool().close().await;
    n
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
async fn backup_refuses_an_old_name_and_a_missing_url() {
    let dir = Dir::new();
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
    // without a URL there is nothing to dump
    let no_url = Cap::new(&dir, &[]);
    assert_eq!(awm(&no_url, &["backup", "-o", "y.dump"]).await, 1);
    assert_eq!(no_url.err(), format!("{}\n", crate::client::NEEDS_DATABASE));
    assert!(!dir.path("y.dump").exists());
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
    let cap = {
        let mut cap = cap;
        cap.ctx.env.insert("AWM_HOME".into(), db_arg(&dir.0));
        cap
    };
    assert_eq!(awm(&cap, &["backup-prune"]).await, 0);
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

// ---- import ----------------------------------------------------------------------------------------------------

/// A context for `awm import` into the database at `url`: the tools of the tests, a data directory in `dir` and a
/// port nothing answers on.
fn importer(dir: &Dir, url: &str) -> Cap {
    let env = awm_db::pgtest::backup_env(url.rsplit('/').next().unwrap());
    let home = db_arg(&dir.0);
    let mut env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    env.extend([("AWM_HOME", home.as_str()), ("AWM_PORT", "1")]);
    Cap::new(dir, &env)
}

fn safety_copies(dir: &Dir) -> Vec<PathBuf> {
    std::fs::read_dir(dir.path("backups"))
        .into_iter()
        .flatten()
        .map(|e| e.unwrap().path())
        .filter(|p| db_arg(p).contains("awm-pre-import-"))
        .collect()
}

/// `p.dump` in `dir`: a backup of a seeded database (2 projects, 4 tasks).
async fn dump_of_seeded(dir: &Dir) {
    let db = db_arg(&seeded().await);
    let cap = importer(dir, &db);
    assert_eq!(
        awm(&cap, &["backup", "-o", "p.dump"]).await,
        0,
        "{}",
        cap.err()
    );
}

/// Removes project `second` and its task: 1 project and 3 tasks are left.
async fn drop_second(db: &Path) {
    exec(db, "DELETE FROM tasks WHERE project_id = 'p2'").await;
    exec(db, "DELETE FROM projects WHERE id = 'p2'").await;
}

const PROJECTS: &str = "SELECT count(*) FROM projects";

#[tokio::test]
async fn import_replaces_the_database_and_keeps_a_safety_copy() {
    let dir = Dir::new();
    dump_of_seeded(&dir).await;
    let target = seeded().await;
    exec(
        &target,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p3', 'third', 't', 't')",
    )
    .await;
    let cap = importer(&dir, &db_arg(&target));
    assert_eq!(
        awm(&cap, &["import", "p.dump", "--yes"]).await,
        0,
        "{}",
        cap.err()
    );
    let safety = safety_copies(&dir);
    assert_eq!(safety.len(), 1);
    assert_eq!(
        cap.out(),
        format!(
            "Safety copy: {}\nDatabase replaced with {} (2 projects, 4 tasks)\n",
            safety[0].display(),
            dir.path("p.dump").display()
        )
    );
    assert_eq!(count(&target, PROJECTS).await, 2);
    // the safety copy brings the old state back
    assert_eq!(
        awm(&cap, &["import", &db_arg(&safety[0]), "--yes"]).await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(count(&target, PROJECTS).await, 3);
}

#[tokio::test]
async fn import_into_an_empty_database_needs_no_safety_copy() {
    let dir = Dir::new();
    dump_of_seeded(&dir).await;
    let dump = dir.path("p.dump");
    awm_db::pgtest::with_pg(|pool| async move {
        let name = awm_db::pgtest::database_name(&pool).await;
        let url = awm_db::pgtest::backup_env(&name).remove(0).1;
        let cap = importer(&dir, &url);
        assert_eq!(
            awm(&cap, &["import", &db_arg(&dump), "--yes"]).await,
            0,
            "{}",
            cap.err()
        );
        assert!(cap.out().ends_with("(2 projects, 4 tasks)\n"));
        assert!(safety_copies(&dir).is_empty());
        assert_eq!(count(Path::new(&url), PROJECTS).await, 2);
    })
    .await;
}

#[tokio::test]
async fn import_refuses_before_anything_changes() {
    let dir = Dir::new();
    dump_of_seeded(&dir).await;
    let target = seeded().await;
    drop_second(&target).await;
    let cap = importer(&dir, &db_arg(&target));
    std::fs::write(dir.path("notes.dump"), "not a dump").unwrap();
    std::fs::write(dir.path("old.db"), "SQLite format 3").unwrap();
    for (file, want) in [
        ("gone.dump", "Backup file not found"),
        ("notes.dump", "is not a usable backup"),
        ("old.db", "302c74ee"),
    ] {
        assert_eq!(awm(&cap, &["import", file, "--yes"]).await, 1);
        let err = cap.err();
        assert!(
            err.contains(want) && err.ends_with("Nothing was changed.\n"),
            "{err}"
        );
    }
    // a server answers on the port
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port().to_string();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let mut s = server.accept().unwrap().0;
        let _ = s.read(&mut [0; 512]);
        let _ = s.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
    });
    assert_eq!(
        awm(&cap, &["import", "p.dump", "--yes", "-p", &port]).await,
        1
    );
    assert!(cap.err().contains("stop awm serve first"));
    // nobody to ask
    let args = import::Args {
        file: "p.dump".into(),
        port: None,
        yes: false,
    };
    let err = import::import(&cap.ctx, args, false).await.unwrap_err();
    assert!(err.message.contains("pass --yes"), "{err}");
    // a dump of another schema version, either way
    exec(
        &target,
        "INSERT INTO _migrations (id, applied_at) VALUES ('9999_new', 't')",
    )
    .await;
    assert_eq!(awm(&cap, &["import", "p.dump", "--yes"]).await, 1);
    assert!(cap.err().contains("predates (9999_new)"));
    assert_eq!(
        awm(&cap, &["backup", "-o", "newer.dump"]).await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(awm(&cap, &["import", "newer.dump", "--yes"]).await, 1);
    assert!(
        cap.err()
            .contains("newer release (unknown migrations: 9999_new)")
    );
    assert_eq!(count(&target, PROJECTS).await, 1);
    assert!(safety_copies(&dir).is_empty());
}

#[tokio::test]
async fn a_failed_restore_leaves_the_database_and_names_the_safety_copy() {
    let dir = Dir::new();
    dump_of_seeded(&dir).await;
    // the table of contents is whole, the end of the data is not
    let bytes = std::fs::read(dir.path("p.dump")).unwrap();
    std::fs::write(dir.path("p.dump"), &bytes[..bytes.len() - 200]).unwrap();
    let target = seeded().await;
    drop_second(&target).await;
    let cap = importer(&dir, &db_arg(&target));
    assert_eq!(awm(&cap, &["import", "p.dump", "--yes"]).await, 1);
    let (err, safety) = (cap.err(), safety_copies(&dir));
    assert_eq!(safety.len(), 1, "{err}");
    assert!(
        err.contains("rolled back") && err.contains(&db_arg(&safety[0])),
        "{err}"
    );
    assert_eq!(count(&target, PROJECTS).await, 1);
    assert_eq!(count(&target, "SELECT count(*) FROM tasks").await, 3);
}

// ---- export ----------------------------------------------------------------------------------------------------

#[tokio::test]
async fn export_prints_the_changelog_as_markdown_and_json() {
    let dir = Dir::new();
    let db = seeded().await;
    let cap = Cap::new(&dir, &[]).on(&db_arg(&db));
    assert_eq!(awm(&cap, &["export", "Demo"]).await, 0, "{}", cap.err());
    let md = cap.out();
    assert!(md.contains("Ship the CLI") && md.starts_with("# "), "{md}");
    assert_eq!(awm(&cap, &["export", "p1", "-f", "json"]).await, 0);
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
            &["export", "demo", "-f", "json", "--since", "2026-04-01"]
        )
        .await,
        0
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&cap.out()).unwrap()["total"],
        0
    );
    // --out writes the file and reports on stderr
    assert_eq!(awm(&cap, &["export", "demo", "-o", "out.md"]).await, 0);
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
    let cap = Cap::new(&dir, &[]).on(&db_arg(&db));
    assert_eq!(awm(&cap, &["export"]).await, 1);
    assert_eq!(cap.err(), "Several projects; pass one of: demo, second\n");
    assert_eq!(awm(&cap, &["export", "nope"]).await, 1);
    assert_eq!(
        cap.err(),
        "Project not found: nope (available: demo, second)\n"
    );
    assert_eq!(awm(&cap, &["export", "demo", "-f", "xml"]).await, 1);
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
                "2026-04-01"
            ]
        )
        .await,
        1
    );
    assert_eq!(cap.err(), "✖ since must not be after until\n  → at since\n");
    assert_eq!(
        awm(&cap, &["export", "demo", "--since", "yesterday"]).await,
        1
    );
    assert_eq!(cap.err(), "✖ Invalid input\n  → at since\n");
    assert_eq!(awm(&cap, &["export", "demo", "--scope", "open"]).await, 1);
    assert_eq!(cap.err(), "--scope and --documents need --all\n");
    assert_eq!(awm(&cap, &["export", "demo", "--all", "-f", "md"]).await, 1);
    assert_eq!(cap.err(), "--all exports json or csv, not md\n");
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "--subtasks"]).await,
        1
    );
    assert_eq!(
        cap.err(),
        "--since, --until and --subtasks belong to the changelog export, not --all\n"
    );
}

#[tokio::test]
async fn export_all_writes_the_task_export() {
    let dir = Dir::new();
    let db = seeded().await;
    let cap = Cap::new(&dir, &[]).on(&db_arg(&db));
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "--scope", "done"]).await,
        0,
        "{}",
        cap.err()
    );
    let v: serde_json::Value = serde_json::from_str(&cap.out()).unwrap();
    assert_eq!(v["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(v["tasks"][0]["title"], "Ship the CLI");
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "-f", "csv"]).await,
        0
    );
    let csv = cap.out();
    assert!(
        csv.lines().next().unwrap().contains("title") && csv.contains("Ship the CLI"),
        "{csv}"
    );
    assert_eq!(
        awm(&cap, &["export", "demo", "--all", "-o", "all.json"]).await,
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
        awm(&cap, &["export", "demo", "--all", "--scope", "x"]).await,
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
    let bad = "--older-than must be a whole number of days (0-36500), got: ";
    let cases: [(Vec<&str>, String); 5] = [
        (vec!["purge"], purge::PURGE_USAGE.to_string()),
        (
            vec!["purge", "--all", "--older-than", "3"],
            "Use either --older-than or --all, not both.".to_string(),
        ),
        (vec!["purge", "--older-than", "x"], format!("{bad}x")),
        (
            vec!["purge", "--older-than", "36501"],
            format!("{bad}36501"),
        ),
        // an `=` keeps the negative number a value for clap
        (vec!["purge", "--older-than=-1"], format!("{bad}-1")),
    ];
    for (args, want) in cases {
        assert_eq!(awm(&cap, &args).await, 1, "{args:?}");
        assert_eq!(cap.err(), format!("{want}\n"));
    }
    assert_eq!(awm(&cap, &["purge", "--all"]).await, 1);
    assert_eq!(cap.err(), format!("{}\n", crate::client::NEEDS_DATABASE));
}

#[tokio::test]
async fn purge_dry_run_counts_and_a_purge_removes_the_old_trash() {
    let dir = Dir::new();
    let db = seeded().await;
    exec(&db, "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('x1', 'p1', 't', 'task.deleted', '{}', 't')").await;
    let cap = Cap::new(&dir, &[]).on(&db_arg(&db));
    assert_eq!(
        awm(&cap, &["purge", "--older-than", "30", "--dry-run"]).await,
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
            &["purge", "--older-than", "30", "--project", "SECOND"]
        )
        .await,
        0
    );
    assert_eq!(
        cap.out(),
        "second: removed 1 task and 0 subtasks\n\
         Removed 1 task and 0 subtasks from the trash deleted at least 30 days ago; their activity entries are kept without links.\n"
    );
    assert_eq!(awm(&cap, &["purge", "--all"]).await, 0);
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
    assert_eq!(awm(&cap, &["purge", "--older-than", "30"]).await, 0);
    assert_eq!(
        cap.out(),
        "Nothing deleted at least 30 days ago; nothing to purge.\n"
    );
    assert_eq!(awm(&cap, &["purge", "--all"]).await, 0);
    assert_eq!(cap.out(), "The trash is empty; nothing to purge.\n");
    assert_eq!(awm(&cap, &["purge", "--all", "--project", "nope"]).await, 1);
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
    let cap = Cap::new(&dir, &[("AWM_PUBLIC_URL", "https://board.test/")]).on(&d);
    assert_eq!(awm(&cap, &["user", "list"]).await, 0);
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
                " Alice@Example.com "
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
    assert_eq!(awm(&cap, &["user", "add", "bob"]).await, 0);
    cap.out();
    assert_eq!(awm(&cap, &["user", "list"]).await, 0);
    assert_eq!(
        cap.out(),
        "Alice\tadmin\tnever signed in\talice@example.com\nbob\tmember\tnever signed in\n"
    );
    // a taken name is a domain error (exit 1), a bad name or role a usage error (exit 2)
    assert_eq!(awm(&cap, &["user", "add", "ALICE"]).await, 1);
    assert!(cap.err().contains("already"), "taken name");
    assert_eq!(awm(&cap, &["user", "add", "x", "--role", "boss"]).await, 2);
    assert_eq!(cap.err(), "Role must be one of: admin, member, viewer.\n");
    assert_eq!(awm(&cap, &["user", "add", "bad/name"]).await, 2);
    let e = cap.err();
    assert!(
        e.starts_with("✖ ") && e.ends_with("\n  → at name\n"),
        "{e:?}"
    );
    assert_eq!(awm(&cap, &["user", "email", "bob", "bob@x.io"]).await, 0);
    assert_eq!(cap.out(), "bob email: bob@x.io\n");
    assert_eq!(awm(&cap, &["user", "email", "bob", "none"]).await, 0);
    assert_eq!(cap.out(), "bob has no email\n");
    assert_eq!(
        awm(&cap, &["user", "email", "bob", "not-an-address"]).await,
        2
    );
    assert!(cap.err().contains("at email"));
    assert_eq!(awm(&cap, &["user", "email", "nobody", "a@b.co"]).await, 1);
    assert_eq!(cap.err(), "User not found: nobody\n");
    // link issues a new token; the first one stops working
    assert_eq!(
        awm(&cap, &["user", "link", "BOB", "--url", "http://x:1"]).await,
        0
    );
    let out = cap.out();
    assert!(
        out.starts_with("new login link for bob\ntoken: ")
            && out.contains("login link: http://x:1/#token="),
        "{out}"
    );
    assert_eq!(awm(&cap, &["user", "deactivate", "bob"]).await, 0);
    assert_eq!(cap.out(), "bob is deactivated\n");
    assert_eq!(awm(&cap, &["user", "list"]).await, 0);
    assert!(cap.out().contains("bob\tmember\tdeactivated\n"));
    assert_eq!(awm(&cap, &["user", "activate", "bob"]).await, 0);
    assert_eq!(cap.out(), "bob is active\n");
    // the last active admin cannot be deactivated
    assert_eq!(awm(&cap, &["user", "deactivate", "alice"]).await, 1);
    assert!(!cap.err().is_empty());
}

#[tokio::test]
async fn user_access_grant_revoke_and_invite() {
    let dir = Dir::new();
    let d = user_db().await;
    let cap = Cap::new(&dir, &[("AWM_PORT", "4321")]).on(&d);
    assert_eq!(
        awm(&cap, &["user", "add", "alice", "--role", "admin"]).await,
        0
    );
    assert_eq!(awm(&cap, &["user", "add", "bob"]).await, 0);
    cap.out();
    assert_eq!(
        awm(&cap, &["user", "access", "demo"]).await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "demo: open\n");
    assert_eq!(
        awm(&cap, &["user", "grant", "bob", "demo", "--role", "owner"]).await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "granted bob owner on demo\n");
    assert_eq!(
        awm(
            &cap,
            &["user", "access", "DEMO", "--visibility", "restricted"]
        )
        .await,
        0,
        "{}",
        cap.err()
    );
    assert_eq!(cap.out(), "demo: restricted\nbob\towner\tmember\n");
    // the last owner of a restricted project cannot go
    assert_eq!(awm(&cap, &["user", "revoke", "bob", "demo"]).await, 1);
    assert!(!cap.err().is_empty());
    assert_eq!(awm(&cap, &["user", "grant", "alice", "demo"]).await, 0);
    assert_eq!(cap.out(), "granted alice member on demo\n");
    assert_eq!(awm(&cap, &["user", "revoke", "alice", "demo"]).await, 0);
    assert_eq!(cap.out(), "revoked alice from demo\n");
    assert_eq!(awm(&cap, &["user", "grant", "alice", "nope"]).await, 1);
    assert_eq!(cap.err(), "Project not found: nope\n");
    assert_eq!(
        awm(&cap, &["user", "grant", "alice", "demo", "--role", "boss"]).await,
        2
    );
    assert_eq!(cap.err(), "Role must be one of: owner, member.\n");
    assert_eq!(
        awm(&cap, &["user", "access", "demo", "--visibility", "secret"]).await,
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
                "new@x.io"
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
    assert_eq!(awm(&cap, &["user", "invite", "--project", "nope"]).await, 1);
    assert_eq!(cap.err(), "Project not found: nope\n");
    assert_eq!(awm(&cap, &["user", "invite", "--email", "bad"]).await, 2);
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

/// A PostgreSQL URL holds the password: no command may print it.
#[tokio::test]
async fn the_password_of_a_database_url_is_never_printed() {
    // The test server refuses this user at once; an unreachable server would be retried for 30 s per command.
    let test_url = awm_db::pgtest::test_url().await;
    let host = test_url.rsplit('@').next().unwrap();
    let url = format!("postgres://u:made-up-pw@{host}");
    let dir = Dir::new();
    std::fs::write(dir.path("b.dump"), "x").unwrap();
    let env = importer(&dir, &url).on(&url);
    for args in [
        &["backfill-links"][..],
        &["export", "--all"],
        &["migrate"],
        &["purge", "--all"],
        &["user", "list"],
        &["backup"],
        &["import", "b.dump", "--yes"],
    ] {
        let code = awm(&env, args).await;
        let text = env.out() + &env.err();
        assert_ne!(code, 0, "{args:?}: {text}");
        assert!(!text.contains("made-up-pw"), "{args:?}: {text}");
    }
}
