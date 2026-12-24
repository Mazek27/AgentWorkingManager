//! `awm backup` (AWM-765; `runBackupCommand` of `cli/backup.ts`): a consistent snapshot of the database through the
//! file (works while the server runs), gzip-compressed when the output name ends in `.gz`. Never creates or migrates
//! the source database. With `AWM_DATABASE_URL` = `postgres://...` and no `--db` it is a `pg_dump` file (`.dump`)
//! instead. `scripts/deploy.mjs` calls it (`--out`, `--force`) before every deploy.

use crate::client::{CliContext, CliError, database_label, run_cli_command};
use awm_db::backup::{BackupResult, backup_db, default_backup_path};
use awm_db::pg_backup::{PgBackup, default_pg_backup_path};
use awm_db::sqlx::SqlitePool;
use awm_db::sqlx::sqlite::SqliteConnectOptions;
use chrono::Local;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Write a consistent snapshot of the database (safe while the server runs); reads the database directly"
)]
pub struct Args {
    /// backup file; a name ending in .gz is gzip-compressed (default <db dir>/backups/awm-YYYYMMDD-HHmmss.db.gz, or
    /// env AWM_BACKUP_DIR; .db with AWM_BACKUP_COMPRESS=off; .dump for PostgreSQL)
    #[arg(short = 'o', long, value_name = "file")]
    pub out: Option<PathBuf>,
    /// SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db); without it, env AWM_DATABASE_URL=postgres://...
    /// backs up that PostgreSQL database with pg_dump
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
    /// overwrite an existing --out file
    #[arg(long)]
    pub force: bool,
}

/// `12 B` / `1.0 KB` / `2.5 MB`, as `formatBytes`.
pub fn format_bytes(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{:.1} MB", n as f64 / 1024.0 / 1024.0)
    }
}

/// `1 project`, `2 projects`.
pub fn plural(n: i64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// Absolute form of `p` (relative to the context's working directory); `..` segments are folded.
pub fn resolve_path(ctx: &CliContext, p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in ctx.cwd.join(p).components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

/// `awm_db::backup::Env` over the context's environment (an empty value counts as unset).
pub fn ctx_env(ctx: &CliContext) -> impl Fn(&str) -> Option<String> + '_ {
    move |k| ctx.var(k).map(str::to_string)
}

pub async fn backup(ctx: &CliContext, args: Args) -> Result<(), CliError> {
    // An explicit --db names a SQLite file, so it wins over the environment.
    let pg = PgBackup::from_env(&ctx_env(ctx)).filter(|_| args.db.is_none());
    let r = match pg {
        Some(pg) => {
            let out = args.out.unwrap_or_else(|| {
                default_pg_backup_path(&awm_db::default_db_path(), Local::now(), &ctx_env(ctx))
            });
            pg.backup(&resolve_path(ctx, &out), args.force)
                .await
                .map_err(|e| CliError::new(e.to_string()))?
        }
        None => backup_sqlite(ctx, args).await?,
    };
    ctx.out(&format!(
        "Backup written: {} ({}; {}, {})\n",
        r.path.display(),
        format_bytes(r.bytes),
        plural(r.projects, "project"),
        plural(r.tasks, "task")
    ));
    Ok(())
}

async fn backup_sqlite(ctx: &CliContext, args: Args) -> Result<BackupResult, CliError> {
    let db_path = args.db.unwrap_or_else(awm_db::default_db_path);
    if db_path == Path::new(":memory:") {
        return Err(CliError::new(
            "Cannot back up an in-memory database (--db :memory:).",
        ));
    }
    if !db_path.exists() {
        return Err(CliError::new(format!(
            "Database not found: {} (use --db or AWM_DB_PATH)",
            database_label(&db_path)
        )));
    }
    let out = resolve_path(
        ctx,
        &args
            .out
            .unwrap_or_else(|| default_backup_path(&db_path, Local::now(), &ctx_env(ctx))),
    );
    // Read-only: never creates or changes the source database.
    let opts = SqliteConnectOptions::new()
        .filename(&db_path)
        .read_only(true)
        .busy_timeout(std::time::Duration::from_secs(5));
    let pool = SqlitePool::connect_with(opts)
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    let r = backup_db(&pool, &out, args.force).await;
    pool.close().await;
    r.map_err(|e| CliError::new(e.to_string()))
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, backup(ctx, args)).await
}
