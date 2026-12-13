//! `awm backup-prune` (AWM-765; `runBackupPruneCommand` of `cli/backup.ts`): the retention of the scheduled backup
//! (`AWM_BACKUP_KEEP`, `AWM_BACKUP_MAX_AGE_DAYS`) on the backup directory; `scripts/deploy.mjs` runs it after its
//! own backup. Never touches the database.

use super::backup::{ctx_env, plural, resolve_path};
use crate::client::{CliContext, CliError, run_cli_command};
use awm_db::backup::backup_dir;
use awm_jobs::backup::{apply_retention, parse_backup_env};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Apply the backup retention (env AWM_BACKUP_KEEP, AWM_BACKUP_MAX_AGE_DAYS) to the backup directory; used by scripts/deploy.mjs after its backup"
)]
pub struct Args {
    /// backup directory (env AWM_BACKUP_DIR, default <db dir>/backups)
    #[arg(long, value_name = "path")]
    pub dir: Option<PathBuf>,
    /// SQLite database file locating the default directory (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

pub fn prune(ctx: &CliContext, args: Args, now_ms: i64) -> Result<(), CliError> {
    let db_path = args.db.unwrap_or_else(awm_db::default_db_path);
    let dir = resolve_path(
        ctx,
        &args
            .dir
            .unwrap_or_else(|| backup_dir(&db_path, &ctx_env(ctx))),
    );
    let env = ctx.env.clone();
    let cfg = parse_backup_env(
        &move |k| env.get(k).cloned().filter(|v| !v.is_empty()),
        &mut |m| ctx.err(&format!("{m}\n")),
    );
    let pruned = apply_retention(&dir, cfg.keep, cfg.max_age_days, now_ms)
        .map_err(|e| CliError::new(e.to_string()))?;
    let (dir, keep, age) = (dir.display(), cfg.keep, cfg.max_age_days);
    ctx.out(&if pruned.is_empty() {
        format!("Nothing to prune in {dir} (keep {keep}, max age {age} days).\n")
    } else {
        format!(
            "Pruned {} in {dir} (keep {keep}, max age {age} days): {}\n",
            plural(pruned.len() as i64, "backup"),
            pruned.join(", ")
        )
    });
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    let now = chrono::Utc::now().timestamp_millis();
    run_cli_command(ctx, async { prune(ctx, args, now) }).await
}
