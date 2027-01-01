//! Shared types of `awm worker` (`worker/types.ts`): the parsed options. The injectable dependencies of the loop
//! (git, exec, spawn, clock, ...) are added next to the modules that need them (loop_, runner, preflight).

pub const PERMISSION_MODES: [&str; 6] = [
    "auto",
    "acceptEdits",
    "default",
    "plan",
    "dontAsk",
    "bypassPermissions",
];
pub const PR_MODES: [&str; 2] = ["github", "none"];
pub const SANDBOX_MODES: [&str; 2] = ["none", "docker"];

/// Tools the headless run never gets, whatever the permission mode: a worker stops at in_review.
pub const DEFAULT_DISALLOWED_TOOLS: [&str; 2] =
    ["Bash(gh pr merge:*)", "Bash(node scripts/deploy.mjs:*)"];
pub const DEFAULT_SANDBOX_IMAGE: &str = "awm-worker:local";
pub const DEFAULT_BASE_BRANCH: &str = "main";
pub const DEFAULT_MAX_TURNS: i64 = 200;

/// `WORKER_DEFAULTS` of `@awm/shared`.
pub const DEFAULT_LABEL: &str = "ready-for-agent";
pub const DEFAULT_MAX_ATTEMPTS: i64 = 3;
pub const DEFAULT_STEP_TIMEOUT_MIN: i64 = 30;
pub const DEFAULT_RUN_TIMEOUT_MIN: i64 = 90;
pub const DEFAULT_QUESTION_TIMEOUT_MIN: i64 = 60;
pub const DEFAULT_POLL_SEC: i64 = 30;
pub const DEFAULT_PERMISSION_MODE: &str = "auto";

/// The effective options of one `awm worker` process (flags > `.claude/awm.json` `worker` > defaults).
/// `permission_mode`, `pr` and `sandbox` hold one of the `*_MODES` strings (validated by the parser).
#[derive(Debug, Clone, PartialEq)]
pub struct WorkerOptions {
    pub project: Option<String>,
    pub label: String,
    pub root: std::path::PathBuf,
    pub base: String,
    pub concurrency: i64,
    pub model: Option<String>,
    pub permission_mode: String,
    pub allowed_tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
    pub max_turns: i64,
    pub max_budget_usd: Option<f64>,
    pub max_attempts: i64,
    pub step_timeout_min: i64,
    pub run_timeout_min: i64,
    pub question_timeout_min: i64,
    pub poll_sec: i64,
    pub pr: String,
    pub setup: Option<String>,
    pub plugin_dir: Option<std::path::PathBuf>,
    pub claude_bin: String,
    pub gh_bin: String,
    pub sandbox: String,
    pub sandbox_image: String,
    pub sandbox_network: Option<String>,
    pub sandbox_proxy: Option<String>,
    pub docker_bin: String,
    pub once: bool,
    pub dry_run: bool,
    pub set_review_gate: bool,
}
