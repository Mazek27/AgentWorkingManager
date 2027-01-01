//! The Claude runner (`worker/runner.ts`, plus the session half of `exec.ts`): one attempt of a worker slot on a
//! claimed task.
//!
//! 1. Start the run (`POST /api/workers/:agentId/runs`; the server computes `attempt`) and note it on the task.
//! 2. Phase `worktree`: a fresh worktree on `awm/<key|id>[-<n>]` from the base, or on the branch of an earlier run that
//!    was reviewed or cut short (`choose_start`), or the checkout that run left on this machine (`find_kept`), then
//!    `--setup`.
//! 3. Phase `agent`: `claude -p ... --output-format stream-json` in its own process group, the stream mapped to phases
//!    (`stream.rs`), `lastOutputAt` throttled, the step / run timeouts (waiting and paused excluded), stop / SIGTERM.
//! 4. After the session exits: verify on the board (in_review -> done; open questions -> `waiting` then `--resume`;
//!    paused -> `paused` then `--resume`; stop requested -> stopped; commits but no hand-off -> one nudge; a usage
//!    limit -> usage_limit; else failed).
//! 5. Finish: save the unfinished work of a run that was cut short (commit + push), one PATCH with outcome + error + prUrl + escalated (a finished run is immutable), a task note, release
//!    (unless in_review), escalation after the last attempt (task blocked, worktree kept), else the worktree removed.
//!
//! The docker sandbox (`sandbox.ts`) is reached through the [`Sandbox`] seam; `DockerSandbox` (sandbox.rs) fills it.

use super::api::WorkerApi;
use super::child_env::{credentials, session_env, setup_env};
use super::git::{
    ExecFn, ExecOptions, ExecResult, MAX_OUTPUT, WorkerGit, branch_name, is_pr_of_origin,
    is_task_branch, kept_path, resolve, worktree_path,
};
use super::preflight::WorkerFs;
use super::prompt::{
    ClaudeInvocation, Earlier, EarlierStart, Leftover, PromptInput, PromptTask, SystemPromptInput,
    build_prompt, build_system_prompt, claude_args, load_orchestrator_body,
};
use super::stream::{StreamEvent, StreamResult, StreamTracker, USAGE_LIMIT_RE, parse_usage_reset};
use super::types::WorkerOptions;
use awm_client::park::{Mapping, Redactor};
use awm_shared::model_a::{AgentControl, Status, SubtaskStatus};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_c::{
    StartWorkerRunInput, UpdateWorkerRunInput, WORKER_COUNTED_OUTCOMES, WORKER_ERROR_MAX,
    WorkerOutcome, WorkerPhase, WorkerRun,
};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

pub type BoxFut<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub struct RunnerConfig {
    /// Watchdog tick: timeouts, stop and pause checks while the session runs.
    pub tick_ms: u64,
    /// SIGTERM -> SIGKILL grace for the session's process group.
    pub kill_grace_ms: u64,
    pub setup_timeout_ms: u64,
    /// Min interval between `lastOutputAt` PATCHes.
    pub output_throttle_ms: i64,
    /// Sleep after a usage limit whose reset time is unknown.
    pub usage_limit_wait_ms: i64,
    /// Poll interval while waiting for an answer / a resume; None = `--poll`.
    pub wait_poll_ms: Option<u64>,
    /// Directory of the stream logs; None = `$AWM_HOME/worker/logs` (default `~/.awm/worker/logs`).
    pub log_dir: Option<PathBuf>,
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self {
            tick_ms: 1000,
            kill_grace_ms: 30_000,
            setup_timeout_ms: 10 * 60_000,
            output_throttle_ms: 60_000,
            usage_limit_wait_ms: 30 * 60_000,
            wait_poll_ms: None,
            log_dir: None,
        }
    }
}

const RESUME_ANSWERED: &str =
    "Your question was answered on the board; read the answer (get_task) and continue the task.";
const RESUME_UNPAUSED: &str = "The board resumed you after a pause; continue the task.";

/// One slot of the worker: its own board agent `worker-<host>-<slot>`.
#[derive(Debug, Clone)]
pub struct Slot {
    #[allow(dead_code)] // the slot number: part of the record handed to `run_task`, read by tests
    pub slot: i64,
    pub agent_id: String,
    pub agent_name: String,
    pub project_id: String,
    /// Id of the marker label.
    pub label_id: String,
    /// The slot agent's secret (CONTRACT "Agent credentials"), in memory only.
    pub agent_secret: Option<String>,
}

/// The claimed task as the runner needs it.
#[derive(Debug, Clone)]
pub struct RunnerTask {
    pub id: String,
    pub key: Option<String>,
    pub title: String,
}

/// The task's board state read after a session.
#[derive(Debug, Clone)]
pub struct TaskState {
    pub status: Status,
    pub assigned_agent_id: Option<String>,
    pub open_questions: i64,
    pub prs: Vec<String>,
    pub steps: Vec<(SubtaskStatus, String)>,
}

impl From<TaskDetail> for TaskState {
    fn from(t: TaskDetail) -> Self {
        Self {
            status: t.task.status,
            assigned_agent_id: t.task.assigned_agent_id,
            open_questions: t.task.open_questions,
            prs: t.prs,
            steps: t
                .subtasks
                .into_iter()
                .map(|s| (s.status, s.title))
                .collect(),
        }
    }
}

/// The board calls of the runner (the relevant part of [`WorkerApi`]); errors are the message text.
#[allow(async_fn_in_trait)]
pub trait RunnerApi {
    fn base_url(&self) -> &str;
    fn token(&self) -> Option<&str>;
    async fn start_run(&self, agent_id: &str, task_id: &str) -> Result<WorkerRun, String>;
    async fn update_run(
        &self,
        agent_id: &str,
        run_id: &str,
        patch: &UpdateWorkerRunInput,
    ) -> Result<(), String>;
    async fn add_note(&self, agent_id: &str, task_id: &str, text: &str) -> Result<(), String>;
    async fn get_task(&self, task_id: &str) -> Result<TaskState, String>;
    async fn release(&self, agent_id: &str, task_id: &str, note: &str) -> Result<(), String>;
    async fn update_task(&self, agent_id: &str, task_id: &str, patch: Value) -> Result<(), String>;
    async fn runs_of(&self, task_id: &str) -> Result<Vec<WorkerRun>, String>;
    async fn stop_ack(&self, agent_id: &str, released: &[String]) -> Result<(), String>;
}

impl RunnerApi for WorkerApi {
    fn base_url(&self) -> &str {
        WorkerApi::base_url(self)
    }
    fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }
    async fn start_run(&self, agent_id: &str, task_id: &str) -> Result<WorkerRun, String> {
        let input = StartWorkerRunInput {
            task_id: task_id.to_string(),
            branch: None,
            worktree: None,
        };
        WorkerApi::start_run(self, agent_id, &input)
            .await
            .map_err(|e| e.message)
    }
    async fn update_run(
        &self,
        agent_id: &str,
        run_id: &str,
        patch: &UpdateWorkerRunInput,
    ) -> Result<(), String> {
        WorkerApi::update_run(self, agent_id, run_id, patch)
            .await
            .map(drop)
            .map_err(|e| e.message)
    }
    async fn add_note(&self, agent_id: &str, task_id: &str, text: &str) -> Result<(), String> {
        WorkerApi::add_note(self, agent_id, task_id, text)
            .await
            .map_err(|e| e.message)
    }
    async fn get_task(&self, task_id: &str) -> Result<TaskState, String> {
        WorkerApi::get_task(self, task_id)
            .await
            .map(TaskState::from)
            .map_err(|e| e.message)
    }
    async fn release(&self, agent_id: &str, task_id: &str, note: &str) -> Result<(), String> {
        WorkerApi::release(self, agent_id, task_id, Some(note))
            .await
            .map(drop)
            .map_err(|e| e.message)
    }
    async fn update_task(&self, agent_id: &str, task_id: &str, patch: Value) -> Result<(), String> {
        WorkerApi::update_task(self, agent_id, task_id, patch)
            .await
            .map(drop)
            .map_err(|e| e.message)
    }
    async fn runs_of(&self, task_id: &str) -> Result<Vec<WorkerRun>, String> {
        WorkerApi::runs_of(self, task_id)
            .await
            .map_err(|e| e.message)
    }
    async fn stop_ack(&self, agent_id: &str, released: &[String]) -> Result<(), String> {
        WorkerApi::stop_ack(self, agent_id, released)
            .await
            .map_err(|e| e.message)
    }
}

/// The loop shares one client between its slots and the runner.
impl RunnerApi for Arc<WorkerApi> {
    fn base_url(&self) -> &str {
        WorkerApi::base_url(self)
    }
    fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }
    async fn start_run(&self, agent_id: &str, task_id: &str) -> Result<WorkerRun, String> {
        RunnerApi::start_run(&**self, agent_id, task_id).await
    }
    async fn update_run(
        &self,
        agent_id: &str,
        run_id: &str,
        patch: &UpdateWorkerRunInput,
    ) -> Result<(), String> {
        RunnerApi::update_run(&**self, agent_id, run_id, patch).await
    }
    async fn add_note(&self, agent_id: &str, task_id: &str, text: &str) -> Result<(), String> {
        RunnerApi::add_note(&**self, agent_id, task_id, text).await
    }
    async fn get_task(&self, task_id: &str) -> Result<TaskState, String> {
        RunnerApi::get_task(&**self, task_id).await
    }
    async fn release(&self, agent_id: &str, task_id: &str, note: &str) -> Result<(), String> {
        RunnerApi::release(&**self, agent_id, task_id, note).await
    }
    async fn update_task(&self, agent_id: &str, task_id: &str, patch: Value) -> Result<(), String> {
        RunnerApi::update_task(&**self, agent_id, task_id, patch).await
    }
    async fn runs_of(&self, task_id: &str) -> Result<Vec<WorkerRun>, String> {
        RunnerApi::runs_of(&**self, task_id).await
    }
    async fn stop_ack(&self, agent_id: &str, released: &[String]) -> Result<(), String> {
        RunnerApi::stop_ack(&**self, agent_id, released).await
    }
}

// ---- the session child process (the seam Node fills with `child_process.spawn`) ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Term,
    Kill,
}

pub struct SpawnRequest {
    pub cmd: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// The complete environment of the child.
    pub env: HashMap<String, String>,
}

/// How the child ended: exit code (None = killed by a signal) and the tail of its stderr.
#[derive(Debug, Clone, Default)]
pub struct ChildExit {
    pub code: Option<i32>,
    pub stderr: String,
}

/// A running session: its stdout lines (the channel closes at EOF), its end (sent after stdout closed) and a
/// signal sender for its whole process group.
pub struct SessionChild {
    pub lines: mpsc::UnboundedReceiver<String>,
    pub exit: oneshot::Receiver<ChildExit>,
    pub kill: Box<dyn Fn(Signal) + Send + Sync>,
}

/// Starts the session child; Err = it could not start (missing binary), with the reason.
pub type SpawnFn = Arc<dyn Fn(SpawnRequest) -> Result<SessionChild, String> + Send + Sync>;
/// A tick of the watchdog; tests pass a sender that is dropped once the tick was handled.
pub type TickAck = Option<oneshot::Sender<()>>;
/// Repeats a tick every `ms` until the receiver is dropped.
pub type EveryFn = Arc<dyn Fn(u64) -> mpsc::UnboundedReceiver<TickAck> + Send + Sync>;
pub type SleepFn = Arc<dyn Fn(u64) -> BoxFut<()> + Send + Sync>;

const STDERR_KEEP: usize = 20_000;

/// Signals the process group `pid` (the child was spawned as a group leader); falls back to the child alone.
/// Through the `kill` binary: the workspace forbids `unsafe`, and so `libc::kill`.
fn signal_group(pid: Option<u32>, sig: Signal) {
    let Some(pid) = pid else { return };
    let quiet = |c: &mut std::process::Command| {
        c.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    };
    #[cfg(windows)]
    {
        let _ = sig;
        quiet(std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]));
    }
    #[cfg(not(windows))]
    {
        let name = if sig == Signal::Term { "TERM" } else { "KILL" };
        if !quiet(std::process::Command::new("kill").args(["-s", name, "--", &format!("-{pid}")])) {
            quiet(std::process::Command::new("kill").args(["-s", name, &pid.to_string()]));
        }
    }
}

/// [`SpawnFn`] over `tokio::process`: detached into its own process group, stdin closed, stdout read by lines.
pub fn default_spawn() -> SpawnFn {
    Arc::new(|req: SpawnRequest| {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
        let mut c = tokio::process::Command::new(&req.cmd);
        c.args(&req.args)
            .current_dir(&req.cwd)
            .env_clear()
            .envs(&req.env)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(unix)]
        c.process_group(0);
        let mut child = c.spawn().map_err(|e| e.to_string())?;
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (ltx, lrx) = mpsc::unbounded_channel();
        let (etx, erx) = oneshot::channel();
        tokio::spawn(async move {
            let out = async {
                let Some(stdout) = stdout else { return };
                let mut r = BufReader::new(stdout);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match r.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf);
                            let line = line.trim_end_matches('\n').trim_end_matches('\r');
                            let _ = ltx.send(line.to_string());
                        }
                    }
                }
                drop(ltx);
            };
            let err = async {
                let mut kept: Vec<u8> = Vec::new();
                if let Some(mut stderr) = stderr {
                    let mut chunk = [0u8; 8192];
                    while let Ok(n) = stderr.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        kept.extend_from_slice(&chunk[..n]);
                        if kept.len() > STDERR_KEEP {
                            kept.drain(..kept.len() - STDERR_KEEP);
                        }
                    }
                }
                String::from_utf8_lossy(&kept).into_owned()
            };
            let ((), stderr) = tokio::join!(out, err);
            let code = child.wait().await.ok().and_then(|s| s.code());
            let _ = etx.send(ChildExit { code, stderr });
        });
        Ok(SessionChild {
            lines: lrx,
            exit: erx,
            kill: Box::new(move |sig| signal_group(pid, sig)),
        })
    })
}

/// [`EveryFn`] over a tokio interval (first tick after `ms`, as `setInterval`).
pub fn default_every() -> EveryFn {
    Arc::new(|ms| {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let period = std::time::Duration::from_millis(ms.max(1));
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                iv.tick().await;
                if tx.send(None).is_err() {
                    break;
                }
            }
        });
        rx
    })
}

pub fn default_sleep() -> SleepFn {
    Arc::new(|ms| Box::pin(tokio::time::sleep(std::time::Duration::from_millis(ms))))
}

// ---- the docker sandbox seam (`sandbox.ts`) ----

pub use super::sandbox::{SandboxCommand, SandboxKind};

/// Input of `buildDockerRun` that the runner knows (options, uid / gid and the host env belong to the sandbox).
#[derive(Debug, Clone)]
pub struct SandboxRun {
    pub kind: SandboxKind,
    pub task_id: String,
    pub attempt: i64,
    /// Counter within the attempt (0 = the setup run, 1.. = claude sessions and ahead checks).
    pub n: u32,
    pub worktree: PathBuf,
    pub sandbox_dir: PathBuf,
    pub git_objects: PathBuf,
    /// Session only: the runner's variables (`RUNNER_ENV_KEYS` and `AWM_TOKEN`).
    pub runner_env: Option<HashMap<String, String>>,
    pub gh_token: Option<String>,
    /// Session only: the plugin dir, mounted read-only at the same path.
    pub plugin_dir: Option<PathBuf>,
    /// Command and arguments after the image name.
    pub command: Vec<String>,
}

/// What the runner uses of `sandbox.ts`.
pub trait Sandbox: Send + Sync {
    /// `$AWM_HOME/worker/sandbox/<taskId>`.
    fn dir(&self, task_id: &str) -> PathBuf;
    fn prepare_dir(&self, dir: &Path) -> std::io::Result<()>;
    /// Best effort.
    fn remove_dir(&self, dir: &Path);
    fn build_run(&self, input: &SandboxRun) -> SandboxCommand;
    /// `--plugin-dir`, else the installed `awm@awm` path.
    fn resolve_plugin_dir(&self) -> Option<PathBuf>;
}

/// `docker rm -f <name>`, best effort: a SIGKILLed docker CLI may leave the container running.
async fn remove_container(
    exec: &ExecFn,
    docker_bin: &str,
    name: &str,
    env: &HashMap<String, String>,
) {
    let _ = exec(
        docker_bin.to_string(),
        vec!["rm".into(), "-f".into(), name.to_string()],
        ExecOptions {
            env: Some(env.clone()),
            timeout_ms: Some(30_000),
            ..Default::default()
        },
    )
    .await;
}

// ---- deps, context, result ----

/// Everything the runner touches outside its own logic (the runner's part of `WorkerDeps`).
pub struct RunnerDeps<A, G> {
    pub api: A,
    pub git: G,
    /// Run a command to completion (`--setup`, docker helpers).
    pub exec: ExecFn,
    pub spawn: SpawnFn,
    /// Epoch milliseconds.
    pub clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub sleep: SleepFn,
    pub every: EveryFn,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    pub env: HashMap<String, String>,
    pub homedir: PathBuf,
    pub fs: Arc<dyn WorkerFs + Send + Sync>,
    /// None = `--sandbox docker` is not available.
    pub sandbox: Option<Arc<dyn Sandbox>>,
}

/// What `run_task` gets besides the slot and the task.
pub struct RunTaskContext {
    pub opts: WorkerOptions,
    /// Turns true on SIGTERM / SIGINT: the runner stops its child and finishes the run as `interrupted`.
    pub signal: watch::Receiver<bool>,
    /// The slot agent's last known pause / stop state (heartbeat answer; None = none / older server).
    pub control: Arc<dyn Fn() -> Option<AgentControl> + Send + Sync>,
    /// Heartbeats now and returns the fresh state.
    pub refresh_control: Arc<dyn Fn() -> BoxFut<Option<AgentControl>> + Send + Sync>,
    /// The task was taken over from a stale agent: the prompt starts with `/awm:awm-resume --recover`.
    pub recover: bool,
    /// Docker sandbox only: the GitHub token resolved once at startup (preflight).
    pub gh_token: Option<String>,
    /// Docker sandbox only: the host repo's object database (preflight).
    pub git_objects: Option<PathBuf>,
}

/// How one task run ended, as seen by the slot loop.
#[derive(Debug, Clone, PartialEq)]
pub struct RunTaskResult {
    pub outcome: WorkerOutcome,
    pub run_id: Option<String>,
    pub pr_url: Option<String>,
    pub error: Option<String>,
    /// The whole worker should wind down (a stop request was acknowledged).
    pub exit_worker: bool,
    /// Epoch ms the slot sleeps until before polling again (a usage limit).
    pub sleep_until: Option<i64>,
}

/// Runs one claimed task to its outcome (`runTask`). Err only when the run could not even be started.
pub async fn run_task<A: RunnerApi, G: WorkerGit>(
    config: &RunnerConfig,
    deps: &RunnerDeps<A, G>,
    slot: &Slot,
    task: &RunnerTask,
    ctx: &RunTaskContext,
) -> Result<RunTaskResult, String> {
    let sb_dir = deps
        .sandbox
        .as_ref()
        .map(|s| s.dir(&task.id))
        .unwrap_or_default();
    Attempt {
        config,
        deps,
        slot,
        task,
        ctx,
        run_id: String::new(),
        attempt: 0,
        last_end: None,
        branch: String::new(),
        earlier: None,
        old_prs: vec![],
        leftover: Leftover::Nothing,
        wt: worktree_path(&ctx.opts.root, &task.id),
        sb_dir,
        sandbox_n: 0,
        session_id: String::new(),
        phase: WorkerPhase::Claim,
        pr_url: None,
        costs: HashMap::new(),
        turns: 0.0,
        active_ms: 0,
        last_output_patch: None,
        log_path: PathBuf::new(),
        redactor: redactor(deps, slot, ctx),
    }
    .run()
    .await
}

/// Masks what the runner writes to the board, which everybody on its network can read: the secrets it knows and
/// whatever looks like one.
fn redactor<A: RunnerApi, G>(
    deps: &RunnerDeps<A, G>,
    slot: &Slot,
    ctx: &RunTaskContext,
) -> Redactor {
    let known = [
        slot.agent_secret.clone(),
        deps.api.token().map(str::to_string),
        ctx.gh_token.clone(),
    ];
    let secrets = known
        .into_iter()
        .flatten()
        .chain(credentials(&deps.env))
        .collect();
    let mapping = Mapping {
        secrets,
        ..Default::default()
    };
    Redactor::new("", &mapping)
}

/// `$AWM_HOME/worker/logs` (AWM_HOME default `~/.awm`).
pub fn worker_log_dir(env: &HashMap<String, String>, homedir: &Path) -> PathBuf {
    env.get("AWM_HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| homedir.join(".awm"))
        .join("worker")
        .join("logs")
}

// ---- helpers ----

fn enum_str<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// `s.slice(0, n)` in UTF-16 code units.
fn slice_utf16(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<u16>>())
}

fn clip_to(s: &str, max: usize) -> String {
    if s.encode_utf16().count() > max {
        format!("{}…", slice_utf16(s, max - 1))
    } else {
        s.to_string()
    }
}

fn clip(s: &str) -> String {
    clip_to(s, WORKER_ERROR_MAX)
}

fn tail(s: &str, lines: usize) -> String {
    let all: Vec<&str> = s.trim().split('\n').collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

fn or<'a>(a: &'a str, b: &'a str) -> &'a str {
    if a.is_empty() { b } else { a }
}

fn is_counted(o: WorkerOutcome) -> bool {
    WORKER_COUNTED_OUTCOMES.contains(&enum_str(&o).as_str())
}

/// The run was ended from outside, not by its own failure: its work is saved and the next run continues it.
fn is_cut_short(o: WorkerOutcome) -> bool {
    matches!(
        o,
        WorkerOutcome::Interrupted | WorkerOutcome::UsageLimit | WorkerOutcome::Stopped
    )
}

/// Time to save unfinished work. With the 30 s kill grace before it, it fits systemd's default 90 s stop timeout.
const SAVE_TIMEOUT: Duration = Duration::from_secs(30);

/// A file name that usually holds credentials. Nobody looks at what the worker pushes, and the repository may be
/// public.
fn looks_secret(path: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(^|/)(",
            r"[^/]*\.env|\.env\.[^/]*|\.envrc",
            r"|[^/]*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)",
            r"|id_(rsa|dsa|ecdsa|ed25519)",
            r"|\.(npmrc|netrc|pypirc|pgpass|git-credentials)",
            r"|(credentials?|secrets?|service[-_]account[^/]*)(\.(json|ya?ml|toml|ini|txt))?",
            r"|\.claude/settings\.local\.json",
            r")$"
        ))
        .unwrap()
    });
    let template = [".example", ".sample", ".template", ".dist"];
    RE.is_match(path) && !template.iter().any(|t| path.ends_with(t))
}

fn no_secrets<'a>(mut paths: impl Iterator<Item = &'a str>) -> Result<(), String> {
    match paths.find(|p| looks_secret(p)) {
        Some(p) => Err(format!("`{p}` may hold credentials")),
        None => Ok(()),
    }
}

/// Whether the redactor would change `text`, or cannot read it (binary, another encoding).
fn is_unsafe(text: &str, redactor: &Redactor) -> bool {
    let chars: Vec<char> = text.chars().collect();
    // The redactor reads 20,000 UTF-16 units at a time. The overlap keeps a secret at a border whole.
    text.contains(['\0', char::REPLACEMENT_CHARACTER])
        || (0..chars.len()).step_by(9_000).any(|i| {
            let part: String = chars[i..chars.len().min(i + 10_000)].iter().collect();
            redactor.redact(&part) != part
        })
}

/// The files of a `git log -p -c -U0 --text` with added lines that `is_unsafe`.
fn unsafe_files(log: &str, redactor: &Redactor) -> Vec<String> {
    let mut name = "";
    // Columns before the text of a line: one per parent of the commit. 0 = in a file header.
    let mut columns = 0;
    let mut added: BTreeMap<&str, String> = BTreeMap::new();
    for line in log.split('\n') {
        if line.starts_with("diff --") {
            columns = 0;
            // `diff --combined <path>` of a merge; else `+++` below has the name.
            name = line.splitn(3, ' ').last().unwrap_or(line);
        } else if line.starts_with("@@") {
            columns = line.bytes().take_while(|b| *b == b'@').count() - 1;
        } else if columns == 0 {
            if let Some(n) = line.strip_prefix("+++ ") {
                name = n.trim_end_matches('\t');
            } else if line.starts_with("Binary files ") {
                // Git ignores `--text` for a merge.
                added.entry(name).or_default().push('\0');
            }
        } else if let Some((mark, text)) = line.split_at_checked(columns)
            && mark.contains('+')
        {
            let all = added.entry(name).or_default();
            all.push_str(text);
            all.push('\n');
        }
    }
    added.retain(|_, text| is_unsafe(text, redactor));
    added.into_keys().map(str::to_string).collect()
}

/// JS `String(n)` for the integral counts the stream reports.
fn js_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}

fn empty_patch() -> UpdateWorkerRunInput {
    UpdateWorkerRunInput {
        phase: None,
        last_output_at: None,
        session_id: None,
        branch: None,
        worktree: None,
        pr_url: None,
        outcome: None,
        error: None,
        escalated: None,
        exit_code: None,
    }
}

/// `crypto.randomUUID()` (v4) from OS randomness (a sha256 of a fresh 32-byte token).
fn random_uuid() -> String {
    use awm_core::services::users::{hash_token, new_token};
    let h = hash_token(&new_token());
    let variant = ["8", "9", "a", "b"][usize::from_str_radix(&h[16..17], 16).unwrap_or(0) & 3];
    format!(
        "{}-{}-4{}-{variant}{}-{}",
        &h[0..8],
        &h[8..12],
        &h[13..16],
        &h[17..20],
        &h[20..32]
    )
}

/// Resolves when the signal turns true; never when its sender is gone.
pub(super) async fn aborted(rx: &mut watch::Receiver<bool>) {
    if rx.wait_for(|a| *a).await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EndKind {
    Exited,
    Timeout,
    Interrupted,
    Stopped,
}

/// How one `claude` invocation ended.
struct SessionEnd {
    kind: EndKind,
    code: Option<i32>,
    stderr: String,
    /// Why it was killed, or the spawn error.
    error: Option<String>,
    result: Option<StreamResult>,
    /// `StreamTracker::limit_reset`.
    limit_reset: Option<i64>,
}

/// Per-session watchdog state.
struct SessionState {
    idle_ms: i64,
    last_tick: i64,
    phase_before_pause: WorkerPhase,
    /// Inside `wait_for_answer`: phase `waiting`, the clocks stopped.
    waiting: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WaitKind {
    Answer,
    Resume,
}

enum Waited {
    Ok,
    Stopped,
    Interrupted,
    /// Nobody answered within `--question-timeout`.
    Unanswered,
}

struct Attempt<'a, A, G> {
    config: &'a RunnerConfig,
    deps: &'a RunnerDeps<A, G>,
    slot: &'a Slot,
    task: &'a RunnerTask,
    ctx: &'a RunTaskContext,
    run_id: String,
    attempt: i64,
    /// The last `claude` session of this run; feeds `exitCode` in finish().
    last_end: Option<SessionEnd>,
    branch: String,
    /// Set when earlier runs matter for this one; `continued()` = `branch` was already on origin at the start.
    earlier: Option<Earlier>,
    /// Pull requests of earlier runs that do not count as this run's.
    old_prs: Vec<String>,
    leftover: Leftover,
    /// `worktree_path`, or the kept checkout this run continues in (`Leftover::Kept`).
    wt: PathBuf,
    /// Docker sandbox: the per-task dir; `sandbox_n` counts the containers.
    sb_dir: PathBuf,
    sandbox_n: u32,
    session_id: String,
    phase: WorkerPhase,
    pr_url: Option<String>,
    /// Highest `total_cost_usd` per session id: it is the running total of the conversation, resumes included.
    costs: HashMap<String, f64>,
    turns: f64,
    active_ms: i64,
    last_output_patch: Option<i64>,
    log_path: PathBuf,
    /// Before every cut: a cut secret no longer matches.
    redactor: Redactor,
}

impl<A: RunnerApi, G: WorkerGit> Attempt<'_, A, G> {
    fn log(&self, line: &str) {
        (self.deps.log)(&format!("{}: {line}", self.slot.agent_name));
    }

    fn now(&self) -> i64 {
        (self.deps.clock)()
    }

    fn is_aborted(&self) -> bool {
        *self.ctx.signal.borrow()
    }

    fn docker(&self) -> bool {
        self.ctx.opts.sandbox == "docker"
    }

    fn wt_str(&self) -> String {
        self.wt.to_string_lossy().into_owned()
    }

    async fn patch_run(&self, patch: UpdateWorkerRunInput, what: &str) {
        if let Err(e) = self
            .deps
            .api
            .update_run(&self.slot.agent_id, &self.run_id, &patch)
            .await
        {
            self.log(&format!("{what} failed: {e}"));
        }
    }

    async fn set_phase(&mut self, phase: WorkerPhase, extra: UpdateWorkerRunInput) {
        if phase == self.phase && extra == empty_patch() {
            return;
        }
        self.phase = phase;
        let what = format!("phase {}", enum_str(&phase));
        self.patch_run(
            UpdateWorkerRunInput {
                phase: Some(phase),
                ..extra
            },
            &what,
        )
        .await;
    }

    async fn note(&self, text: &str) {
        if let Err(e) = self
            .deps
            .api
            .add_note(
                &self.slot.agent_id,
                &self.task.id,
                &self.redactor.redact(text),
            )
            .await
        {
            self.log(&format!("note failed: {e}"));
        }
    }

    async fn run(mut self) -> Result<RunTaskResult, String> {
        let ctx = self.ctx;
        let deps = self.deps;
        let opts = &ctx.opts;
        let run = deps
            .api
            .start_run(&self.slot.agent_id, &self.task.id)
            .await?;
        self.run_id = run.id;
        self.attempt = run.attempt;
        self.last_end = None;
        self.phase = run.phase;
        self.branch = branch_name(&self.task.id, self.task.key.as_deref(), self.attempt);
        let previous_error = match self.choose_start().await {
            Ok(e) => e,
            Err(e) => {
                let msg = format!("cannot choose the branch: {e}");
                return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
            }
        };
        let continued = self.earlier.as_ref().is_some_and(Earlier::continued);
        let kept = self.leftover == Leftover::Kept;
        self.log_path = self
            .config
            .log_dir
            .clone()
            .unwrap_or_else(|| worker_log_dir(&deps.env, &deps.homedir))
            .join(format!("{}-{}.jsonl", self.task.id, self.attempt));
        self.note(&format!(
            "Worker {} started attempt {}/{} on `{}` ({}worktree `{}`).",
            self.slot.agent_name,
            self.attempt,
            opts.max_attempts,
            self.branch,
            if kept {
                "continued from the unfinished work an earlier run left on this machine, "
            } else if continued {
                "continued from origin, "
            } else {
                ""
            },
            self.wt_str()
        ))
        .await;

        // 2. Worktree + setup.
        self.set_phase(
            WorkerPhase::Worktree,
            UpdateWorkerRunInput {
                branch: Some(self.branch.clone()),
                worktree: Some(self.wt_str()),
                pr_url: self.pr_url.clone(),
                ..empty_patch()
            },
        )
        .await;
        let docker = self.docker();
        if docker && deps.sandbox.is_none() {
            return Ok(self
                .finish(
                    WorkerOutcome::Failed,
                    Some("sandbox: --sandbox docker is not available in this build".into()),
                    None,
                )
                .await);
        }
        let start = if continued { &self.branch } else { &opts.base };
        let added = if kept {
            deps.git
                .adopt_worktree(&opts.root, &self.wt, &self.branch, start, &opts.base)
                .await
        } else if docker {
            deps.git
                .add_clone(&opts.root, &self.wt, &self.branch, start, &opts.base)
                .await
        } else {
            deps.git
                .add_worktree(&opts.root, &self.wt, &self.branch, start, &opts.base)
                .await
        };
        if let Err(e) = added {
            return Ok(self
                .finish(
                    WorkerOutcome::Failed,
                    Some(format!("worktree: {}", e.message)),
                    None,
                )
                .await);
        }
        if self.is_aborted() {
            return Ok(self.finish(WorkerOutcome::Interrupted, None, None).await);
        }
        if let (true, Some(sb)) = (docker, &deps.sandbox)
            && let Err(e) = sb.prepare_dir(&self.sb_dir)
        {
            let msg = format!(
                "sandbox: cannot prepare {}: {e}",
                self.sb_dir.to_string_lossy()
            );
            return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
        }
        if let Some(setup) = opts.setup.as_deref() {
            let res = self.run_setup(setup).await;
            if res.code != Some(0) {
                let code = res.code.map(|c| format!(" (exit {c})")).unwrap_or_default();
                let why = tail(&self.redactor.redact_tail(or(&res.stderr, &res.stdout)), 5);
                let msg = format!("setup \"{setup}\" failed{code}: {}", or(&why, "no output"));
                return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
            }
        }
        if self.is_aborted() {
            return Ok(self.finish(WorkerOutcome::Interrupted, None, None).await);
        }

        // 3. The session.
        let steps = if self.leftover == Leftover::Nothing {
            vec![]
        } else {
            self.started_steps().await
        };
        let prompt = build_prompt(&PromptInput {
            task: PromptTask {
                id: &self.task.id,
                title: &self.task.title,
                key: self.task.key.as_deref(),
            },
            attempt: self.attempt,
            max_attempts: opts.max_attempts,
            previous_error: previous_error.as_deref(),
            recover: ctx.recover,
            branch: &self.branch,
            base: &opts.base,
            earlier: self.earlier.as_ref(),
            leftover: self.leftover,
            steps: &steps,
        });
        let orchestrator = load_orchestrator_body(
            opts.plugin_dir.as_deref(),
            deps.env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            &deps.homedir,
            &|p| deps.fs.read_text(p),
        );
        let wt = self.wt_str();
        let system = build_system_prompt(&SystemPromptInput {
            orchestrator: orchestrator.as_deref(),
            task_id: &self.task.id,
            branch: &self.branch,
            worktree: &wt,
            base: &opts.base,
            pr: &opts.pr,
            earlier: self.earlier.as_ref(),
            kept,
            label: &opts.label,
        });
        self.session_id = random_uuid();
        self.set_phase(
            WorkerPhase::Agent,
            UpdateWorkerRunInput {
                session_id: Some(self.session_id.clone()),
                ..empty_patch()
            },
        )
        .await;

        let mut next = (prompt, false);
        let mut nudged = false;
        loop {
            let end = self.session(&next.0, &system, next.1).await;
            let kind = end.kind;
            let end_error = end.error.clone();
            self.last_end = Some(end);
            match kind {
                EndKind::Interrupted => {
                    return Ok(self.finish(WorkerOutcome::Interrupted, None, None).await);
                }
                EndKind::Stopped => {
                    return Ok(self.finish(WorkerOutcome::Stopped, None, None).await);
                }
                EndKind::Timeout => {
                    return Ok(self.finish(WorkerOutcome::Timeout, end_error, None).await);
                }
                EndKind::Exited => {}
            }
            if self.is_aborted() {
                return Ok(self.finish(WorkerOutcome::Interrupted, None, None).await);
            }

            // 4. Verify.
            let current = match deps.api.get_task(&self.task.id).await {
                Ok(t) => t,
                Err(e) => {
                    let msg = format!("cannot read the task after the session: {e}");
                    return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
                }
            };
            let handed_off = matches!(current.status, Status::InReview | Status::Done);
            let mut incomplete: Option<String> = None;
            if handed_off {
                if self.pr_url.is_none() && opts.pr == "github" {
                    self.pr_url = self.listed_pr(&current.prs).await;
                }
                let status = enum_str(&current.status);
                // A continued branch and its PR are on origin from the start, so they prove nothing about this run.
                let unpushed = if continued {
                    let branch = self.branch.clone();
                    self.ahead_count(&branch).await.unwrap_or(0)
                } else {
                    0
                };
                if unpushed > 0 {
                    incomplete = Some(format!(
                        "the task is {status} but {unpushed} commit(s) are not pushed to {}",
                        self.branch
                    ));
                } else if opts.pr == "none" {
                    let dir = if docker {
                        opts.root.clone()
                    } else {
                        self.wt.clone()
                    };
                    let pushed = deps
                        .git
                        .remote_has_branch(&dir, &self.branch)
                        .await
                        .unwrap_or(false);
                    if pushed {
                        return Ok(self.finish(WorkerOutcome::InReview, None, None).await);
                    }
                    incomplete = Some(format!(
                        "the task is {status} but origin has no branch {}",
                        self.branch
                    ));
                } else if self.pr_url.is_some() {
                    return Ok(self.finish(WorkerOutcome::InReview, None, None).await);
                } else {
                    incomplete = Some(format!(
                        "the task is {status} but no pull request was opened"
                    ));
                }
            }
            let control = (ctx.refresh_control)().await;
            if control.as_ref().is_some_and(|c| c.stop_requested) {
                return Ok(self.finish(WorkerOutcome::Stopped, None, None).await);
            }
            if current.assigned_agent_id.as_deref() != Some(self.slot.agent_id.as_str())
                && !handed_off
            {
                let msg = format!("the task is no longer held by {}", self.slot.agent_name);
                return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
            }
            if let Some((error, until)) = self.usage_limit() {
                return Ok(self
                    .finish(WorkerOutcome::UsageLimit, Some(error), Some(until))
                    .await);
            }
            // Everything below resumes the session or fails the run.
            if let Some(max) = opts.max_budget_usd.filter(|max| self.cost_usd() >= *max) {
                let why = incomplete.unwrap_or_else(|| self.failure());
                let msg = format!(
                    "run budget spent (${:.2} of ${max:.2}): {why}",
                    self.cost_usd()
                );
                return Ok(self.finish(WorkerOutcome::Failed, Some(msg), None).await);
            }
            if current.open_questions > 0 && !handed_off {
                match self
                    .wait_until(WorkerPhase::Waiting, WaitKind::Answer)
                    .await
                {
                    Waited::Ok => {}
                    Waited::Unanswered => {
                        let msg = format!(
                            "no answer for {} min; the question stays open",
                            opts.question_timeout_min
                        );
                        return Ok(self
                            .finish(WorkerOutcome::Interrupted, Some(msg), None)
                            .await);
                    }
                    w => return Ok(self.finish(waited_outcome(w), None, None).await),
                }
                next = (RESUME_ANSWERED.to_string(), true);
                continue;
            }
            if control.as_ref().is_some_and(|c| c.paused) {
                match self.wait_until(WorkerPhase::Paused, WaitKind::Resume).await {
                    Waited::Ok => {}
                    w => return Ok(self.finish(waited_outcome(w), None, None).await),
                }
                next = (RESUME_UNPAUSED.to_string(), true);
                continue;
            }
            if !nudged {
                let ahead = self.ahead_count(&opts.base).await.unwrap_or(0);
                if ahead > 0 || incomplete.is_some() {
                    nudged = true;
                    self.log(&format!(
                        "{ahead} commit(s) ahead but not handed off: one nudge"
                    ));
                    next = (self.nudge_text(), true);
                    continue;
                }
            }
            let error = incomplete.unwrap_or_else(|| self.failure());
            return Ok(self.finish(WorkerOutcome::Failed, Some(error), None).await);
        }
    }

    fn cost_usd(&self) -> f64 {
        self.costs.values().sum()
    }

    /// What is left of `--max-budget-usd`; None = no budget. Claude counts only its own process against the flag, so
    /// every resume gets the rest.
    fn budget_left(&self) -> Option<f64> {
        Some(self.ctx.opts.max_budget_usd? - self.cost_usd())
    }

    fn git_objects(&self) -> PathBuf {
        self.ctx
            .git_objects
            .clone()
            .unwrap_or_else(|| self.ctx.opts.root.join(".git").join("objects"))
    }

    fn sandbox_run(&self, kind: SandboxKind, n: u32, command: Vec<String>) -> SandboxRun {
        SandboxRun {
            kind,
            task_id: self.task.id.clone(),
            attempt: self.attempt,
            n,
            worktree: self.wt.clone(),
            sandbox_dir: self.sb_dir.clone(),
            git_objects: self.git_objects(),
            runner_env: None,
            gh_token: None,
            plugin_dir: None,
            command,
        }
    }

    /// Commits ahead of `origin/<branch>`: on the host, or (docker) in a throwaway container: the host never runs
    /// git in the clone.
    async fn ahead_count(&mut self, branch: &str) -> Result<i64, String> {
        let ctx = self.ctx;
        let deps = self.deps;
        let opts = &ctx.opts;
        let Some(sb) = deps.sandbox.as_ref().filter(|_| self.docker()) else {
            return deps
                .git
                .ahead_count(&self.wt, branch)
                .await
                .map_err(|e| e.message);
        };
        self.sandbox_n += 1;
        let cmd = sb.build_run(&self.sandbox_run(
            SandboxKind::Ahead,
            self.sandbox_n,
            vec![
                "git".into(),
                "rev-list".into(),
                "--count".into(),
                format!("origin/{branch}..HEAD"),
            ],
        ));
        let res = (deps.exec)(
            opts.docker_bin.clone(),
            cmd.args.clone(),
            ExecOptions {
                cwd: Some(self.wt.clone()),
                env: Some(cmd.env.clone()),
                timeout_ms: Some(60_000),
                input: None,
            },
        )
        .await;
        remove_container(&deps.exec, &opts.docker_bin, &cmd.name, &deps.env).await;
        Ok(if res.code == Some(0) {
            res.stdout.trim().parse::<i64>().unwrap_or(0)
        } else {
            0
        })
    }

    /// `--setup` on the host, or in a container (`docker run ... sh -c <setup>`) in docker mode.
    async fn run_setup(&self, setup: &str) -> ExecResult {
        let ctx = self.ctx;
        let deps = self.deps;
        let opts = &ctx.opts;
        let command = vec!["sh".to_string(), "-c".to_string(), setup.to_string()];
        let Some(sb) = deps.sandbox.as_ref().filter(|_| self.docker()) else {
            let (cmd, args) = (command[0].clone(), command[1..].to_vec());
            return (deps.exec)(
                cmd,
                args,
                ExecOptions {
                    cwd: Some(self.wt.clone()),
                    env: Some(setup_env(&deps.env)),
                    timeout_ms: Some(self.config.setup_timeout_ms),
                    input: None,
                },
            )
            .await;
        };
        let mut run = self.sandbox_run(SandboxKind::Setup, 0, command);
        run.gh_token = ctx.gh_token.clone();
        let cmd = sb.build_run(&run);
        let res = (deps.exec)(
            opts.docker_bin.clone(),
            cmd.args.clone(),
            ExecOptions {
                cwd: Some(self.wt.clone()),
                env: Some(cmd.env.clone()),
                timeout_ms: Some(self.config.setup_timeout_ms),
                input: None,
            },
        )
        .await;
        remove_container(&deps.exec, &opts.docker_bin, &cmd.name, &deps.env).await;
        res
    }

    fn nudge_text(&self) -> String {
        let opts = &self.ctx.opts;
        if opts.pr == "none" {
            format!(
                "Finish now: commit, push the branch (git push -u origin {}) and set the task in_review with summary and dodConfirmed.",
                self.branch
            )
        } else if let Some(u) = self.earlier.as_ref().and_then(Earlier::open_pr) {
            format!(
                "Finish now: commit, push the branch (git push -u origin {}; it updates the open PR {u}) and set the task in_review with summary and dodConfirmed.",
                self.branch
            )
        } else {
            format!(
                "Finish now: commit, push the branch (git push -u origin {}), open the PR (gh pr create --base {}, [awm:{}] in the title) and set the task in_review with summary and dodConfirmed.",
                self.branch, opts.base, self.task.id
            )
        }
    }

    /// Chooses the branch from the task's run history (CONTRACT "Workers", branch rule): sets `branch`, `earlier`,
    /// `old_prs` and the `pr_url` of a pull request that is still open. Returns the previous attempt's error.
    /// Anyone who reaches the board can write a run's branch and PR, so both are checked before they are used.
    async fn choose_start(&mut self) -> Result<Option<String>, String> {
        let root = &self.ctx.opts.root;
        let git = &self.deps.git;
        let mut runs = self.deps.api.runs_of(&self.task.id).await?;
        runs.retain(|r| r.id != self.run_id);
        self.old_prs = runs.iter().filter_map(|r| r.pr_url.clone()).collect();

        let origin = git.origin_url(root).await;
        let mut failed_since = false;
        for r in &runs {
            let counted = r.outcome.is_some_and(is_counted);
            let Some(branch) = r.branch.as_deref().filter(|b| !b.is_empty()) else {
                failed_since |= counted;
                continue;
            };
            if branch == self.ctx.opts.base
                || !is_task_branch(branch, &self.task.id, self.task.key.as_deref())
            {
                self.log(&format!(
                    "run {}: {branch:?} is not a branch of this task, starting fresh",
                    r.id
                ));
                break;
            }
            let gave_up = matches!(
                r.outcome,
                Some(WorkerOutcome::Failed | WorkerOutcome::Timeout)
            );
            let mut pr = None;
            if !gave_up {
                let urls = runs
                    .iter()
                    .filter(|o| o.branch.as_deref() == Some(branch))
                    .filter_map(|o| o.pr_url.as_deref())
                    .filter(|u| is_pr_of_origin(u, &origin));
                for u in urls {
                    if let Some(state) = self.pr_state(u, branch).await {
                        pr = Some((u.to_string(), state));
                        break;
                    }
                }
            }
            let reviewed =
                r.outcome == Some(WorkerOutcome::InReview) || (r.pr_url.is_some() && pr.is_some());
            let cut_short = r.outcome.is_some_and(is_cut_short);
            if !reviewed && (!cut_short || failed_since) {
                failed_since |= counted;
                continue;
            }
            let on_origin = git
                .remote_has_branch(root, branch)
                .await
                .map_err(|e| e.message)?;
            if !reviewed && !on_origin {
                continue;
            }
            let start = match pr {
                Some((u, state)) if self.ctx.opts.pr == "github" => match state.as_str() {
                    "MERGED" => EarlierStart::Merged(u),
                    _ if !on_origin => EarlierStart::BranchGone(branch.to_string()),
                    "CLOSED" => EarlierStart::ClosedPr(u),
                    _ => EarlierStart::OpenPr(u),
                },
                _ if !on_origin => EarlierStart::BranchGone(branch.to_string()),
                _ => EarlierStart::Continued,
            };
            let earlier = Earlier {
                start,
                reviewed: runs
                    .iter()
                    .any(|o| o.outcome == Some(WorkerOutcome::InReview)),
                // Since the branch was last handed in.
                unfinished: runs
                    .iter()
                    .filter(|o| o.branch.as_deref() == Some(branch))
                    .take_while(|o| o.outcome != Some(WorkerOutcome::InReview))
                    .any(|o| o.outcome.is_some_and(is_cut_short)),
            };
            self.pr_url = earlier.open_pr().map(str::to_string);
            if earlier.continued() {
                self.branch = branch.to_string();
            }
            self.earlier = Some(earlier);
            break;
        }

        if let Some(dir) = self.find_kept(&runs).await? {
            self.wt = dir;
            self.leftover = Leftover::Kept;
        } else if runs
            .iter()
            .find(|r| r.session_id.is_some())
            .is_some_and(|r| r.outcome != Some(WorkerOutcome::InReview))
        {
            self.leftover = Leftover::Missing;
        }

        if !self.earlier.as_ref().is_some_and(Earlier::continued) {
            let mut n = self.attempt.max(runs.len() as i64 + 1);
            loop {
                self.branch = branch_name(&self.task.id, self.task.key.as_deref(), n);
                let taken = git
                    .remote_has_branch(root, &self.branch)
                    .await
                    .map_err(|e| e.message)?;
                if !taken {
                    break;
                }
                n += 1;
            }
        }
        Ok(runs
            .into_iter()
            .filter(|r| self.attempt > 1 && r.outcome.is_some_and(is_counted))
            .find_map(|r| r.error.filter(|e| !e.is_empty())))
    }

    /// The checkout with the newest work of the task, when a run left it on this machine: the kept directory that the
    /// newest earlier run with a session made or worked in. An older one is out of date. Board data only selects: the
    /// path is always `kept_path` of a run of this task, and git must know it as a worktree of `root`.
    async fn find_kept(&self, runs: &[WorkerRun]) -> Result<Option<PathBuf>, String> {
        // The host runs no git in a clone that a container had.
        if self.docker() {
            return Ok(None);
        }
        let root = &self.ctx.opts.root;
        let is_id = |id: &str| {
            id.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        };
        let dirs: Vec<PathBuf> = runs
            .iter()
            .filter(|r| is_id(&r.id))
            .map(|r| kept_path(root, &self.task.id, &r.id))
            .collect();
        for r in runs {
            if r.outcome == Some(WorkerOutcome::InReview) {
                break;
            }
            let own = kept_path(root, &self.task.id, &r.id);
            let used = r.worktree.as_deref().map(Path::new);
            let found = dirs
                .iter()
                .find(|d| (**d == own || Some(d.as_path()) == used) && d.is_dir());
            if let Some(dir) = found {
                let known = self.deps.git.list_worktrees(root).await;
                return Ok(known
                    .map_err(|e| e.message)?
                    .iter()
                    .any(|w| resolve(Path::new(&w.path)) == resolve(dir))
                    .then(|| dir.clone()));
            }
            // A run that ended before its session changed nothing.
            if r.session_id.is_some() {
                break;
            }
        }
        Ok(None)
    }

    /// The steps an earlier run worked on, for the prompt.
    async fn started_steps(&self) -> Vec<String> {
        match self.deps.api.get_task(&self.task.id).await {
            Ok(t) => t
                .steps
                .iter()
                .filter(|(status, _)| *status != SubtaskStatus::Todo)
                .map(|(status, title)| format!("{}: {title}", enum_str(status)))
                .collect(),
            Err(e) => {
                self.log(&format!("cannot read the steps: {e}"));
                vec![]
            }
        }
    }

    /// The task's pull request of this run. Anyone who reaches the board can list one, so GitHub has to confirm it: one
    /// that cannot be read does not count.
    async fn listed_pr(&self, prs: &[String]) -> Option<String> {
        let origin = self.deps.git.origin_url(&self.ctx.opts.root).await;
        for u in prs {
            if !self.old_prs.contains(u)
                && is_pr_of_origin(u, &origin)
                && self
                    .pr_state(u, &self.branch)
                    .await
                    .is_some_and(|state| !state.is_empty())
            {
                return Some(u.clone());
            }
        }
        None
    }

    /// `OPEN`, `CLOSED` or `MERGED`; empty when gh cannot tell or is not used (the PR then counts as open). None = the
    /// pull request is not from `branch` of this repository (a fork may use the same branch name).
    async fn pr_state(&self, url: &str, branch: &str) -> Option<String> {
        if self.ctx.opts.pr != "github" {
            return Some(String::new());
        }
        let mut env = self.deps.env.clone();
        if let Some(t) = &self.ctx.gh_token {
            env.insert("GH_TOKEN".into(), t.clone());
        }
        let fields = "state,headRefName,isCrossRepository";
        let args = ["pr", "view", url, "--json", fields];
        let res = (self.deps.exec)(
            self.ctx.opts.gh_bin.clone(),
            args.map(String::from).into(),
            ExecOptions {
                cwd: Some(self.ctx.opts.root.clone()),
                env: Some(env),
                timeout_ms: Some(60_000),
                input: None,
            },
        )
        .await;
        let view = serde_json::from_str::<Value>(&res.stdout).ok();
        let Some(view) = view.filter(|_| res.code == Some(0)) else {
            self.log(&format!(
                "cannot read the state of {url}: {}",
                tail(&res.stderr, 3)
            ));
            return Some(String::new());
        };
        if view["headRefName"] != branch || view["isCrossRepository"] != false {
            self.log(&format!("{url} is not a pull request of {branch}, ignored"));
            return None;
        }
        Some(view["state"].as_str().unwrap_or_default().to_string())
    }

    /// Error text of a session that ended without handing the task off.
    fn failure(&self) -> String {
        let Some(end) = self.last_end.as_ref() else {
            return clip("claude exited without a result");
        };
        if let Some(e) = &end.error {
            return e.clone();
        }
        let r = end.result.as_ref();
        let stderr_tail = tail(&self.redactor.redact_tail(&end.stderr), 5);
        let text = r.map_or(String::new(), |r| self.redactor.redact(&r.text));
        if let Some(r) = r.filter(|r| r.is_error) {
            return clip(&format!(
                "claude {}: {}",
                r.subtype.as_deref().unwrap_or("error"),
                or(or(&text, &stderr_tail), "no output")
            ));
        }
        if let Some(code) = end.code.filter(|c| *c != 0) {
            return clip(&format!(
                "claude exited with code {code}: {}",
                or(or(&stderr_tail, &text), "no output")
            ));
        }
        if r.is_none() {
            let suffix = if end.stderr.is_empty() {
                String::new()
            } else {
                format!(": {stderr_tail}")
            };
            return clip(&format!("claude exited without a result{suffix}"));
        }
        let suffix = if text.is_empty() {
            String::new()
        } else {
            format!(": {}", slice_utf16(text.trim(), 500))
        };
        clip(&format!(
            "the session ended without setting the task in_review{suffix}"
        ))
    }

    /// A usage limit in the last session: (error, epoch ms to sleep until).
    fn usage_limit(&self) -> Option<(String, i64)> {
        let end = self.last_end.as_ref()?;
        let error = end.result.as_ref().filter(|r| r.is_error);
        let first = error.map_or("", |r| r.text.as_str());
        let signalled = error.is_some_and(|r| r.api_error_status == Some(429))
            || (end.limit_reset.is_some() && (error.is_some() || end.result.is_none()));
        let hit = [first, end.stderr.as_str()]
            .into_iter()
            .find(|t| USAGE_LIMIT_RE.is_match(t))
            .or_else(|| signalled.then(|| or(first, &end.stderr)))?;
        let now = self.now();
        let now_secs = now.div_euclid(1000);
        let until = end
            .limit_reset
            .filter(|at| *at > now_secs)
            .or_else(|| parse_usage_reset(hit, now_secs))
            .map(|s| s * 1000)
            .unwrap_or(now + self.config.usage_limit_wait_ms);
        Some((
            clip(&format!(
                "usage limit: {}",
                tail(&self.redactor.redact_tail(hit), 3)
            )),
            until,
        ))
    }

    /// Phase `waiting` / `paused` with the clocks stopped: polls until the wait is over. A stop request or a
    /// shutdown signal ends the wait, and so does `--question-timeout` (not while paused).
    async fn wait_until(&mut self, phase: WorkerPhase, kind: WaitKind) -> Waited {
        let ctx = self.ctx;
        self.set_phase(phase, empty_patch()).await;
        self.log(if phase == WorkerPhase::Waiting {
            "waiting for an answer on the board"
        } else {
            "paused from the board"
        });
        let poll_ms = self
            .config
            .wait_poll_ms
            .unwrap_or_else(|| (ctx.opts.poll_sec.max(0) as u64) * 1000);
        let mut signal = ctx.signal.clone();
        let since = self.now();
        loop {
            tokio::select! {
                _ = (self.deps.sleep)(poll_ms) => {}
                _ = aborted(&mut signal) => {}
            }
            if self.is_aborted() {
                return Waited::Interrupted;
            }
            let ctl = (ctx.refresh_control)().await;
            if ctl.as_ref().is_some_and(|c| c.stop_requested) {
                return Waited::Stopped;
            }
            let paused = ctl.as_ref().is_some_and(|c| c.paused);
            let done = match kind {
                WaitKind::Resume => Ok(!paused),
                WaitKind::Answer if paused => Ok(false),
                WaitKind::Answer => self
                    .deps
                    .api
                    .get_task(&self.task.id)
                    .await
                    .map(|t| t.open_questions == 0),
            };
            match done {
                Ok(true) => break,
                Ok(false)
                    if kind == WaitKind::Answer
                        && !paused
                        && self.now() - since >= ctx.opts.question_timeout_min * 60_000 =>
                {
                    return Waited::Unanswered;
                }
                Ok(false) => {}
                Err(e) => self.log(&format!("{}: {e}", enum_str(&phase))),
            }
        }
        self.set_phase(WorkerPhase::Agent, empty_patch()).await;
        Waited::Ok
    }

    fn open_log(&self) -> Option<std::fs::File> {
        let res = self
            .log_path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| {
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.log_path)
            });
        match res {
            Ok(f) => Some(f),
            Err(e) => {
                self.log(&format!(
                    "cannot open the log {}: {e}",
                    self.log_path.to_string_lossy()
                ));
                None
            }
        }
    }

    async fn on_event(&mut self, ev: StreamEvent, st: &mut SessionState) {
        match ev {
            StreamEvent::Progress { .. } => st.idle_ms = 0,
            StreamEvent::Wait { waiting } => {
                if waiting == st.waiting {
                    return;
                }
                st.waiting = waiting;
                st.idle_ms = 0;
                st.last_tick = self.now();
                if self.phase == WorkerPhase::Paused {
                    return;
                }
                if waiting {
                    st.phase_before_pause = self.phase;
                    self.set_phase(WorkerPhase::Waiting, empty_patch()).await;
                } else {
                    self.set_phase(st.phase_before_pause, empty_patch()).await;
                }
            }
            StreamEvent::Phase { phase, pr_url } => {
                if let Some(u) = &pr_url {
                    self.pr_url = Some(u.clone());
                }
                if self.phase != WorkerPhase::Paused && self.phase != WorkerPhase::Waiting {
                    let extra = UpdateWorkerRunInput {
                        pr_url,
                        ..empty_patch()
                    };
                    self.set_phase(phase, extra).await;
                } else if let Some(u) = pr_url {
                    let patch = UpdateWorkerRunInput {
                        pr_url: Some(u),
                        ..empty_patch()
                    };
                    self.patch_run(patch, "prUrl").await;
                }
            }
            StreamEvent::GatesRejected { excerpt } => {
                let excerpt = clip_to(&self.redactor.redact(&excerpt), 500);
                self.note(&format!(
                    "Worker {}: gates rejected push: {excerpt}",
                    self.slot.agent_name
                ))
                .await;
            }
            StreamEvent::Result(r) => {
                if let Some(c) = r.cost_usd {
                    let session = r.session_id.unwrap_or_else(|| self.session_id.clone());
                    let total = self.costs.entry(session).or_default();
                    *total = total.max(c);
                }
                if let Some(t) = r.turns {
                    self.turns += t;
                }
            }
        }
    }

    async fn on_line(
        &mut self,
        line: &str,
        tracker: &mut StreamTracker,
        log: &mut Option<std::fs::File>,
        st: &mut SessionState,
    ) {
        if let Some(f) = log.as_mut()
            && let Err(e) = writeln!(f, "{line}")
        {
            self.log(&format!("log {}: {e}", self.log_path.to_string_lossy()));
            *log = None;
        }
        let now = self.now();
        if self
            .last_output_patch
            .is_none_or(|t| now - t >= self.config.output_throttle_ms)
        {
            self.last_output_patch = Some(now);
            let patch = UpdateWorkerRunInput {
                last_output_at: Some(awm_core::leader::iso(now)),
                ..empty_patch()
            };
            self.patch_run(patch, "lastOutputAt").await;
        }
        for ev in tracker.feed(line) {
            self.on_event(ev, st).await;
        }
    }

    /// One watchdog tick; returns a kill request (kind, error) when the session must stop.
    async fn tick(&mut self, st: &mut SessionState) -> Option<(EndKind, String)> {
        let opts = &self.ctx.opts;
        let now = self.now();
        let delta = (now - st.last_tick).max(0);
        st.last_tick = now;
        let ctl = (self.ctx.control)();
        if let Some(c) = ctl.as_ref().filter(|c| c.stop_requested) {
            let reason = c
                .stop_reason
                .as_deref()
                .filter(|r| !r.is_empty())
                .map(|r| format!(": {r}"))
                .unwrap_or_default();
            return Some((
                EndKind::Stopped,
                format!("stop requested from the board{reason}"),
            ));
        }
        if ctl.as_ref().is_some_and(|c| c.paused) {
            if self.phase != WorkerPhase::Paused {
                if self.phase != WorkerPhase::Waiting {
                    st.phase_before_pause = self.phase;
                }
                self.set_phase(WorkerPhase::Paused, empty_patch()).await;
            }
            return None;
        }
        if self.phase == WorkerPhase::Paused {
            let back = if st.waiting {
                WorkerPhase::Waiting
            } else {
                st.phase_before_pause
            };
            self.set_phase(back, empty_patch()).await;
        }
        if st.waiting {
            return None;
        }
        self.active_ms += delta;
        st.idle_ms += delta;
        if st.idle_ms >= opts.step_timeout_min * 60_000 {
            Some((
                EndKind::Timeout,
                format!(
                    "step timeout: no progress for {} min",
                    opts.step_timeout_min
                ),
            ))
        } else if self.active_ms >= opts.run_timeout_min * 60_000 {
            Some((
                EndKind::Timeout,
                format!("run timeout: {} min of work", opts.run_timeout_min),
            ))
        } else {
            None
        }
    }

    /// One `claude` invocation, until it exits or is killed (timeout, stop, shutdown).
    async fn session(&mut self, prompt: &str, system: &str, resume: bool) -> SessionEnd {
        let ctx = self.ctx;
        let deps = self.deps;
        let opts = &ctx.opts;
        let sandbox = deps.sandbox.clone().filter(|_| self.docker());
        // In the container the plugin sits at the same absolute path; resolve the installed one now so it can be mounted.
        let plugin_dir = match &sandbox {
            Some(sb) => sb.resolve_plugin_dir(),
            None => opts.plugin_dir.clone(),
        };
        let inv = ClaudeInvocation {
            prompt,
            system,
            session_id: &self.session_id,
            resume,
        };
        let args = claude_args(
            &WorkerOptions {
                plugin_dir: plugin_dir.clone(),
                max_budget_usd: self.budget_left(),
                ..opts.clone()
            },
            &inv,
        );
        let mut env = session_env(&deps.env);
        let secret = self.slot.agent_secret.as_deref().filter(|s| !s.is_empty());
        // The compound credential `<agentId>.<secret>` (CONTRACT "Agent credentials"): the session passes it as its agentId.
        env.insert(
            "AWM_AGENT_ID".into(),
            match secret {
                Some(s) => format!("{}.{s}", self.slot.agent_id),
                None => self.slot.agent_id.clone(),
            },
        );
        if let Some(s) = secret {
            env.insert("AWM_AGENT_SECRET".into(), s.to_string());
        }
        let base_url = deps.api.base_url().to_string();
        env.insert("AWM_PROJECT_ID".into(), self.slot.project_id.clone());
        env.insert("AWM_AGENT_NAME".into(), self.slot.agent_name.clone());
        env.insert("AWM_URL".into(), base_url.clone());
        // the plugin's .mcp.json reads it, so the session's MCP tools hit the same board as the worker
        env.insert("AWM_MCP_URL".into(), format!("{base_url}/mcp"));
        env.insert("AWM_WORKER_RUN".into(), self.run_id.clone());
        env.insert("AWM_TASK_ID".into(), self.task.id.clone());
        // `claude -p` kills background subagents after 10 min by default; the step and run timeouts bound the run.
        env.insert("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS".into(), "0".into());
        if let Some(t) = deps.api.token() {
            env.insert("AWM_TOKEN".into(), t.to_string());
        }
        // `--gh-bin /some/dir/gh`: the session runs plain `gh`, so its directory goes first on PATH.
        let gh = Path::new(&opts.gh_bin);
        if gh.is_absolute() {
            let dir = gh.parent().unwrap_or(gh).to_string_lossy().into_owned();
            let delim = if cfg!(windows) { ";" } else { ":" };
            let path = env.get("PATH").cloned().unwrap_or_default();
            env.insert("PATH".into(), format!("{dir}{delim}{path}"));
        }
        let (cmd, spawn_args, spawn_env, container) = match &sandbox {
            Some(sb) => {
                // The image's own claude runs inside; `claude_bin` and the host PATH are irrelevant there.
                self.sandbox_n += 1;
                let mut run = self.sandbox_run(
                    SandboxKind::Session,
                    self.sandbox_n,
                    std::iter::once("claude".to_string()).chain(args).collect(),
                );
                run.runner_env = Some(env);
                run.gh_token = ctx.gh_token.clone();
                run.plugin_dir = plugin_dir;
                let built = sb.build_run(&run);
                (
                    opts.docker_bin.clone(),
                    built.args,
                    built.env,
                    Some(built.name),
                )
            }
            None => (opts.claude_bin.clone(), args, env, None),
        };
        self.log(&format!(
            "{} claude session {}{}",
            if resume { "resuming" } else { "starting" },
            self.session_id,
            if resume {
                format!(": {}", slice_utf16(prompt, 80))
            } else {
                String::new()
            }
        ));
        let end = self.run_child(cmd, spawn_args, spawn_env).await;
        // A SIGKILLed docker CLI can leave the container running: remove it after every session, killed or not.
        if let Some(name) = container {
            remove_container(&deps.exec, &opts.docker_bin, &name, &deps.env).await;
        }
        end
    }

    fn start_kill(
        &self,
        killed: &mut Option<(EndKind, String)>,
        grace: &mut BoxFut<()>,
        armed: &mut bool,
        kill: &(dyn Fn(Signal) + Send + Sync),
        kind: EndKind,
        error: String,
    ) {
        if killed.is_some() {
            return;
        }
        self.log(&format!("stopping the claude session ({error})"));
        *killed = Some((kind, error));
        kill(Signal::Term);
        *grace = (self.deps.sleep)(self.config.kill_grace_ms);
        *armed = true;
    }

    async fn run_child(
        &mut self,
        cmd: String,
        args: Vec<String>,
        env: HashMap<String, String>,
    ) -> SessionEnd {
        let ctx = self.ctx;
        let deps = self.deps;
        let mut tracker = StreamTracker::new();
        let mut log = self.open_log();
        let mut st = SessionState {
            idle_ms: 0,
            last_tick: self.now(),
            phase_before_pause: match self.phase {
                WorkerPhase::Paused | WorkerPhase::Waiting => WorkerPhase::Agent,
                p => p,
            },
            waiting: false,
        };
        let spawned = (deps.spawn)(SpawnRequest {
            cmd: cmd.clone(),
            args,
            cwd: self.wt.clone(),
            env,
        });
        let SessionChild {
            mut lines,
            mut exit,
            kill,
        } = match spawned {
            Ok(c) => c,
            Err(e) => {
                return SessionEnd {
                    kind: EndKind::Exited,
                    code: None,
                    stderr: String::new(),
                    error: Some(format!("cannot start {cmd}: {e}")),
                    result: None,
                    limit_reset: None,
                };
            }
        };
        let mut ticks = (deps.every)(self.config.tick_ms);
        let mut signal = ctx.signal.clone();
        let mut killed: Option<(EndKind, String)> = None;
        let mut grace: BoxFut<()> = Box::pin(std::future::pending());
        let mut armed = false;
        let (mut lines_open, mut ticks_open) = (true, true);
        if self.is_aborted() {
            let e = "worker shut down".to_string();
            self.start_kill(
                &mut killed,
                &mut grace,
                &mut armed,
                &*kill,
                EndKind::Interrupted,
                e,
            );
        }
        let done = loop {
            tokio::select! {
                biased;
                line = lines.recv(), if lines_open => match line {
                    Some(l) => self.on_line(&l, &mut tracker, &mut log, &mut st).await,
                    None => lines_open = false,
                },
                res = &mut exit, if !lines_open => break res.unwrap_or_default(),
                _ = aborted(&mut signal), if killed.is_none() => {
                    let e = "worker shut down".to_string();
                    self.start_kill(&mut killed, &mut grace, &mut armed, &*kill, EndKind::Interrupted, e);
                }
                t = ticks.recv(), if ticks_open => match t {
                    Some(ack) => {
                        if killed.is_none()
                            && let Some((kind, e)) = self.tick(&mut st).await
                        {
                            self.start_kill(&mut killed, &mut grace, &mut armed, &*kill, kind, e);
                        }
                        drop(ack);
                    }
                    None => ticks_open = false,
                },
                () = &mut grace, if armed => {
                    armed = false;
                    kill(Signal::Kill);
                }
            }
        };
        drop(log);
        let (kind, error) = match killed {
            Some((k, e)) => (k, Some(e)),
            None => (EndKind::Exited, None),
        };
        SessionEnd {
            kind,
            code: done.code,
            stderr: done.stderr,
            error,
            result: tracker.result,
            limit_reset: tracker.limit_reset,
        }
    }

    /// One git command on the checkout: on the host with the environment of `--setup` (the session can write git
    /// config that runs commands), or in a container of its own in docker mode.
    async fn save_git(&mut self, until: Instant, args: &[&str]) -> Result<String, String> {
        let deps = self.deps;
        // Repository hooks and a signing prompt must not stop the save.
        let git = ["git", "-c", "core.hooksPath=/dev/null"];
        let command: Vec<String> = git
            .iter()
            .chain(&["-c", "commit.gpgSign=false", "-c", "core.quotePath=false"])
            .chain(args)
            .map(|a| a.to_string())
            .collect();
        let timeout_ms = Some(until.saturating_duration_since(Instant::now()).as_millis() as u64);
        let res = if let Some(sb) = deps.sandbox.as_ref().filter(|_| self.docker()) {
            self.sandbox_n += 1;
            let mut run = self.sandbox_run(SandboxKind::Setup, self.sandbox_n, command);
            run.gh_token = self.ctx.gh_token.clone();
            let cmd = sb.build_run(&run);
            let docker_bin = &self.ctx.opts.docker_bin;
            let opts = ExecOptions {
                cwd: Some(self.wt.clone()),
                env: Some(cmd.env.clone()),
                timeout_ms,
                input: None,
            };
            let res = (deps.exec)(docker_bin.clone(), cmd.args.clone(), opts).await;
            // `--rm` removed it, unless the docker CLI was killed.
            if res.code.is_none() {
                remove_container(&deps.exec, docker_bin, &cmd.name, &deps.env).await;
            }
            res
        } else {
            let mut env = setup_env(&deps.env);
            env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
            let opts = ExecOptions {
                cwd: Some(self.wt.clone()),
                env: Some(env),
                timeout_ms,
                input: None,
            };
            (deps.exec)(command[0].clone(), command[1..].to_vec(), opts).await
        };
        if res.code == Some(0) {
            return Ok(res.stdout);
        }
        let why = tail(&self.redactor.redact_tail(or(&res.stderr, &res.stdout)), 3);
        Err(format!("git {} failed: {}", args[0], or(&why, "no output")))
    }

    /// Commits what the session left uncommitted and pushes the branch. Ok(None) = nothing to save, else what was
    /// saved.
    async fn save_work(&mut self) -> Result<Option<String>, String> {
        let until = Instant::now() + SAVE_TIMEOUT;
        let branch = self.branch.clone();
        let head = self
            .save_git(until, &["symbolic-ref", "--short", "HEAD"])
            .await
            .unwrap_or_default();
        // Another branch, or a rebase that is under way.
        if head.trim() != branch || branch == self.ctx.opts.base {
            return Err(format!("the checkout is not on `{branch}`"));
        }
        let status = ["status", "--porcelain", "-z", "--no-renames", "-uall"];
        let status = self.save_git(until, &status).await?;
        if status.len() >= MAX_OUTPUT {
            return Err("too many changed files".into());
        }
        let changed = || {
            status
                .split('\0')
                .filter(|e| e.len() > 3 && !e[..2].contains('D'))
                .map(|e| &e[3..])
        };
        // `git add` would record a nested repository as a bare commit id.
        if let Some(p) = changed().find(|p| p.ends_with('/')) {
            return Err(format!("`{p}` is a repository of its own"));
        }
        no_secrets(changed())?;
        if !status.is_empty() {
            self.save_git(until, &["add", "-A"]).await?;
            let msg = format!(
                "wip: unfinished work of an awm worker run [awm:{}]",
                self.task.id
            );
            self.save_git(until, &["commit", "--quiet", "-m", &msg])
                .await?;
        }
        let new = ["HEAD", "--not", "--remotes=origin"];
        let count = self
            .save_git(until, &[&["rev-list", "--count"], &new[..]].concat())
            .await?;
        let count = count.trim();
        if count == "0" {
            return Ok(None);
        }
        // The session's own commits too: nobody looked at them yet. `-c`: also what only a merge commit has.
        let log = ["log", "--format=", "--no-renames", "-c"];
        let files = self
            .save_git(until, &[&log[..], &["--name-only", "-z"], &new].concat())
            .await?;
        if files.len() >= MAX_OUTPUT {
            return Err("too many changed files".into());
        }
        no_secrets(files.split('\0').map(|p| p.trim_start_matches('\n')))?;
        let patch = [
            "-p",
            "-U0",
            "--text",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
        ];
        let prefix = ["--src-prefix=", "--dst-prefix="];
        let diff = self
            .save_git(until, &[&log[..], &patch, &prefix, &new].concat())
            .await?;
        let messages = self
            .save_git(until, &[&["log", "--format=%B"], &new[..]].concat())
            .await?;
        if diff.len().max(messages.len()) >= MAX_OUTPUT {
            return Err("the change is too large to check for credentials".into());
        }
        if is_unsafe(&messages, &self.redactor) {
            return Err("possible credentials in a commit message".into());
        }
        let found = unsafe_files(&diff, &self.redactor);
        if !found.is_empty() {
            return Err(format!(
                "possible credentials, or content that cannot be checked, in `{}`",
                found.join("`, `")
            ));
        }
        let spec = format!("HEAD:refs/heads/{branch}");
        self.save_git(until, &["push", "--quiet", "origin", &spec])
            .await?;
        let wip = if status.is_empty() {
            ""
        } else {
            ", the last one with the uncommitted changes"
        };
        Ok(Some(format!(
            "Unfinished work: {count} commit(s){wip} pushed to `{branch}`; the next run continues from there."
        )))
    }

    /// Moves the checkout with the unsaved work to where the next run looks for it (one that was kept before stays
    /// where it is); what to tell the human.
    async fn keep_work(&mut self, why: &str) -> String {
        let root = &self.ctx.opts.root;
        let dest = if self.leftover == Leftover::Kept {
            self.wt.clone()
        } else {
            kept_path(root, &self.task.id, &self.run_id)
        };
        let moved = self.deps.git.keep_dir(&self.wt, &dest, self.docker()).await;
        let (at, hint) = match moved {
            Ok(()) if self.docker() => (
                dest,
                "the next run does not have it and leaves the directory alone",
            ),
            Ok(()) => (dest, "the next run on this machine continues in it"),
            Err(e) => {
                self.log(&format!("cannot move {}: {}", self.wt_str(), e.message));
                let hint = "it could not be moved away: the next run of this task replaces it";
                (self.wt.clone(), hint)
            }
        };
        self.log(&format!("unfinished work kept in {}: {why}", at.display()));
        format!(
            "**Unfinished work not saved**: {}. It is kept in `{}`; {hint}.",
            clip_to(why, 500),
            at.display()
        )
    }

    /// 5. Finish the run and hand the task back (or keep it in review).
    async fn finish(
        &mut self,
        outcome: WorkerOutcome,
        error: Option<String>,
        sleep_until: Option<i64>,
    ) -> RunTaskResult {
        let ctx = self.ctx;
        let deps = self.deps;
        let opts = &ctx.opts;
        let error = error.map(|e| self.redactor.redact(&e));
        let escalate = is_counted(outcome) && self.attempt >= opts.max_attempts;
        let mut patch = UpdateWorkerRunInput {
            outcome: Some(outcome),
            ..empty_patch()
        };
        if outcome == WorkerOutcome::InReview {
            patch.phase = Some(WorkerPhase::Review);
        }
        // Only when a session ran in this run; a killed session (timeout/interrupted/stopped) has no meaningful code.
        if let Some(end) = &self.last_end {
            patch.exit_code = Some(if end.kind == EndKind::Exited {
                end.code.map(i64::from)
            } else {
                None
            });
        }
        if let Some(e) = &error {
            patch.error = Some(clip(e));
        }
        patch.pr_url = self.pr_url.clone();
        if escalate {
            patch.escalated = Some(true);
        }
        // Before the task is released: the next run looks for the branch on origin.
        let mut keep = escalate;
        let mut saved = None;
        if is_cut_short(outcome) && self.last_end.is_some() {
            saved = match self.save_work().await {
                Ok(s) => s,
                Err(why) => {
                    keep = true;
                    Some(self.keep_work(&why).await)
                }
            };
        } else if self.leftover == Leftover::Kept && outcome != WorkerOutcome::InReview {
            // It may be the only copy of the earlier run's work.
            keep = true;
            saved = Some(self.keep_work("the run did not finish it").await);
        }
        let o = enum_str(&outcome);
        self.patch_run(patch, &format!("finish ({o})")).await;

        let mut parts = vec![format!(
            "Worker {} attempt {}/{}: **{o}**.",
            self.slot.agent_name, self.attempt, opts.max_attempts
        )];
        if let Some(u) = &self.pr_url {
            parts.push(format!("PR: {u}"));
        }
        if let Some(e) = &error {
            parts.push(format!("Error: {}", clip_to(e, 500)));
        }
        parts.extend(saved);
        if !self.costs.is_empty() || self.turns != 0.0 {
            let cost = if self.costs.is_empty() {
                "n/a".into()
            } else {
                format!("${:.2}", self.cost_usd())
            };
            parts.push(format!("Cost: {cost}, turns: {}.", js_num(self.turns)));
        }
        if !self.session_id.is_empty() {
            parts.push(format!("Log: `{}`", self.log_path.to_string_lossy()));
        }
        self.note(&parts.join("\n")).await;

        let mut released = false;
        if outcome != WorkerOutcome::InReview {
            if escalate {
                self.escalate().await;
            }
            let note = self.release_note(outcome, error.as_deref(), escalate);
            match deps
                .api
                .release(&self.slot.agent_id, &self.task.id, &note)
                .await
            {
                Ok(()) => released = true,
                Err(e) => self.log(&format!("release failed: {e}")),
            }
        }
        if outcome == WorkerOutcome::Stopped {
            let ids = if released {
                vec![self.task.id.clone()]
            } else {
                vec![]
            };
            if let Err(e) = deps.api.stop_ack(&self.slot.agent_id, &ids).await {
                self.log(&format!("stop-ack failed: {e}"));
            }
        }
        if !keep {
            let removed = if self.docker() {
                deps.git.remove_clone(&opts.root, &self.wt).await
            } else {
                deps.git.remove_worktree(&opts.root, &self.wt).await
            };
            if let Err(e) = removed {
                self.log(&format!(
                    "cannot remove the worktree {}: {}",
                    self.wt_str(),
                    e.message
                ));
            }
        }
        if let (false, true, Some(sb)) = (escalate, self.docker(), &deps.sandbox) {
            sb.remove_dir(&self.sb_dir);
        }
        RunTaskResult {
            outcome,
            run_id: Some(self.run_id.clone()),
            pr_url: self.pr_url.clone(),
            error,
            exit_worker: outcome == WorkerOutcome::Stopped,
            sleep_until,
        }
    }

    fn release_note(&self, outcome: WorkerOutcome, error: Option<&str>, escalated: bool) -> String {
        let who = format!("awm worker {}", self.slot.agent_name);
        match outcome {
            WorkerOutcome::Interrupted => {
                format!("{who}: {}; requeued", error.unwrap_or("worker shut down"))
            }
            WorkerOutcome::Stopped => {
                let reason = (self.ctx.control)()
                    .and_then(|c| c.stop_reason)
                    .filter(|r| !r.is_empty())
                    .map(|r| format!(": {r}"))
                    .unwrap_or_default();
                format!("{who}: stopped from the board{reason}")
            }
            WorkerOutcome::UsageLimit => {
                format!("{who}: usage limit reached; requeued (not counted as an attempt)")
            }
            _ if escalated => format!(
                "{who}: escalated after {} attempts; blocked for a human",
                self.attempt
            ),
            _ => format!(
                "{who}: attempt {}/{} {}{}; requeued",
                self.attempt,
                self.ctx.opts.max_attempts,
                enum_str(&outcome),
                error
                    .filter(|e| !e.is_empty())
                    .map(|e| format!(": {}", clip_to(e, 300)))
                    .unwrap_or_default()
            ),
        }
    }

    /// The last allowed attempt failed: block the task, list the errors, keep the worktree.
    async fn escalate(&self) {
        let api = &self.deps.api;
        if let Err(e) = api
            .update_task(
                &self.slot.agent_id,
                &self.task.id,
                json!({"status": "blocked"}),
            )
            .await
        {
            self.log(&format!("cannot block the task: {e}"));
        }
        let runs: Vec<WorkerRun> = match api.runs_of(&self.task.id).await {
            Ok(runs) => runs
                .into_iter()
                .filter(|r| r.outcome.is_some_and(is_counted))
                .take(self.attempt.max(0) as usize)
                .collect(),
            Err(e) => {
                self.log(&format!("cannot read the runs: {e}"));
                vec![]
            }
        };
        let lines: Vec<String> = runs
            .iter()
            .rev()
            .map(|r| {
                format!(
                    "- attempt {} ({}): {}",
                    r.attempt,
                    r.outcome.as_ref().map(enum_str).unwrap_or_default(),
                    clip_to(
                        &self
                            .redactor
                            .redact(r.error.as_deref().unwrap_or("no error recorded")),
                        300
                    )
                )
            })
            .collect();
        let mut text = vec![format!(
            "**Escalated:** awm worker gave up after {} attempt{}; the task is blocked for a human.",
            self.attempt,
            if self.attempt == 1 { "" } else { "s" }
        )];
        if !lines.is_empty() {
            text.push(String::new());
            text.extend(lines);
        }
        text.push(String::new());
        text.push(format!(
            "Worktree of the last attempt kept for debugging: `{}` (branch `{}`).",
            self.wt_str(),
            self.branch
        ));
        self.note(&text.join("\n")).await;
    }
}

fn waited_outcome(w: Waited) -> WorkerOutcome {
    match w {
        Waited::Stopped => WorkerOutcome::Stopped,
        _ => WorkerOutcome::Interrupted,
    }
}

#[cfg(test)]
mod tests;
