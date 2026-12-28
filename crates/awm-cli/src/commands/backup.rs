//! `awm backup`: a `pg_dump` file (`.dump`) of the database `AWM_DATABASE_URL` names (works while the server runs).
//! `scripts/deploy.mjs` calls it (`--out`, `--force`) before every deploy.

use crate::client::{CliContext, CliError, run_cli_command};
use awm_db::backup::default_backup_path;
use awm_db::pg_backup::PgBackup;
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
    // --db never named a PostgreSQL database here; backing up another one than asked for would be worse than an error.
    let Some(pg) = PgBackup::from_env(&ctx_env(ctx)).filter(|_| args.db.is_none()) else {
        return Err(CliError::new(
            "awm backup needs AWM_DATABASE_URL=postgres://... and no --db: only PostgreSQL databases can be backed up.",
        ));
    };
    let out = args.out.unwrap_or_else(|| {
        default_backup_path(&awm_db::default_db_path(), Local::now(), &ctx_env(ctx))
    });
    let r = pg
        .backup(&resolve_path(ctx, &out), args.force)
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    ctx.out(&format!(
        "Backup written: {} ({}; {}, {})\n",
        r.path.display(),
        format_bytes(r.bytes),
        plural(r.projects, "project"),
        plural(r.tasks, "task")
    ));
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, backup(ctx, args)).await
}
