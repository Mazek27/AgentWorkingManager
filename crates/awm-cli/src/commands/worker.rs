//! `awm worker` (AWM-766, `cli/worker-cmd.ts`): reads `.claude/awm.json` (key `worker`), parses the options and runs
//! the worker loop (`loop_`). Submodules: `options` (flags / settings merge), `types`, `api` (REST client), `git`,
//! `pick`, `preflight`, `prompt`, `stream`, `runner` and `sandbox`.

mod api;
mod child_env;
mod git;
mod loop_;
mod options;
mod pick;
mod preflight;
mod prompt;
mod runner;
mod sandbox;
mod stream;
mod types;

use crate::client::{CliContext, CliError, CommonOptions};
use options::{WorkerFlags, parse_worker_options};
use serde_json::Value;
use std::path::Path;
use std::process::ExitCode;
use types::WorkerOptions;

#[derive(clap::Args, Debug)]
#[command(
    about = "Run Claude Code on tasks a human approved with the marker label: claim, worktree, headless claude -p, PR; stops at in_review (never merges or deploys)"
)]
pub struct Args {
    // Boxed so the `Command` enum in cli.rs stays small (clippy::large_enum_variant).
    #[command(flatten)]
    pub inner: Box<WorkerArgs>,
}

#[derive(clap::Args, Debug)]
pub struct WorkerArgs {
    #[command(flatten)]
    pub common: CommonOptionsNoAgent,
    /// marker label of approved tasks (default ready-for-agent)
    #[arg(long, value_name = "name", allow_hyphen_values = true)]
    pub label: Option<String>,
    /// repository the worktrees branch from (default: the current directory)
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub root: Option<String>,
    /// base branch on origin (default main)
    #[arg(long, value_name = "branch", allow_hyphen_values = true)]
    pub base: Option<String>,
    /// parallel slots, 1-8 (default 1); each slot is its own agent worker-<host>-<n>
    #[arg(long, value_name = "n", allow_hyphen_values = true)]
    pub concurrency: Option<String>,
    /// Claude model of the headless run
    #[arg(long, value_name = "model", allow_hyphen_values = true)]
    pub model: Option<String>,
    /// auto (default), acceptEdits, default, plan, dontAsk or bypassPermissions
    #[arg(long, value_name = "mode", allow_hyphen_values = true)]
    pub permission_mode: Option<String>,
    /// comma list passed as --allowedTools (default: none)
    #[arg(long, value_name = "list", allow_hyphen_values = true)]
    pub allowed_tools: Option<String>,
    /// comma list passed as --disallowedTools (default: Bash(gh pr merge:*),Bash(node scripts/deploy.mjs:*))
    #[arg(long, value_name = "list", allow_hyphen_values = true)]
    pub disallowed_tools: Option<String>,
    /// max agent turns per run (default 200)
    #[arg(long, value_name = "n", allow_hyphen_values = true)]
    pub max_turns: Option<String>,
    /// max spend per run
    #[arg(long, value_name = "usd", allow_hyphen_values = true)]
    pub max_budget_usd: Option<String>,
    /// failed attempts before the task is escalated to blocked (default 3)
    #[arg(long, value_name = "n", allow_hyphen_values = true)]
    pub max_attempts: Option<String>,
    /// minutes without progress before a run times out (default 30)
    #[arg(long, value_name = "min", allow_hyphen_values = true)]
    pub step_timeout: Option<String>,
    /// minutes of wall time per run (default 90)
    #[arg(long, value_name = "min", allow_hyphen_values = true)]
    pub run_timeout: Option<String>,
    /// minutes a run waits for the answer to a question before it gives the task back (default 60)
    #[arg(long, value_name = "min", allow_hyphen_values = true)]
    pub question_timeout: Option<String>,
    /// seconds between polls for new tasks (default 30)
    #[arg(long, value_name = "sec", allow_hyphen_values = true)]
    pub poll: Option<String>,
    /// github (default: gh pr create) or none
    #[arg(long, value_name = "mode", allow_hyphen_values = true)]
    pub pr: Option<String>,
    /// shell command run in each fresh worktree before the agent starts
    #[arg(long, value_name = "cmd", allow_hyphen_values = true)]
    pub setup: Option<String>,
    /// AWM plugin directory (default: the installed awm@awm plugin)
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub plugin_dir: Option<String>,
    /// Claude Code binary (default claude)
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    pub claude_bin: Option<String>,
    /// GitHub CLI binary (default gh)
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    pub gh_bin: Option<String>,
    /// none (default) or docker: run claude and --setup in a disposable container (env AWM_WORKER_SANDBOX)
    #[arg(long, value_name = "mode", allow_hyphen_values = true)]
    pub sandbox: Option<String>,
    /// image of the sandbox container (default awm-worker:local; env AWM_WORKER_SANDBOX_IMAGE)
    #[arg(long, value_name = "ref", allow_hyphen_values = true)]
    pub sandbox_image: Option<String>,
    /// docker network of the sandbox container (default: docker bridge; env AWM_WORKER_SANDBOX_NETWORK)
    #[arg(long, value_name = "name", allow_hyphen_values = true)]
    pub sandbox_network: Option<String>,
    /// egress proxy for the container, set as HTTP(S)_PROXY (env AWM_WORKER_SANDBOX_PROXY)
    #[arg(long, value_name = "url", allow_hyphen_values = true)]
    pub sandbox_proxy: Option<String>,
    /// docker binary (default docker)
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    pub docker_bin: Option<String>,
    /// take one task, run it and exit (0 when it reached in_review, else 1)
    #[arg(long)]
    pub once: bool,
    /// run the checks, print the candidate tasks and exit (writes nothing)
    #[arg(long)]
    pub dry_run: bool,
    /// turn the project's review gate on for every agent if it is off (as a human); the worker does not need it
    #[arg(long)]
    pub set_review_gate: bool,
}

/// `--url --project --token` (the worker has no `--agent`: every slot is its own agent).
#[derive(clap::Args, Debug, Clone, Default)]
pub struct CommonOptionsNoAgent {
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

impl CommonOptionsNoAgent {
    fn common(&self) -> CommonOptions {
        CommonOptions {
            url: self.url.clone(),
            project: self.project.clone(),
            token: self.token.clone(),
            agent: None,
        }
    }
}

impl WorkerArgs {
    fn flags(&self) -> WorkerFlags {
        let c = self.clone_fields();
        WorkerFlags {
            project: self.common.project.clone(),
            ..c
        }
    }

    fn clone_fields(&self) -> WorkerFlags {
        WorkerFlags {
            project: None,
            label: self.label.clone(),
            root: self.root.clone(),
            base: self.base.clone(),
            concurrency: self.concurrency.clone(),
            model: self.model.clone(),
            permission_mode: self.permission_mode.clone(),
            allowed_tools: self.allowed_tools.clone(),
            disallowed_tools: self.disallowed_tools.clone(),
            max_turns: self.max_turns.clone(),
            max_budget_usd: self.max_budget_usd.clone(),
            max_attempts: self.max_attempts.clone(),
            step_timeout: self.step_timeout.clone(),
            run_timeout: self.run_timeout.clone(),
            question_timeout: self.question_timeout.clone(),
            poll: self.poll.clone(),
            pr: self.pr.clone(),
            setup: self.setup.clone(),
            plugin_dir: self.plugin_dir.clone(),
            claude_bin: self.claude_bin.clone(),
            gh_bin: self.gh_bin.clone(),
            sandbox: self.sandbox.clone(),
            sandbox_image: self.sandbox_image.clone(),
            sandbox_network: self.sandbox_network.clone(),
            sandbox_proxy: self.sandbox_proxy.clone(),
            docker_bin: self.docker_bin.clone(),
            once: self.once,
            dry_run: self.dry_run,
            set_review_gate: self.set_review_gate,
        }
    }
}

/// The parsed `.claude/awm.json` of `root` (`Null` when absent); invalid JSON is a usage error.
pub fn read_repo_settings(root: &Path) -> Result<Value, CliError> {
    let file = root.join(".claude").join("awm.json");
    let Ok(raw) = std::fs::read_to_string(&file) else {
        return Ok(Value::Null);
    };
    serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| CliError::usage(format!("{}: invalid JSON: {e}", file.display())))
}

/// Runs `awm worker`; exit code 0 ok / `--once` reached in_review, 1 failure, 2 usage or preflight.
pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    let args = args.inner;
    let flags = args.flags();
    let result = (|| {
        let root = options::resolve_path(
            &ctx.cwd,
            flags
                .root
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .unwrap_or("."),
        );
        let settings = read_repo_settings(&root)?;
        parse_worker_options(&flags, &settings, &ctx.env, &ctx.cwd)
    })();
    match result {
        Ok(opts) => ExitCode::from(run_worker(opts, &args.common.common(), ctx).await),
        Err(e) => {
            ctx.err(&format!("{}\n", e.message));
            ExitCode::from(e.exit_code)
        }
    }
}

/// Runs the loop (`runWorker`): a preflight or registration failure prints its message and exits with its code.
async fn run_worker(opts: WorkerOptions, common: &CommonOptions, ctx: &CliContext) -> u8 {
    let deps = loop_::default_worker_deps(ctx, common, &opts);
    match loop_::run_worker(&opts, &deps).await {
        Ok(code) => u8::try_from(code).unwrap_or(1),
        Err(e) => {
            ctx.err(&format!("{}\n", e.message));
            e.exit_code
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_repo_settings() {
        let dir = std::env::temp_dir().join(format!("awm-worker-settings-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        assert_eq!(read_repo_settings(&dir).unwrap(), Value::Null);
        std::fs::write(
            dir.join(".claude/awm.json"),
            "\u{feff}{\"worker\":{\"poll\":5}}",
        )
        .unwrap();
        assert_eq!(read_repo_settings(&dir).unwrap()["worker"]["poll"], 5);
        std::fs::write(dir.join(".claude/awm.json"), "{nope").unwrap();
        let e = read_repo_settings(&dir).unwrap_err();
        assert_eq!(e.exit_code, 2);
        assert!(e.message.contains("invalid JSON"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
