//! `awm import <file>` replaced a SQLite database file with a backup. PostgreSQL dumps are restored with `pg_restore`,
//! so the command only says so.

use crate::client::{CliContext, CliError, run_cli_command};
use std::path::PathBuf;
use std::process::ExitCode;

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

pub async fn run(_args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, async {
        Err(CliError::new(
            "The database is PostgreSQL: restore a .dump with pg_restore (docs/DEPLOY.md \"PostgreSQL\").",
        ))
    })
    .await
}
