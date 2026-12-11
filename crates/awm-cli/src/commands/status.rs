//! `awm status` (AWM-763, `cli/status-cmd.ts`).

use crate::client::{Api, CliContext, CommonOptions, STATUS_TIMEOUT};
use crate::format::project_status_line;
use crate::resolve::resolve_project;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "One-line task summary of the current project for a shell prompt; prints nothing when the server is down"
)]
pub struct Args {
    /// AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)
    #[arg(long, value_name = "url", allow_hyphen_values = true)]
    pub url: Option<String>,
    /// project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)
    #[arg(long, value_name = "name|id", allow_hyphen_values = true)]
    pub project: Option<String>,
    /// API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)
    #[arg(long, value_name = "token", allow_hyphen_values = true)]
    pub token: Option<String>,
    /// print {project, todo, in_progress, in_review (review gate only), blocked, done}
    #[arg(long)]
    pub json: bool,
    /// print why nothing was printed (stderr) and exit non-zero
    #[arg(long)]
    pub verbose: bool,
}

/// One request (800 ms timeout). Any failure prints nothing and exits 0, unless `--verbose`.
pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    // No agent: `agent: Some("")` blanks AWM_AGENT_ID like Node's `agent: ''`.
    let opts = CommonOptions {
        url: args.url.clone(),
        project: args.project.clone(),
        token: args.token.clone(),
        agent: Some(String::new()),
    };
    let api = Api::new(ctx, &opts, STATUS_TIMEOUT);
    match resolve_project(ctx, &api, args.project.as_deref()).await {
        Ok(p) => {
            let c = &p.task_counts;
            ctx.out(&if args.json {
                // `in_review` only for projects with the review gate (or tasks still in review).
                let review = if p.project.review_required || c.in_review > 0 {
                    format!(",\"in_review\":{}", c.in_review)
                } else {
                    String::new()
                };
                format!(
                    "{{\"project\":{},\"todo\":{},\"in_progress\":{}{review},\"blocked\":{},\"done\":{}}}\n",
                    serde_json::Value::String(p.project.name.clone()),
                    c.todo,
                    c.in_progress,
                    c.blocked,
                    c.done
                )
            } else {
                format!("{}\n", project_status_line(&p))
            });
            ExitCode::SUCCESS
        }
        Err(e) if args.verbose => {
            ctx.err(&format!("{}\n", e.message));
            ExitCode::from(e.exit_code)
        }
        Err(_) => ExitCode::SUCCESS,
    }
}
