//! `awm task list|show|claim|release|done|note` (AWM-763): a pure REST client, as `cli/task-cmd.ts`.
//! `import` and `migrate` live in `task_import.rs`.

use crate::client::{
    Api, ApiRequest, CliContext, CliError, CommonOptions, DEFAULT_TIMEOUT, Method, run_cli_command,
};
use crate::format::{
    DEFAULT_COLUMNS, agent_label, enum_str, short_id, task_detail_text, task_line,
};
use crate::resolve::{ResolvedTask, resolve_project, resolve_task, urlencode};
use awm_shared::model_a::TaskWithCounts;
use awm_shared::model_b::{ClaimTaskResult, TaskDetail};
use serde_json::{Value, json};
use std::process::ExitCode;

const OPEN_STATUSES: &str = "todo,in_progress,blocked";
const ID_HELP: &str = "task id or unique prefix (at least 4 characters)";

/// `--url / --project / --token` (list and show have no `--agent`, as in Node).
#[derive(clap::Args, Debug, Clone, Default)]
pub struct ReadOptions {
    /// AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)
    #[arg(long, value_name = "url", allow_hyphen_values = true)]
    pub url: Option<String>,
    /// project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)
    #[arg(long, value_name = "name|id", allow_hyphen_values = true)]
    pub project: Option<String>,
    /// API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)
    #[arg(long, value_name = "token", allow_hyphen_values = true)]
    pub token: Option<String>,
}

impl ReadOptions {
    fn common(&self) -> CommonOptions {
        CommonOptions {
            url: self.url.clone(),
            project: self.project.clone(),
            token: self.token.clone(),
            agent: None,
        }
    }
}

#[derive(clap::Args, Debug)]
#[command(
    about = "List, show, claim, release, finish, annotate or import tasks of the running server (REST client)"
)]
pub struct Args {
    #[command(subcommand)]
    pub cmd: Sub,
}

#[derive(clap::Subcommand, Debug)]
pub enum Sub {
    /// List the open tasks of the project (todo, in_progress, blocked)
    List {
        /// only this status (comma list allowed: todo,in_progress,in_review,done,blocked)
        #[arg(long, value_name = "s", allow_hyphen_values = true)]
        status: Option<String>,
        /// every status (archived tasks excluded)
        #[arg(long)]
        all: bool,
        /// print the raw TaskWithCounts[] JSON
        #[arg(long)]
        json: bool,
        #[command(flatten)]
        opts: ReadOptions,
    },
    /// Show one task: status, assignee, subtasks, notes, handoff
    Show {
        #[arg(value_name = "id", help = ID_HELP)]
        id: String,
        /// print the raw TaskDetail JSON
        #[arg(long)]
        json: bool,
        #[command(flatten)]
        opts: ReadOptions,
    },
    /// Claim the task as the agent (--agent / AWM_AGENT_ID), or as a human just set it in_progress
    Claim {
        #[arg(value_name = "id", help = ID_HELP)]
        id: String,
        #[command(flatten)]
        opts: CommonOptions,
    },
    /// Give your claimed task back (needs an agent id); in_progress returns to todo
    Release {
        #[arg(value_name = "id", help = ID_HELP)]
        id: String,
        /// handoff note appended to the task
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        note: Option<String>,
        #[command(flatten)]
        opts: CommonOptions,
    },
    /// Mark the task done (warns about open subtasks); no-op when already done
    Done {
        #[arg(value_name = "id", help = ID_HELP)]
        id: String,
        /// note appended before the status change
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        note: Option<String>,
        #[command(flatten)]
        opts: CommonOptions,
    },
    /// Add a note entry to the task (or one of its subtasks)
    Note {
        #[arg(value_name = "id", help = ID_HELP)]
        id: String,
        /// note text, or - to read it from stdin
        #[arg(value_name = "text")]
        text: String,
        /// add the note to this subtask (full id) instead
        #[arg(long, value_name = "subtaskId", allow_hyphen_values = true)]
        subtask: Option<String>,
        #[command(flatten)]
        opts: CommonOptions,
    },
    /// Link a git commit to the task named by [awm:<id>] / [KEY-12] in its message (else the key in the branch name); used by the post-commit hook, always exits 0
    LinkCommit {
        /// commit to link (default HEAD)
        #[arg(long, value_name = "rev", allow_hyphen_values = true)]
        rev: Option<String>,
        #[command(flatten)]
        opts: ReadOptions,
    },
    /// Import tasks from an AWM JSON export, a CSV file (AWM, Jira, Asana, Trello or any, with --map) or a Trello board JSON; previews first
    Import {
        #[arg(value_name = "file", help = "file to import")]
        file: String,
        #[command(flatten)]
        args: super::task_import::ImportArgs,
        #[command(flatten)]
        opts: CommonOptions,
    },
    /// Pull a project from another AWM (its URL and project name or id) into the current project; previews first
    Migrate {
        /// the other AWM, e.g. http://192.168.1.20:4000
        #[arg(id = "remote_url", value_name = "url")]
        url: String,
        /// its project: name (case-insensitive) or id
        #[arg(id = "remote_project", value_name = "project")]
        project: String,
        #[command(flatten)]
        args: super::task_import::MigrateArgs,
        #[command(flatten)]
        opts: CommonOptions,
    },
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    if let Sub::LinkCommit { rev, opts } = &args.cmd {
        return super::init::link_commit::run_link_commit(ctx, opts.common(), rev.as_deref()).await;
    }
    run_cli_command(ctx, body(ctx, args.cmd)).await
}

/// Tests of `task` and `status` (they share one mock server kit).
#[cfg(test)]
#[path = "task_tests.rs"]
mod tests;

fn quoted(id: &str, title: &str) -> String {
    format!("{} \"{title}\"", short_id(id))
}

fn json_text(v: &impl serde::Serialize) -> String {
    format!("{}\n", serde_json::to_string_pretty(v).unwrap_or_default())
}

fn unexpected(api: &Api) -> CliError {
    CliError::new(format!(
        "Unexpected response from {} (is this an AWM server?)",
        api.base_url
    ))
}

fn current(r: &ResolvedTask) -> &TaskWithCounts {
    match r {
        ResolvedTask::Detail(d) => &d.task,
        ResolvedTask::Item(t) => t,
    }
}

async fn body(ctx: &CliContext, cmd: Sub) -> Result<(), CliError> {
    let api_for = |o: &CommonOptions| Api::new(ctx, o, DEFAULT_TIMEOUT);
    match cmd {
        Sub::List {
            status,
            all,
            json,
            opts,
        } => {
            let o = opts.common();
            list(ctx, &api_for(&o), &o, status, all, json).await
        }
        Sub::Show { id, json, opts } => {
            let o = opts.common();
            show(ctx, &api_for(&o), &o, &id, json).await
        }
        Sub::Claim { id, opts } => claim(ctx, &api_for(&opts), &opts, &id).await,
        Sub::Release { id, note, opts } => release(ctx, &api_for(&opts), &opts, &id, note).await,
        Sub::Done { id, note, opts } => done(ctx, &api_for(&opts), &opts, &id, note).await,
        Sub::Note {
            id,
            text,
            subtask,
            opts,
        } => note(ctx, &api_for(&opts), &opts, &id, &text, subtask).await,
        Sub::Import { file, args, opts } => {
            super::task_import::import(ctx, &api_for(&opts), &opts, &file, args).await
        }
        Sub::Migrate {
            url,
            project,
            args,
            opts,
        } => super::task_import::migrate(ctx, &api_for(&opts), &opts, &url, &project, args).await,
        Sub::LinkCommit { .. } => Ok(()),
    }
}

/// Open tasks by default; `--status` passes through (comma list allowed); `--all` = every status (not archived).
async fn list(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    status: Option<String>,
    all: bool,
    json: bool,
) -> Result<(), CliError> {
    let p = resolve_project(ctx, api, opts.project.as_deref()).await?;
    // `--status ""` passes through as "no filter" (JS `??`), the open default only applies without the flag.
    let wanted = status
        .clone()
        .or_else(|| (!all).then(|| OPEN_STATUSES.to_string()))
        .filter(|s| !s.is_empty());
    let query = wanted
        .map(|s| format!("?status={}", urlencode(&s)))
        .unwrap_or_default();
    // The raw JSON keeps the server's key order and nulls (`--json` prints it as received).
    let raw: Value = api
        .call(ApiRequest::get(format!(
            "/api/projects/{}/tasks{query}",
            p.project.id
        )))
        .await?;
    if json {
        ctx.out(&json_text(&raw));
        return Ok(());
    }
    let tasks: Vec<TaskWithCounts> = serde_json::from_value(raw).map_err(|_| unexpected(api))?;
    if tasks.is_empty() {
        ctx.out(
            &if status.as_deref().is_some_and(|s| !s.is_empty()) || all {
                format!("No tasks in {}.\n", p.project.name)
            } else {
                "No open tasks.\n".to_string()
            },
        );
        return Ok(());
    }
    let columns = ctx.columns.unwrap_or(DEFAULT_COLUMNS);
    let agent_width = tasks
        .iter()
        .map(|t| agent_label(t).chars().count())
        .max()
        .unwrap_or(0)
        .min(24);
    let n = tasks.len();
    let mut lines = vec![format!(
        "project {} ({n} task{})",
        p.project.name,
        if n == 1 { "" } else { "s" }
    )];
    lines.extend(tasks.iter().map(|t| task_line(t, columns, agent_width)));
    ctx.out(&format!("{}\n", lines.join("\n")));
    Ok(())
}

async fn show(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    id: &str,
    json: bool,
) -> Result<(), CliError> {
    let resolved = resolve_task(ctx, api, id, opts.project.as_deref()).await?;
    if json {
        // Raw JSON of the server (key order, nulls), fetched by the resolved id.
        let raw: Value = api
            .call(ApiRequest::get(format!("/api/tasks/{}", resolved.id())))
            .await?;
        ctx.out(&json_text(&raw));
        return Ok(());
    }
    let detail = match resolved {
        ResolvedTask::Detail(d) => *d,
        ResolvedTask::Item(t) => {
            api.call::<TaskDetail>(ApiRequest::get(format!("/api/tasks/{}", t.id)))
                .await?
        }
    };
    ctx.out(&task_detail_text(&detail));
    Ok(())
}

/// With an agent id: `POST /api/tasks/:id/claim`. Without one (a human): a plain status change to `in_progress`.
async fn claim(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    id: &str,
) -> Result<(), CliError> {
    let resolved = resolve_task(ctx, api, id, opts.project.as_deref()).await?;
    let task = current(&resolved);
    if api.agent_id.is_some() {
        let r: ClaimTaskResult = api
            .call(ApiRequest {
                method: Method::Post,
                path: format!("/api/tasks/{}/claim", task.id),
                ..ApiRequest::default()
            })
            .await?;
        let t = &r.detail.task;
        ctx.out(&format!("claimed {}\n", quoted(&t.id, &t.title)));
        if let Some(w) = &r.wip_warning {
            ctx.out(&format!("{w}\n"));
        }
        return Ok(());
    }
    match enum_str(&task.status).as_str() {
        "done" => return Err(CliError::new("Task is done")),
        "blocked" => {
            return Err(CliError::new(
                "Task is blocked; set it to todo or in_progress first",
            ));
        }
        "in_review" => {
            return Err(CliError::new(
                "Task is in review: approve it with \"awm task done\" or send it back in the AWM UI",
            ));
        }
        _ => {}
    }
    let started: TaskDetail = api
        .call(ApiRequest::with(
            Method::Patch,
            format!("/api/tasks/{}", task.id),
            json!({"status": "in_progress"}),
        ))
        .await?;
    let t = &started.task;
    let who = t.assigned_agent.as_ref().map_or_else(
        || "unassigned".to_string(),
        |a| format!("assigned to {}", a.name),
    );
    ctx.out(&format!(
        "started {} ({who}; set AWM_AGENT_ID to claim as an agent)\n",
        quoted(&t.id, &t.title)
    ));
    Ok(())
}

async fn release(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    id: &str,
    note: Option<String>,
) -> Result<(), CliError> {
    if api.agent_id.is_none() {
        return Err(CliError::usage(
            "release needs an agent id (--agent / AWM_AGENT_ID); to unassign as a human use the web UI",
        ));
    }
    let resolved = resolve_task(ctx, api, id, opts.project.as_deref()).await?;
    let body = match note.filter(|n| !n.is_empty()) {
        Some(n) => json!({"note": n}),
        None => json!({}),
    };
    let released: TaskDetail = api
        .call(ApiRequest::with(
            Method::Post,
            format!("/api/tasks/{}/release", resolved.id()),
            body,
        ))
        .await?;
    ctx.out(&format!(
        "released {} ({})\n",
        short_id(&released.task.id),
        enum_str(&released.task.status)
    ));
    Ok(())
}

/// Note first (so a failed status change does not lose it), then `status: done`. Already done -> no writes.
async fn done(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    id: &str,
    note: Option<String>,
) -> Result<(), CliError> {
    let resolved = resolve_task(ctx, api, id, opts.project.as_deref()).await?;
    let task = current(&resolved);
    if enum_str(&task.status) == "done" {
        ctx.out(&format!("already done {}\n", short_id(&task.id)));
        return Ok(());
    }
    if let Some(n) = note.filter(|n| !n.is_empty()) {
        api.call::<Value>(ApiRequest::with(
            Method::Post,
            format!("/api/tasks/{}/notes", task.id),
            json!({"text": n}),
        ))
        .await?;
    }
    let d: TaskDetail = api
        .call(ApiRequest::with(
            Method::Patch,
            format!("/api/tasks/{}", task.id),
            json!({"status": "done"}),
        ))
        .await?;
    ctx.out(&format!("done {}\n", quoted(&d.task.id, &d.task.title)));
    let open = d.task.subtask_counts.total - d.task.subtask_counts.done;
    if open > 0 {
        ctx.err(&format!(
            "warning: {open} subtask{} still open\n",
            if open == 1 { "" } else { "s" }
        ));
    }
    Ok(())
}

/// Adds a note entry to the task (or with `--subtask` to one of its subtasks); `-` reads the text from stdin.
async fn note(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    id: &str,
    text: &str,
    subtask: Option<String>,
) -> Result<(), CliError> {
    let raw = if text == "-" {
        std::io::read_to_string(std::io::stdin()).unwrap_or_default()
    } else {
        text.to_string()
    };
    let trimmed = raw.trim_end();
    if trimmed.trim().is_empty() {
        return Err(CliError::usage("Note text is empty"));
    }
    let resolved = resolve_task(ctx, api, id, opts.project.as_deref()).await?;
    let subtask = subtask.filter(|s| !s.is_empty());
    let mut body = json!({"text": trimmed});
    if let Some(s) = &subtask {
        body["subtaskId"] = json!(s);
    }
    api.call::<Value>(ApiRequest::with(
        Method::Post,
        format!("/api/tasks/{}/notes", resolved.id()),
        body,
    ))
    .await?;
    let suffix = subtask.map_or_else(String::new, |s| format!(" (subtask {})", short_id(&s)));
    ctx.out(&format!("noted {}{suffix}\n", short_id(resolved.id())));
    Ok(())
}
