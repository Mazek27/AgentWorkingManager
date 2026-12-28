//! `awm import <file.dump>`: replaces the database of `AWM_DATABASE_URL` with a file of `awm backup`
//! (`pg_restore`, one transaction), then applies the pending migrations. Everything that can be refused is refused
//! before the database is touched, and a safety dump of the current database is written first.

use super::backup::{ctx_env, plural, resolve_path};
use crate::client::{
    CliContext, CliError, SQLITE_REMOVED, data_dir, database_target, database_url, open_local_db,
    run_cli_command,
};
use awm_db::backup::{backup_dir, timestamp_for_file, unique_path};
use awm_db::migrations::MIGRATIONS;
use awm_db::pg_backup::PgBackup;
use chrono::Local;
use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Replace the database with a backup (full replace; stop the server first). Writes a safety copy of the current database"
)]
pub struct Args {
    /// backup file written by awm backup (.dump)
    #[arg(value_name = "file")]
    pub file: PathBuf,
    /// port of awm serve to check for a running server (env AWM_PORT, default 4000)
    #[arg(short = 'p', long, value_name = "n")]
    pub port: Option<u16>,
    /// do not ask for confirmation (required when stdin is not a terminal)
    #[arg(short = 'y', long)]
    pub yes: bool,
}

/// `tty`: whether there is someone to ask.
pub async fn import(ctx: &CliContext, args: Args, tty: bool) -> Result<(), CliError> {
    let home = data_dir(ctx);
    let url = database_url(&ctx_env(ctx), &home)?;
    let pg = PgBackup::from_env(&ctx_env(ctx)).expect("database_url checked the URL");
    let unchanged = |m: String| CliError::new(format!("{m}\nNothing was changed."));
    let file = resolve_path(ctx, &args.file);
    let shown = file.display();
    if !file.is_file() {
        return Err(unchanged(format!("Backup file not found: {shown}")));
    }
    let dump = pg.dump_migrations(&file).await.map_err(|e| {
        let name = file.to_string_lossy().to_lowercase();
        let old = if name.ends_with(".db") || name.ends_with(".db.gz") {
            format!("\n{SQLITE_REMOVED}")
        } else {
            String::new()
        };
        unchanged(format!("{shown} is not a usable backup: {e}{old}"))
    })?;
    if dump.is_empty() {
        return Err(unchanged(format!(
            "{shown} is not a backup of an AWM database (no migration ledger)."
        )));
    }
    let unknown: Vec<&str> = dump
        .iter()
        .filter(|id| MIGRATIONS.iter().all(|m| m.id != id.as_str()))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(unchanged(format!(
            "{shown} was written by a newer release (unknown migrations: {}): update awm first.",
            unknown.join(", ")
        )));
    }
    let port = args
        .port
        .or_else(|| ctx.var("AWM_PORT").and_then(|p| p.trim().parse().ok()))
        .unwrap_or(4000);
    if awm_db::is_server_running(port, awm_db::SERVER_PROBE_TIMEOUT).await {
        return Err(unchanged(format!(
            "A server answers on 127.0.0.1:{port}: stop awm serve first."
        )));
    }
    let (has_tables, applied) = pg
        .contents()
        .await
        .map_err(|e| unchanged(format!("cannot read the database: {e}")))?;
    // `--clean` drops only what the dump holds: what a later migration added would stay and break the re-migration.
    let extra: Vec<&str> = applied
        .iter()
        .filter(|id| !dump.contains(id))
        .map(String::as_str)
        .collect();
    if !extra.is_empty() {
        return Err(unchanged(format!(
            "The database has migrations this backup predates ({}): import it into an empty database (create one and point AWM_DATABASE_URL at it).",
            extra.join(", ")
        )));
    }
    if !args.yes {
        if !tty {
            return Err(unchanged(
                "Refusing to replace the database without confirmation: stdin is not a terminal, pass --yes.".into(),
            ));
        }
        ctx.out(&format!(
            "This replaces the database {} with {shown}. Continue? [y/N] ",
            database_target(&url)
        ));
        let _ = std::io::stdout().flush();
        let mut answer = String::new();
        std::io::stdin()
            .read_line(&mut answer)
            .map_err(|e| unchanged(e.to_string()))?;
        if !["y", "yes"].contains(&answer.trim().to_lowercase().as_str()) {
            return Err(unchanged("Cancelled.".into()));
        }
    }
    let mut safety = String::new();
    if has_tables {
        let out = unique_path(&backup_dir(&home, &ctx_env(ctx)).join(format!(
            "awm-pre-import-{}.dump",
            timestamp_for_file(Local::now())
        )));
        let written = pg
            .backup(&resolve_path(ctx, &out), false)
            .await
            .map_err(|e| {
                unchanged(format!(
                    "cannot write the safety copy of the current database: {e}"
                ))
            })?;
        safety = format!("\nSafety copy: {}", written.path.display());
        ctx.out(&format!("{}\n", safety.trim_start()));
    }
    pg.restore(&file).await.map_err(|e| {
        CliError::new(format!(
            "The restore failed and was rolled back, the database is unchanged: {e}{safety}"
        ))
    })?;
    let after =
        |e: String| CliError::new(format!("The backup was restored, but then: {e}{safety}"));
    let db = open_local_db(&url).await.map_err(|e| after(e.message))?;
    db.migrate().await.map_err(|e| after(e.to_string()))?;
    db.pool().close().await;
    let (projects, tasks) = pg.counts().await.map_err(|e| after(e.to_string()))?;
    ctx.out(&format!(
        "Database replaced with {shown} ({}, {})\n",
        plural(projects, "project"),
        plural(tasks, "task")
    ));
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    let tty = std::io::stdin().is_terminal();
    run_cli_command(ctx, import(ctx, args, tty)).await
}
