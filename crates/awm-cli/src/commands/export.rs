//! `awm export` (AWM-765; `cli/export.ts`): the changelog of a project (Markdown or JSON), or with `--all` the full task
//! export (JSON envelope or CSV), read straight from the database file (no server needed). Never creates a database.
//!
//! Also holds [`open_services`], the "services on a database file" helper of the direct-database commands (`purge`,
//! `user`), which Node spreads over `openDb` + `createServices(db, cliBus(sqlite))`.

use crate::client::{CliContext, CliError, database_label, local_database, run_cli_command};
use awm_core::errors::AwmError;
use awm_core::event_relay::{Outbox, attach_outbox, event_relay_enabled};
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::changelog::{ChangelogOptions, ChangelogService, resolve_changelog_range};
use awm_core::services::changelog_markdown::render_changelog_markdown;
use awm_core::services::context::ServiceContext;
use awm_core::services::project_export::{ProjectExportOptions, ProjectExportService};
use awm_core::services::projects::ProjectsService;
use awm_db::Db;
use awm_shared::errors::{Issue, prettify_error};
use awm_shared::model_d::{ExportScope, ExportTaskFormat, ServerEvent};
use chrono::{DateTime, NaiveDate};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

#[derive(clap::Args, Debug)]
#[command(
    about = "Print a Markdown (or JSON) changelog of the done tasks of a project; reads the database directly"
)]
pub struct Args {
    /// project name (case-insensitive) or id; optional when there is exactly one project
    #[arg(value_name = "project")]
    pub project: Option<String>,
    /// md or json (with --all: json or csv)
    #[arg(short = 'f', long, value_name = "format")]
    pub format: Option<String>,
    /// export every task with its details (JSON envelope or CSV) instead of the changelog
    #[arg(long)]
    pub all: bool,
    /// with --all: all, open or done (default all)
    #[arg(long, value_name = "scope")]
    pub scope: Option<String>,
    /// with --all: include the latest version of each task document
    #[arg(long)]
    pub documents: bool,
    /// completed on or after this date (YYYY-MM-DD, UTC) or ISO-8601 time
    #[arg(long, value_name = "date")]
    pub since: Option<String>,
    /// completed on or before this date (YYYY-MM-DD, inclusive, UTC) or ISO-8601 time
    #[arg(long, value_name = "date")]
    pub until: Option<String>,
    /// list the done subtasks of each task
    #[arg(long)]
    pub subtasks: bool,
    /// leave out archived tasks (included by default)
    #[arg(long = "no-archived")]
    pub no_archived: bool,
    /// write to this file instead of stdout
    #[arg(short = 'o', long, value_name = "file")]
    pub out: Option<PathBuf>,
    /// SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

impl From<AwmError> for CliError {
    fn from(e: AwmError) -> Self {
        CliError::new(e.to_string())
    }
}

/// Services on an existing database file (migrated like Node's `openDb`); its events reach a running server through
/// the outbox unless `AWM_EVENT_RELAY=off` (Node `cliBus`). Call [`CliServices::finish`] before returning.
pub struct CliServices {
    pub svc: Arc<Services>,
    pub db: Db<ServerEvent>,
    outbox: Option<Outbox>,
}

impl CliServices {
    pub async fn finish(self) {
        if let Some(o) = &self.outbox {
            o.flush().await;
        }
        self.db.pool().close().await;
    }
}

/// Never creates a database: a missing file is `Database not found: <path> (use --db or AWM_DB_PATH)`.
pub async fn open_services(ctx: &CliContext, db: Option<PathBuf>) -> Result<CliServices, CliError> {
    let path = local_database(ctx, db);
    if !path.to_str().is_some_and(awm_db::is_pg_url) && !path.exists() {
        return Err(CliError::new(format!(
            "Database not found: {} (use --db or AWM_DB_PATH)",
            database_label(&path)
        )));
    }
    let db = crate::client::open_local_db(Some(&path)).await?;
    db.migrate()
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    let bus = EventBus::new();
    let outbox = event_relay_enabled(ctx.var("AWM_EVENT_RELAY"))
        .then(|| attach_outbox(&bus, &db, &format!("cli:{}", std::process::id())));
    let svc = Services::new(ServiceContext::new(db.clone(), bus)).start();
    Ok(CliServices { svc, db, outbox })
}

/// The project named `wanted` (name case-insensitive, or id), or the only one when omitted: `(id, name)`.
pub async fn resolve_project(
    projects: &ProjectsService,
    wanted: Option<&str>,
) -> Result<(String, String), CliError> {
    let all = projects.list().await?;
    let names = || {
        let n: Vec<_> = all.iter().map(|p| p.project.name.as_str()).collect();
        n.join(", ")
    };
    let found = match wanted {
        None if all.len() == 1 => &all[0],
        None if all.is_empty() => return Err(CliError::new("No projects in the database.")),
        None => {
            return Err(CliError::new(format!(
                "Several projects; pass one of: {}",
                names()
            )));
        }
        Some(w) => {
            let lower = w.to_lowercase();
            all.iter()
                .find(|p| p.project.id == w)
                .or_else(|| all.iter().find(|p| p.project.name.to_lowercase() == lower))
                .ok_or_else(|| {
                    let n = names();
                    CliError::new(format!(
                        "Project not found: {w} (available: {})",
                        if n.is_empty() { "(none)" } else { &n }
                    ))
                })?
        }
    };
    Ok((found.project.id.clone(), found.project.name.clone()))
}

fn issue(path: &str, message: impl Into<String>) -> Issue {
    Issue::custom(vec![path.into()], message)
}

/// zod `z.enum` failure of `value`: `Invalid option: expected one of "a"|"b"`.
fn enum_issue(path: &str, options: &[&str]) -> Issue {
    let list: Vec<String> = options.iter().map(|o| format!("\"{o}\"")).collect();
    issue(
        path,
        format!("Invalid option: expected one of {}", list.join("|")),
    )
}

fn non_empty(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

/// `z.iso.date()` or `z.iso.datetime({offset: true})`. Shortcut: chrono's RFC 3339 parser stands for zod's regex
/// (it also needs seconds); upgrade when a datetime without seconds must be accepted.
fn is_date_or_datetime(v: &str) -> bool {
    (v.len() == 10 && NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok())
        || DateTime::parse_from_rfc3339(v).is_ok()
}

async fn write_out(ctx: &CliContext, path: &std::path::Path, text: &str) -> Result<(), CliError> {
    let target = super::backup::resolve_path(ctx, path);
    tokio::fs::write(&target, text)
        .await
        .map_err(|e| CliError::new(e.to_string()))
}

/// The changelog export (`runExport`); returns the text and, with `--out`, the one-line stderr report.
async fn changelog(
    ctx: &CliContext,
    args: &Args,
    svc: &Services,
) -> Result<(String, String), CliError> {
    let mut issues = vec![];
    let format = match non_empty(&args.format) {
        None | Some("md") => "md",
        Some("json") => "json",
        Some(_) => {
            issues.push(enum_issue("format", &["json", "md"]));
            "md"
        }
    };
    for (key, v) in [("since", &args.since), ("until", &args.until)] {
        if non_empty(v).is_some_and(|d| !is_date_or_datetime(d)) {
            issues.push(issue(key, "Invalid input"));
        }
    }
    if issues.is_empty()
        && let Ok((Some(s), Some(u))) =
            resolve_changelog_range(non_empty(&args.since), non_empty(&args.until))
                .map(|r| (r.0, r.1))
        && s > u
    {
        issues.push(issue("since", "since must not be after until"));
    }
    if !issues.is_empty() {
        return Err(CliError::new(prettify_error(&issues)));
    }
    let (project_id, _) =
        resolve_project(&svc.get::<ProjectsService>(), args.project.as_deref()).await?;
    let changelog = svc
        .get::<ChangelogService>()
        .build_changelog(
            &project_id,
            &ChangelogOptions {
                since: non_empty(&args.since).map(str::to_string),
                until: non_empty(&args.until).map(str::to_string),
                include_subtasks: args.subtasks,
                include_archived: Some(!args.no_archived),
            },
        )
        .await?;
    let output = if format == "md" {
        render_changelog_markdown(&changelog)
    } else {
        format!(
            "{}\n",
            serde_json::to_string_pretty(&changelog).map_err(|e| CliError::new(e.to_string()))?
        )
    };
    let report = args.out.as_ref().map(|p| {
        format!(
            "Wrote {} task(s) of {} to {}\n",
            changelog.total,
            changelog.project.name,
            p.display()
        )
    });
    let _ = ctx;
    Ok((output, report.unwrap_or_default()))
}

/// `--all` (`runFullExport`).
async fn full(args: &Args, svc: &Services) -> Result<(String, String), CliError> {
    if args.format.as_deref() == Some("md") {
        return Err(CliError::new("--all exports json or csv, not md"));
    }
    if args.since.is_some() || args.until.is_some() || args.subtasks {
        return Err(CliError::new(
            "--since, --until and --subtasks belong to the changelog export, not --all",
        ));
    }
    let mut issues = vec![];
    let format = match non_empty(&args.format) {
        None | Some("json") => ExportTaskFormat::Json,
        Some("csv") => ExportTaskFormat::Csv,
        Some(_) => {
            issues.push(enum_issue("format", &["json", "csv"]));
            ExportTaskFormat::Json
        }
    };
    let scope = match non_empty(&args.scope) {
        None | Some("all") => ExportScope::All,
        Some("open") => ExportScope::Open,
        Some("done") => ExportScope::Done,
        Some(_) => {
            issues.push(enum_issue("scope", &["all", "open", "done"]));
            ExportScope::All
        }
    };
    if !issues.is_empty() {
        return Err(CliError::new(prettify_error(&issues)));
    }
    let (project_id, _) =
        resolve_project(&svc.get::<ProjectsService>(), args.project.as_deref()).await?;
    let opts = ProjectExportOptions {
        scope,
        include_archived: !args.no_archived,
        documents: args.documents,
    };
    let export = svc.get::<ProjectExportService>();
    let refs = export.refs(&project_id, &opts).await?;
    let (tasks, subtasks, name) = (refs.tasks, refs.subtasks, refs.project.name.clone());
    let output = export
        .chunks(&project_id, format, &opts, Some(refs), None)
        .await?
        .collect()
        .await?;
    let report = args.out.as_ref().map(|p| {
        format!(
            "Wrote {tasks} task(s) and {subtasks} subtask(s) of {name} to {}\n",
            p.display()
        )
    });
    Ok((output, report.unwrap_or_default()))
}

pub async fn export(ctx: &CliContext, args: Args) -> Result<(), CliError> {
    if !args.all && (args.scope.is_some() || args.documents) {
        return Err(CliError::new("--scope and --documents need --all"));
    }
    // Argument errors come before the database is touched, as in Node (its `Database not found` check follows
    // the query validation).
    let cs = open_services(ctx, args.db.clone()).await?;
    let result = if args.all {
        full(&args, &cs.svc).await
    } else {
        changelog(ctx, &args, &cs.svc).await
    };
    cs.finish().await;
    let (output, report) = result?;
    match &args.out {
        Some(path) => {
            write_out(ctx, path, &output).await?;
            ctx.err(&report);
        }
        None => ctx.out(&output),
    }
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, export(ctx, args)).await
}

/// Tests of every direct-database admin command (`backup`, `export`, `import`, `purge`, `user`).
#[cfg(test)]
#[path = "admin_tests.rs"]
mod tests;
