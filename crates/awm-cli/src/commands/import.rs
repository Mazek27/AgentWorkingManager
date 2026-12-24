//! `awm import <file>` (AWM-765; `runImportCommand` / `restoreDb` / `inspectBackup` / `withPlainBackup` of
//! `cli/backup.ts` and `db/maintenance.ts`): replaces the database with a backup (a full replace; not the project
//! import of the REST API) after validation, a running-server check and a y/N confirmation. The live file is
//! untouched until the final rename; a safety copy of the old database is written first.

use super::backup::{ctx_env, plural, resolve_path};
use crate::client::CliContext;
use awm_db::backup::{
    backup_db, backup_dir, backup_ext, gunzip_file, is_gzip_file, timestamp_for_file, unique_path,
};
use awm_db::migrations::{MIGRATIONS, run_migrations};
use awm_db::sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
use awm_db::sqlx::{ConnectOptions, Connection, SqliteConnection, SqlitePool};
use std::collections::HashSet;
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

#[derive(clap::Args, Debug)]
#[command(
    about = "Replace the database with a backup (full replace; stop the server first). Writes a safety copy of the current database"
)]
pub struct Args {
    /// backup file written by awm backup (.db or .db.gz)
    #[arg(value_name = "file")]
    pub file: PathBuf,
    /// SQLite database file to replace (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
    /// port of awm serve to check for a running server (env AWM_PORT, default 4000)
    #[arg(short = 'p', long, value_name = "n")]
    pub port: Option<u16>,
    /// do not ask for confirmation (required when stdin is not a terminal)
    #[arg(short = 'y', long)]
    pub yes: bool,
}

/// Terminal access of the confirmation (injectable for tests).
pub struct ImportIo {
    pub is_tty: bool,
    pub prompt: Box<dyn Fn(&str) -> String + Send + Sync>,
}

impl ImportIo {
    pub fn process() -> Self {
        Self {
            is_tty: std::io::stdin().is_terminal(),
            prompt: Box::new(|q| {
                print!("{q}");
                let _ = std::io::stdout().flush();
                let mut line = String::new();
                let _ = std::io::stdin().lock().read_line(&mut line);
                line
            }),
        }
    }
}

/// What a backup holds (`BackupInfo`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupInfo {
    pub projects: i64,
    pub tasks: i64,
    /// Known migrations the backup does not have yet (applied on import).
    pub pending_migrations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreResult {
    pub info: BackupInfo,
    /// Backup of the replaced database, or `None` when there was none.
    pub safety_copy: Option<PathBuf>,
}

/// Tables every AWM database has; a backup without them is refused.
const REQUIRED_TABLES: [&str; 6] = [
    "projects",
    "agents",
    "tasks",
    "subtasks",
    "activity",
    "_migrations",
];

type Res<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

fn remove_quietly(path: &Path) {
    let s = path.to_string_lossy();
    for p in [
        s.to_string(),
        format!("{s}-wal"),
        format!("{s}-shm"),
        format!("{s}-journal"),
    ] {
        let _ = std::fs::remove_file(p);
    }
}

async fn integrity_problem(conn: &mut SqliteConnection) -> Res<Option<String>> {
    // -- dialect: sqlite
    let rows: Vec<String> = awm_db::sqlx::query_scalar("pragma integrity_check")
        .fetch_all(&mut *conn)
        .await
        .map_err(e)?;
    Ok((rows != ["ok"]).then(|| rows.into_iter().take(3).collect::<Vec<_>>().join("; ")))
}

/// Validates a backup file without changing it: a SQLite database that passes `integrity_check`, has the AWM tables
/// and only migrations this AWM knows (an unknown id means it was written by a newer AWM).
pub async fn inspect_backup(file: &Path, known: &[&str]) -> Res<BackupInfo> {
    let shown = file.display();
    if !file.exists() {
        return Err(format!("Backup file not found: {shown}"));
    }
    let meta = std::fs::metadata(file).map_err(e)?;
    if !meta.is_file() {
        return Err(format!("Not a file: {shown}"));
    }
    if meta.len() == 0 {
        return Err(format!("Not an AWM backup (empty file): {shown}"));
    }
    let mut conn = SqliteConnectOptions::new()
        .filename(file)
        .read_only(true)
        .disable_statement_logging()
        .connect()
        .await
        .map_err(|err| format!("Cannot open {shown}: {err}"))?;
    let res = inspect_open(&mut conn, file, known).await;
    let _ = conn.close().await;
    res
}

async fn inspect_open(conn: &mut SqliteConnection, file: &Path, known: &[&str]) -> Res<BackupInfo> {
    let shown = file.display();
    let tables: HashSet<String> =
        awm_db::sqlx::query_scalar("select name from sqlite_master where type = 'table'")
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("Not a SQLite database: {shown} ({err})"))?
            .into_iter()
            .collect();
    if let Some(problem) = integrity_problem(conn).await? {
        return Err(format!("Backup failed the integrity check: {problem}"));
    }
    let missing: Vec<&str> = REQUIRED_TABLES
        .into_iter()
        .filter(|t| !tables.contains(*t))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "Not an AWM backup (missing tables: {}): {shown}",
            missing.join(", ")
        ));
    }
    let applied: Vec<String> = awm_db::sqlx::query_scalar("select id from _migrations")
        .fetch_all(&mut *conn)
        .await
        .map_err(e)?;
    let known_set: HashSet<&str> = known.iter().copied().collect();
    let mut unknown: Vec<&String> = applied
        .iter()
        .filter(|id| !known_set.contains(id.as_str()))
        .collect();
    unknown.sort();
    if !unknown.is_empty() {
        let list: Vec<&str> = unknown.iter().map(|s| s.as_str()).collect();
        return Err(format!(
            "The backup is from a newer AWM (unknown migrations: {}); upgrade AWM before importing it.",
            list.join(", ")
        ));
    }
    let applied_set: HashSet<&str> = applied.iter().map(String::as_str).collect();
    let mut pending: Vec<String> = known
        .iter()
        .filter(|id| !applied_set.contains(*id))
        .map(|s| s.to_string())
        .collect();
    pending.sort();
    Ok(BackupInfo {
        projects: awm_db::sqlx::query_scalar("select count(*) from projects")
            .fetch_one(&mut *conn)
            .await
            .map_err(e)?,
        tasks: awm_db::sqlx::query_scalar("select count(*) from tasks")
            .fetch_one(&mut *conn)
            .await
            .map_err(e)?,
        pending_migrations: pending,
    })
}

/// Runs `f` with a plain SQLite path for `file`: the file itself, or, for a gzip file (by its magic bytes), a
/// gunzipped temp copy in `tmp_dir` (`<name>.gunzip-<pid>`, removed afterwards).
pub async fn with_plain_backup<T, F, Fut>(file: &Path, tmp_dir: &Path, f: F) -> Res<T>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: std::future::Future<Output = Res<T>>,
{
    if !is_gzip_file(file) {
        return f(file.to_path_buf()).await;
    }
    std::fs::create_dir_all(tmp_dir).map_err(e)?;
    let base = file.file_name().unwrap_or_default().to_string_lossy();
    let stem = base
        .strip_suffix(".gz")
        .or(base.strip_suffix(".GZ"))
        .unwrap_or(&base);
    let plain = tmp_dir.join(format!("{stem}.gunzip-{}", std::process::id()));
    remove_quietly(&plain);
    let out = match gunzip_file(file, &plain) {
        Ok(()) => f(plain.clone()).await,
        Err(err) => Err(format!("Cannot decompress {}: {err}", file.display())),
    };
    remove_quietly(&plain);
    out
}

pub struct RestoreOptions {
    /// Port of `awm serve` to probe; `None` skips the probe.
    pub port: Option<u16>,
    /// Directory of the safety copy (default the backup directory of the database).
    pub backup_dir: Option<PathBuf>,
}

fn probe_error(port: u16) -> String {
    format!(
        "An AWM server is running on port {port}; stop it before importing (import replaces the database file)."
    )
}

async fn running(port: u16) -> bool {
    awm_db::is_server_running(port, awm_db::SERVER_PROBE_TIMEOUT).await
}

/// Replaces the database at `db_path` with the backup `plain` (a full replace). The live file is untouched until the
/// final rename: inspect, probe the server, copy the backup next to the live DB (`<db>.import-<pid>`), migrate and
/// check the copy, write the safety copy `<backup dir>/awm-pre-import-<ts>.db.gz` (`.db` with
/// `AWM_BACKUP_COMPRESS=off`), remove the live `-wal` / `-shm` and rename the copy over it.
async fn restore_plain(
    ctx: &CliContext,
    file: PathBuf,
    db_path: &Path,
    opts: &RestoreOptions,
) -> Res<RestoreResult> {
    let ids: Vec<&str> = MIGRATIONS.iter().map(|m| m.id).collect();
    let info = inspect_backup(&file, &ids).await?;
    if let Some(port) = opts.port
        && running(port).await
    {
        return Err(probe_error(port));
    }
    if let Some(dir) = db_path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(e)?;
    }
    let tmp = PathBuf::from(format!(
        "{}.import-{}",
        db_path.display(),
        std::process::id()
    ));
    remove_quietly(&tmp);
    let res = replace(ctx, &file, db_path, &tmp, opts, info).await;
    if res.is_err() {
        remove_quietly(&tmp);
    }
    res
}

async fn replace(
    ctx: &CliContext,
    file: &Path,
    db_path: &Path,
    tmp: &Path,
    opts: &RestoreOptions,
    info: BackupInfo,
) -> Res<RestoreResult> {
    // 1. a consistent copy of the backup next to the live DB
    let src = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(file)
            .read_only(true)
            .disable_statement_logging(),
    )
    .await
    .map_err(e)?;
    let copied = awm_db::sqlx::query("vacuum into ?")
        .bind(tmp.to_string_lossy().to_string())
        .execute(&src)
        .await;
    src.close().await;
    copied.map_err(e)?;
    // 2. migrate it, switch it to WAL, check it
    let copy = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(tmp)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .disable_statement_logging(),
    )
    .await
    .map_err(e)?;
    let checked = async {
        run_migrations(&copy)
            .await
            .map_err(|err| format!("Migrating the backup failed: {err}"))?;
        let mut conn = copy.acquire().await.map_err(e)?;
        match integrity_problem(&mut conn).await? {
            Some(p) => Err(format!(
                "The migrated backup failed the integrity check: {p}"
            )),
            None => Ok(()),
        }
    }
    .await;
    copy.close().await; // last connection: checkpoints and removes the copy's sidecars
    checked?;
    // 3. the safety copy of the live DB
    let mut safety_copy = None;
    if db_path.exists() {
        let env = ctx_env(ctx);
        let dir = opts
            .backup_dir
            .clone()
            .unwrap_or_else(|| backup_dir(db_path, &env));
        let target = unique_path(&dir.join(format!(
            "awm-pre-import-{}{}",
            timestamp_for_file(chrono::Local::now()),
            backup_ext(&env)
        )));
        let live = SqlitePool::connect_with(
            SqliteConnectOptions::new()
                .filename(db_path)
                .busy_timeout(Duration::from_secs(5))
                .disable_statement_logging(),
        )
        .await
        .map_err(|err| format!("Cannot open the current database for the safety copy: {err}"))?;
        let made = backup_db(&live, &target, false).await;
        live.close().await;
        match made {
            Ok(r) => safety_copy = Some(r.path),
            Err(err) => {
                return Err(format!(
                    "Cannot write the safety copy {}: {err}; nothing was changed.",
                    target.display()
                ));
            }
        }
    }
    // 4. the swap
    for sidecar in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{sidecar}", db_path.display()));
    }
    std::fs::rename(tmp, db_path).map_err(|err| {
        if matches!(err.kind(), std::io::ErrorKind::PermissionDenied) {
            format!(
                "Cannot replace {} (EACCES): the file is in use. Is the server still running?",
                db_path.display()
            )
        } else {
            err.to_string()
        }
    })?;
    Ok(RestoreResult { info, safety_copy })
}

/// `runImportCommand`: the whole command, returning the exit code (0 ok, 1 error / cancelled).
pub async fn import(ctx: &CliContext, args: Args, io: &ImportIo) -> u8 {
    match import_inner(ctx, args, io).await {
        Ok(code) => code,
        Err(msg) => {
            ctx.err(&format!("{msg}\n"));
            1
        }
    }
}

async fn import_inner(ctx: &CliContext, args: Args, io: &ImportIo) -> Res<u8> {
    let file = resolve_path(ctx, &args.file);
    // Never write a SQLite file next to a board that runs on PostgreSQL.
    let target = args
        .db
        .as_ref()
        .map_or_else(|| ctx.var("AWM_DATABASE_URL"), |d| d.to_str());
    if target.is_some_and(awm_db::is_pg_url) {
        ctx.err("The database is PostgreSQL: restore a .dump with pg_restore (docs/DEPLOY.md \"PostgreSQL\"), or pass --db <file> for a SQLite database.\n");
        return Ok(1);
    }
    let db_path = resolve_path(ctx, &args.db.unwrap_or_else(awm_db::default_db_path));
    let port = args
        .port
        .or_else(|| ctx.var("AWM_PORT").and_then(|p| p.parse().ok()))
        .unwrap_or(4000);
    let tmp_dir = db_path.parent().unwrap_or(Path::new("")).to_path_buf();
    let (shown, yes) = (file.clone(), args.yes);
    with_plain_backup(&file, &tmp_dir, |plain| async move {
        let ids: Vec<&str> = MIGRATIONS.iter().map(|m| m.id).collect();
        let info = inspect_backup(&plain, &ids).await?;
        if running(port).await {
            return Err(probe_error(port));
        }
        if !yes {
            if !io.is_tty {
                return Err(
                    "Refusing to import without confirmation: stdin is not a terminal, pass --yes."
                        .into(),
                );
            }
            let what = format!(
                "{}, {}",
                plural(info.projects, "project"),
                plural(info.tasks, "task")
            );
            let current = if db_path.exists() { "replace" } else { "create" };
            let answer = (io.prompt)(&format!(
                "This will {current} {} with {} ({what}); the current data is saved as a safety copy first. Continue? [y/N] ",
                db_path.display(),
                shown.display()
            ));
            if !matches!(answer.trim().to_lowercase().as_str(), "y" | "yes") {
                ctx.err("Import cancelled; nothing was changed.\n");
                return Ok(1);
            }
        }
        let r = restore_plain(
            ctx,
            plain,
            &db_path,
            &RestoreOptions {
                port: Some(port),
                backup_dir: None,
            },
        )
        .await?;
        let migrated = if r.info.pending_migrations.is_empty() {
            "none".to_string()
        } else {
            r.info.pending_migrations.join(", ")
        };
        ctx.out(&format!(
            "Restored {} from {} ({}, {}; migrated: {migrated}). Safety copy: {}. Restart 'awm serve' and have agents call register_agent again.\n",
            db_path.display(),
            shown.display(),
            plural(r.info.projects, "project"),
            plural(r.info.tasks, "task"),
            r.safety_copy
                .as_ref()
                .map_or("(none, there was no database)".to_string(), |p| p
                    .display()
                    .to_string()),
        ));
        Ok(0)
    })
    .await
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    ExitCode::from(import(ctx, args, &ImportIo::process()).await)
}
