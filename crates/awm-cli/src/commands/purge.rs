//! `awm purge` (AWM-765; `cli/purge.ts`): hard-deletes trashed tasks and subtasks, reading the database directly (works
//! with the server stopped or running). Never creates a database. The Node command has no confirmation prompt, only
//! `--dry-run` (a read-only count); the flags and texts here are the Node ones.

use super::backup::plural;
use super::export::{open_services, resolve_project};
use crate::client::{CliContext, CliError, run_cli_command};
use awm_core::services::projects::ProjectsService;
use awm_core::services::trash::{PurgeOptions, PurgeResult, TrashService};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Permanently remove trashed (soft-deleted) tasks and subtasks; reads the database directly. Activity entries are kept without links"
)]
pub struct Args {
    /// only items deleted at least this many days ago (30 is a sensible choice)
    #[arg(long, value_name = "days")]
    pub older_than: Option<String>,
    /// every item in the trash
    #[arg(long)]
    pub all: bool,
    /// only this project (default: every project)
    #[arg(long, value_name = "name|id")]
    pub project: Option<String>,
    /// print what would be removed; change nothing
    #[arg(long)]
    pub dry_run: bool,
    /// SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

pub const PURGE_USAGE: &str = "Pass --older-than <days> (e.g. --older-than 30) to remove trashed items deleted at least that long ago, or --all for every trashed item.";

/// Validates the flags: exactly one of `--older-than <days>` (an integer 0-36500) and `--all`. `Some(days)` or `None`
/// for `--all`.
pub fn parse_older_than(args: &Args) -> Result<Option<i64>, CliError> {
    match (&args.older_than, args.all) {
        (Some(_), true) => Err(CliError::new("Use either --older-than or --all, not both.")),
        (None, false) => Err(CliError::new(PURGE_USAGE)),
        (None, true) => Ok(None),
        (Some(raw), false) => {
            let t = raw.trim();
            match t.parse::<i64>() {
                Ok(n) if t.bytes().all(|b| b.is_ascii_digit()) && n <= 36500 => Ok(Some(n)),
                _ => Err(CliError::new(format!(
                    "--older-than must be a whole number of days (0-36500), got: {raw}"
                ))),
            }
        }
    }
}

/// Human-readable lines for a purge result (one per project plus a total).
pub fn purge_summary(result: &PurgeResult, older_than_days: Option<i64>) -> Vec<String> {
    let age = older_than_days.map_or(String::new(), |d| {
        format!(" deleted at least {} ago", plural(d, "day"))
    });
    if result.projects.is_empty() {
        return vec![if older_than_days.is_none() {
            "The trash is empty; nothing to purge.".to_string()
        } else {
            format!("Nothing{age}; nothing to purge.")
        }];
    }
    let verb = if result.dry_run {
        "Would remove"
    } else {
        "Removed"
    };
    let mut lines: Vec<String> = result
        .projects
        .iter()
        .map(|p| {
            format!(
                "{}: {} {} and {}",
                p.project_name,
                verb.to_lowercase(),
                plural(p.tasks, "task"),
                plural(p.subtasks, "subtask")
            )
        })
        .collect();
    let tasks: i64 = result.projects.iter().map(|p| p.tasks).sum();
    let subtasks: i64 = result.projects.iter().map(|p| p.subtasks).sum();
    lines.push(format!(
        "{verb} {} and {} from the trash{age}{}",
        plural(tasks, "task"),
        plural(subtasks, "subtask"),
        if result.dry_run {
            " (dry run: nothing was changed)."
        } else {
            "; their activity entries are kept without links."
        }
    ));
    lines
}

pub async fn purge(ctx: &CliContext, args: Args) -> Result<(), CliError> {
    let older_than_days = parse_older_than(&args)?;
    let cs = open_services(ctx, args.db.clone()).await?;
    let result = async {
        let project_id = match args.project.as_deref() {
            Some(p) => Some(
                resolve_project(&cs.svc.get::<ProjectsService>(), Some(p))
                    .await?
                    .0,
            ),
            None => None,
        };
        Ok::<_, CliError>(
            cs.svc
                .get::<TrashService>()
                .purge(PurgeOptions {
                    older_than_days,
                    project_id,
                    dry_run: args.dry_run,
                    now_ms: None,
                })
                .await?,
        )
    }
    .await;
    cs.finish().await;
    for line in purge_summary(&result?, older_than_days) {
        ctx.out(&format!("{line}\n"));
    }
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, purge(ctx, args)).await
}
