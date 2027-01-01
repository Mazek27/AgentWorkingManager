//! The docker sandbox of `awm worker` (`--sandbox docker`, `worker/sandbox.ts`): builds the `docker run` command line
//! for one claude session or one `--setup` run, and manages the per-task sandbox directory. Only what runs
//! model-chosen commands moves into the container; the worker itself (board API, git, preflight) stays on the host.
//!
//! The task checkout is a `git clone --shared`, not a worktree: the container owns the clone's `.git`, reads the
//! repo's object database (alternates) read-only and has no write access to the host repo.
//!
//! Secrets never appear in argv: they are passed as `-e NAME` and their values live in the docker CLI's environment
//! (`SandboxCommand::env`). Only an allowlist reaches the container, never the whole host environment.

use super::git::{ExecFn, ExecOptions};
use super::preflight::{WorkerFs, installed_plugins_path};
use super::prompt::installed_plugin_dir;
use super::runner::{Sandbox, SandboxRun};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const SANDBOX_HOME: &str = "/home/awm";
pub const HOST_GATEWAY: &str = "host.docker.internal";
pub const SANDBOX_LABEL: &str = "awm.worker.task";
pub const PIDS_LIMIT: u32 = 4096;

/// The non-secret variables the runner sets for the session (values built by the runner; URLs are rewritten here).
pub const RUNNER_ENV_KEYS: [&str; 8] = [
    "AWM_AGENT_ID",
    "AWM_PROJECT_ID",
    "AWM_AGENT_NAME",
    "AWM_URL",
    "AWM_MCP_URL",
    "AWM_WORKER_RUN",
    "AWM_TASK_ID",
    "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS",
];

const PROXY_KEYS: [&str; 4] = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxCommand {
    /// Container name (`awm-worker-<taskId>-<attempt>-<n>`).
    pub name: String,
    /// Arguments for the docker binary (starting with `run`).
    pub args: Vec<String>,
    /// Environment of the docker CLI process: the host env plus the secret values named by `-e NAME`.
    pub env: HashMap<String, String>,
}

/// `Session` gets the runner and Claude credentials and the plugin; `Setup` only HOME, git, proxy and GH_TOKEN;
/// `Ahead` (a throwaway `git rev-list`) gets no secrets, no proxy, `--network none`, the worktree read-only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxKind {
    Session,
    Setup,
    Ahead,
}

/// Input of `build_docker_run` (`SandboxRunInput`; `opts` is flattened to the three fields the build reads).
#[derive(Debug, Clone)]
pub struct SandboxRunInput<'a> {
    pub sandbox_image: &'a str,
    pub sandbox_network: Option<&'a str>,
    pub sandbox_proxy: Option<&'a str>,
    pub task_id: &'a str,
    pub attempt: i64,
    /// Counter within the attempt (0 = the setup run, 1.. = claude sessions).
    pub n: u32,
    pub worktree: &'a Path,
    pub uid: u32,
    pub gid: u32,
    /// `$AWM_HOME/worker/sandbox/<taskId>` (see `sandbox_dir`).
    pub sandbox_dir: &'a Path,
    /// Env of the docker CLI process on the host (never copied wholesale into the container).
    pub host_env: &'a HashMap<String, String>,
    /// Session variables of the runner (`RUNNER_ENV_KEYS` and `AWM_TOKEN`); ignored for a setup run.
    pub runner_env: Option<&'a HashMap<String, String>>,
    pub gh_token: Option<&'a str>,
    /// The host repo's object database, mounted read-only at the same path for the clone's alternates.
    pub git_objects: &'a Path,
    /// Session only: the plugin dir, mounted read-only at the same path.
    pub plugin_dir: Option<&'a Path>,
    /// Command and arguments after the image name.
    pub command: Vec<String>,
    pub kind: SandboxKind,
}

pub fn container_name(task_id: &str, attempt: i64, n: u32) -> String {
    format!("awm-worker-{task_id}-{attempt}-{n}")
}

/// `$AWM_HOME/worker/sandbox/<taskId>` (AWM_HOME default `~/.awm`).
pub fn sandbox_dir(env: &HashMap<String, String>, homedir: &Path, task_id: &str) -> PathBuf {
    let base = match env.get("AWM_HOME").filter(|s| !s.is_empty()) {
        Some(h) => PathBuf::from(h),
        None => homedir.join(".awm"),
    };
    base.join("worker").join("sandbox").join(task_id)
}

/// A localhost / 127.0.0.1 / [::1] host in a URL becomes `host.docker.internal`; returns (url, rewritten).
pub fn rewrite_loopback_url(url: &str) -> (String, bool) {
    let Ok(mut u) = reqwest::Url::parse(url) else {
        return (url.to_string(), false);
    };
    if !matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        return (url.to_string(), false);
    }
    if u.set_host(Some(HOST_GATEWAY)).is_err() {
        return (url.to_string(), false);
    }
    let out = u.to_string();
    // The serializer adds a trailing slash to a bare origin; keep the caller's spelling.
    if url.ends_with('/') || u.path() != "/" {
        (out, true)
    } else {
        (out.strip_suffix('/').unwrap_or(&out).to_string(), true)
    }
}

/// `GIT_CONFIG_COUNT/KEY_n/VALUE_n`: HTTPS credentials through `gh`, ssh remotes of GitHub rewritten to https.
pub fn git_config_env() -> Vec<(String, String)> {
    let entries = [
        (
            "credential.https://github.com.helper",
            "!gh auth git-credential",
        ),
        ("url.https://github.com/.insteadOf", "git@github.com:"),
        ("url.https://github.com/.insteadOf", "ssh://git@github.com/"),
    ];
    let mut env = vec![("GIT_CONFIG_COUNT".to_string(), entries.len().to_string())];
    for (i, (k, v)) in entries.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{i}"), k.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{i}"), v.to_string()));
    }
    env
}

/// Builds the `docker run` command line and the docker CLI environment. Pure.
pub fn build_docker_run(input: &SandboxRunInput) -> SandboxCommand {
    let name = container_name(input.task_id, input.attempt, input.n);
    let mut args: Vec<String> = [
        "run",
        "--rm",
        "--init",
        "--name",
        &name,
        "--label",
        &format!("{SANDBOX_LABEL}={}", input.task_id),
        "--user",
        &format!("{}:{}", input.uid, input.gid),
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        &PIDS_LIMIT.to_string(),
    ]
    .map(String::from)
    .to_vec();
    let network = input.sandbox_network.filter(|s| !s.is_empty());
    if input.kind == SandboxKind::Ahead {
        args.extend(["--network".into(), "none".into()]);
    } else if let Some(net) = network {
        args.extend(["--network".into(), net.to_string()]);
    }

    // Container environment: literals (non-secret, in insertion order) and `-e NAME` (secret; value in the CLI env).
    let mut literal: Vec<(String, String)> = vec![("HOME".into(), SANDBOX_HOME.into())];
    let mut cli_env = input.host_env.clone();
    let mut secret_names: Vec<String> = Vec::new();
    let mut secret = |key: &str, value: Option<&str>| {
        if let Some(v) = value.filter(|v| !v.is_empty()) {
            cli_env.insert(key.to_string(), v.to_string());
            secret_names.push(key.to_string());
        }
    };
    let mut gateway = false;
    if input.kind == SandboxKind::Session {
        let empty = HashMap::new();
        let runner_env = input.runner_env.unwrap_or(&empty);
        for key in RUNNER_ENV_KEYS {
            let Some(value) = runner_env.get(key) else {
                continue;
            };
            let mut value = value.clone();
            if key == "AWM_URL" || key == "AWM_MCP_URL" {
                let (url, rewritten) = rewrite_loopback_url(&value);
                value = url;
                gateway |= rewritten;
            }
            literal.push((key.to_string(), value));
        }
        secret("AWM_TOKEN", runner_env.get("AWM_TOKEN").map(String::as_str));
        for k in ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] {
            secret(k, input.host_env.get(k).map(String::as_str));
        }
    }
    if input.kind != SandboxKind::Ahead {
        secret("GH_TOKEN", input.gh_token);
        literal.extend(git_config_env());
    }
    if let Some(proxy) = input
        .sandbox_proxy
        .filter(|s| !s.is_empty() && input.kind != SandboxKind::Ahead)
    {
        for key in PROXY_KEYS {
            secret(key, Some(proxy));
        }
        for k in ["NO_PROXY", "no_proxy"] {
            literal.push((k.into(), "localhost,127.0.0.1".into()));
        }
        literal.push(("NODE_USE_ENV_PROXY".into(), "1".into()));
    }
    if gateway {
        args.extend(["--add-host".into(), format!("{HOST_GATEWAY}:host-gateway")]);
    }

    let mut mount = |src: &str, dst: &str, ro: bool| {
        args.push("-v".into());
        args.push(format!("{src}:{dst}{}", if ro { ":ro" } else { "" }));
    };
    let wt = input.worktree.display().to_string();
    let objects = input.git_objects.display().to_string();
    mount(&wt, &wt, input.kind == SandboxKind::Ahead);
    // The clone borrows its objects through alternates; the container can read them but never write to the host repo.
    mount(&objects, &objects, true);
    if input.kind != SandboxKind::Ahead {
        mount(
            &input.sandbox_dir.join("home").display().to_string(),
            SANDBOX_HOME,
            false,
        );
    }
    if let (SandboxKind::Session, Some(p)) = (input.kind, input.plugin_dir) {
        let p = p.display().to_string();
        mount(&p, &p, true);
    }
    args.extend(["-w".into(), wt]);
    for (k, v) in literal {
        args.extend(["-e".into(), format!("{k}={v}")]);
    }
    for k in secret_names {
        args.extend(["-e".into(), k]);
    }
    args.push(input.sandbox_image.to_string());
    args.extend(input.command.iter().cloned());
    SandboxCommand {
        name,
        args,
        env: cli_env,
    }
}

/// Creates the per-task sandbox dir with the container's HOME.
pub fn prepare_sandbox_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir.join("home"))
}

/// Removes the per-task sandbox dir (best effort: a leftover dir is harmless).
pub fn remove_sandbox_dir(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

/// The AWM plugin dir: `--plugin-dir`, else the installed `awm@awm` path; None when neither resolves.
pub fn resolve_plugin_dir(
    plugin_dir: Option<&Path>,
    fs: &dyn WorkerFs,
    env: &HashMap<String, String>,
    homedir: &Path,
) -> Option<PathBuf> {
    if let Some(p) = plugin_dir {
        return Some(p.to_path_buf());
    }
    installed_plugin_dir(
        fs.read_text(&installed_plugins_path(env, homedir))
            .as_deref(),
    )
    .map(PathBuf::from)
}

/// `GH_TOKEN` / `GITHUB_TOKEN`, else `gh auth token` on the host; None when there is none.
pub async fn resolve_gh_token(
    env: &HashMap<String, String>,
    exec: &ExecFn,
    gh_bin: &str,
) -> Option<String> {
    for k in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Some(t) = env.get(k).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    let res = exec(
        gh_bin.to_string(),
        vec!["auth".into(), "token".into()],
        ExecOptions {
            timeout_ms: Some(30_000),
            ..Default::default()
        },
    )
    .await;
    let token = if res.code == Some(0) {
        res.stdout.trim().to_string()
    } else {
        String::new()
    };
    (!token.is_empty()).then_some(token)
}

/// uid / gid the container runs as (the runner may override them, as Node's `deps.ids`).
pub fn sandbox_ids() -> (u32, u32) {
    // shortcut: owner of /proc/self = this process' effective ids (Linux only; 1000:1000 elsewhere, as Node without
    // getuid); add libc if the worker must run the docker sandbox on macOS.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(m) = std::fs::metadata("/proc/self") {
            return (m.uid(), m.gid());
        }
    }
    (1000, 1000)
}

/// The runner's [`Sandbox`] seam over this module: the options and host environment `buildDockerRun` reads.
pub struct DockerSandbox {
    pub image: String,
    pub network: Option<String>,
    pub proxy: Option<String>,
    pub plugin_dir: Option<PathBuf>,
    pub env: HashMap<String, String>,
    pub homedir: PathBuf,
    pub fs: std::sync::Arc<dyn WorkerFs + Send + Sync>,
}

impl Sandbox for DockerSandbox {
    fn dir(&self, task_id: &str) -> PathBuf {
        sandbox_dir(&self.env, &self.homedir, task_id)
    }
    fn prepare_dir(&self, dir: &Path) -> std::io::Result<()> {
        prepare_sandbox_dir(dir)
    }
    fn remove_dir(&self, dir: &Path) {
        remove_sandbox_dir(dir);
    }
    fn build_run(&self, i: &SandboxRun) -> SandboxCommand {
        let (uid, gid) = sandbox_ids();
        build_docker_run(&SandboxRunInput {
            sandbox_image: &self.image,
            sandbox_network: self.network.as_deref(),
            sandbox_proxy: self.proxy.as_deref(),
            task_id: &i.task_id,
            attempt: i.attempt,
            n: i.n,
            worktree: &i.worktree,
            uid,
            gid,
            sandbox_dir: &i.sandbox_dir,
            host_env: &self.env,
            runner_env: i.runner_env.as_ref(),
            gh_token: i.gh_token.as_deref(),
            git_objects: &i.git_objects,
            plugin_dir: i.plugin_dir.as_deref(),
            command: i.command.clone(),
            kind: i.kind,
        })
    }
    fn resolve_plugin_dir(&self) -> Option<PathBuf> {
        resolve_plugin_dir(
            self.plugin_dir.as_deref(),
            &*self.fs,
            &self.env,
            &self.homedir,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::git::ExecResult;
    use super::*;
    use std::sync::{Arc, Mutex};

    const ROOT: &str = "/repo";
    const WT: &str = "/repo/.claude/worktrees/awm-worker-T1";
    const SB: &str = "/awmhome/worker/sandbox/T1";

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    struct Fixture {
        host_env: HashMap<String, String>,
        runner_env: HashMap<String, String>,
        objects: PathBuf,
    }

    fn fixture() -> Fixture {
        Fixture {
            host_env: map(&[
                ("PATH", "/bin"),
                ("HOME", "/home/u"),
                ("ANTHROPIC_API_KEY", "sk-ant-secret"),
                ("CLAUDE_CODE_OAUTH_TOKEN", "oauth-secret"),
                ("UNRELATED", "leak"),
            ]),
            runner_env: map(&[
                ("AWM_AGENT_ID", "A1"),
                ("AWM_PROJECT_ID", "P1"),
                ("AWM_AGENT_NAME", "worker-box-1"),
                ("AWM_URL", "http://awm.test"),
                ("AWM_MCP_URL", "http://awm.test/mcp"),
                ("AWM_WORKER_RUN", "R1"),
                ("AWM_TASK_ID", "T1"),
                ("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "0"),
                ("AWM_TOKEN", "awm-token-secret"),
            ]),
            objects: PathBuf::from(format!("{ROOT}/.git/objects")),
        }
    }

    fn input(f: &Fixture) -> SandboxRunInput<'_> {
        SandboxRunInput {
            sandbox_image: "awm-worker:local",
            sandbox_network: None,
            sandbox_proxy: None,
            task_id: "T1",
            attempt: 2,
            n: 3,
            worktree: Path::new(WT),
            uid: 1000,
            gid: 100,
            sandbox_dir: Path::new(SB),
            host_env: &f.host_env,
            runner_env: Some(&f.runner_env),
            gh_token: Some("ghp_secret"),
            git_objects: &f.objects,
            plugin_dir: Some(Path::new("/plugins/awm")),
            command: vec!["claude".into(), "-p".into(), "hello".into()],
            kind: SandboxKind::Session,
        }
    }

    fn after(args: &[String], flag: &str) -> Vec<String> {
        args.windows(2)
            .filter(|w| w[0] == flag)
            .map(|w| w[1].clone())
            .collect()
    }
    fn env_args(args: &[String]) -> Vec<String> {
        after(args, "-e")
    }
    fn has_seq(args: &[String], seq: &[&str]) -> bool {
        args.windows(seq.len()).any(|w| w == seq)
    }
    fn idx(args: &[String], s: &str) -> usize {
        args.iter().position(|a| a == s).unwrap()
    }

    #[test]
    fn names_the_container_and_sets_labels_user_and_hardening() {
        let f = fixture();
        let SandboxCommand { name, args, .. } = build_docker_run(&input(&f));
        assert_eq!(name, "awm-worker-T1-2-3");
        assert_eq!(container_name("T1", 2, 3), name);
        assert_eq!(args[..5], ["run", "--rm", "--init", "--name", &name]);
        for pair in [
            ["--label", "awm.worker.task=T1"],
            ["--user", "1000:100"],
            ["--cap-drop", "ALL"],
            ["--security-opt", "no-new-privileges"],
            ["--pids-limit", "4096"],
        ] {
            assert!(has_seq(&args, &pair), "{pair:?}");
        }
    }

    #[test]
    fn mounts_worktree_objects_home_and_plugin_at_identical_paths() {
        let f = fixture();
        let args = build_docker_run(&input(&f)).args;
        assert_eq!(
            after(&args, "-v"),
            [
                format!("{WT}:{WT}"),
                format!("{ROOT}/.git/objects:{ROOT}/.git/objects:ro"),
                format!("{SB}/home:/home/awm"),
                "/plugins/awm:/plugins/awm:ro".to_string(),
            ]
        );
        assert_eq!(args[idx(&args, "-w") + 1], WT);
        assert!(env_args(&args).contains(&"HOME=/home/awm".to_string()));
    }

    #[test]
    fn ends_with_the_image_and_the_command() {
        let f = fixture();
        let args = build_docker_run(&input(&f)).args;
        assert_eq!(
            args[args.len() - 4..],
            ["awm-worker:local", "claude", "-p", "hello"]
        );
    }

    #[test]
    fn keeps_secret_values_out_of_argv() {
        let f = fixture();
        let SandboxCommand { args, env, .. } = build_docker_run(&input(&f));
        let text = args.join("\n");
        for s in [
            "sk-ant-secret",
            "oauth-secret",
            "awm-token-secret",
            "ghp_secret",
            "leak",
        ] {
            assert!(!text.contains(s), "{s} in argv");
        }
        let names = env_args(&args);
        for n in [
            "AWM_TOKEN",
            "ANTHROPIC_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "GH_TOKEN",
        ] {
            assert!(names.contains(&n.to_string()), "{n}");
        }
        for (k, v) in [
            ("AWM_TOKEN", "awm-token-secret"),
            ("ANTHROPIC_API_KEY", "sk-ant-secret"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "oauth-secret"),
            ("GH_TOKEN", "ghp_secret"),
            ("PATH", "/bin"),
        ] {
            assert_eq!(env.get(k).map(String::as_str), Some(v));
        }
        assert!(
            !names
                .iter()
                .any(|n| n.starts_with("UNRELATED") || n == "PATH")
        );
        for n in [
            "AWM_AGENT_ID=A1",
            "AWM_PROJECT_ID=P1",
            "AWM_WORKER_RUN=R1",
            "AWM_TASK_ID=T1",
            "AWM_URL=http://awm.test",
            "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
        ] {
            assert!(names.contains(&n.to_string()), "{n}");
        }
    }

    #[test]
    fn skips_credentials_that_are_not_set() {
        let f = fixture();
        let host = map(&[("PATH", "/bin")]);
        let runner = HashMap::new();
        let args = build_docker_run(&SandboxRunInput {
            host_env: &host,
            gh_token: None,
            runner_env: Some(&runner),
            ..input(&f)
        })
        .args;
        let names = env_args(&args);
        for n in ["ANTHROPIC_API_KEY", "GH_TOKEN", "AWM_TOKEN"] {
            assert!(!names.contains(&n.to_string()), "{n}");
        }
    }

    #[test]
    fn passes_git_config_as_env() {
        let f = fixture();
        let names = env_args(&build_docker_run(&input(&f)).args);
        for n in [
            "GIT_CONFIG_COUNT=3",
            "GIT_CONFIG_KEY_0=credential.https://github.com.helper",
            "GIT_CONFIG_VALUE_0=!gh auth git-credential",
            "GIT_CONFIG_VALUE_1=git@github.com:",
            "GIT_CONFIG_VALUE_2=ssh://git@github.com/",
        ] {
            assert!(names.contains(&n.to_string()), "{n}");
        }
        assert_eq!(git_config_env()[0], ("GIT_CONFIG_COUNT".into(), "3".into()));
    }

    #[test]
    fn rewrites_a_loopback_board_url_and_adds_the_host_entry() {
        let f = fixture();
        let runner = map(&[
            ("AWM_URL", "http://localhost:4000"),
            ("AWM_MCP_URL", "http://127.0.0.1:4000/mcp"),
        ]);
        let args = build_docker_run(&SandboxRunInput {
            runner_env: Some(&runner),
            ..input(&f)
        })
        .args;
        let names = env_args(&args);
        assert!(names.contains(&"AWM_URL=http://host.docker.internal:4000".to_string()));
        assert!(names.contains(&"AWM_MCP_URL=http://host.docker.internal:4000/mcp".to_string()));
        assert!(has_seq(
            &args,
            &["--add-host", "host.docker.internal:host-gateway"]
        ));
    }

    #[test]
    fn leaves_a_lan_board_url_alone() {
        let f = fixture();
        let runner = map(&[("AWM_URL", "http://192.168.1.20:4000")]);
        let args = build_docker_run(&SandboxRunInput {
            runner_env: Some(&runner),
            ..input(&f)
        })
        .args;
        assert!(!args.contains(&"--add-host".to_string()));
        assert!(env_args(&args).contains(&"AWM_URL=http://192.168.1.20:4000".to_string()));
    }

    #[test]
    fn adds_network_and_proxy_env_when_set() {
        let f = fixture();
        let SandboxCommand { args, env, .. } = build_docker_run(&SandboxRunInput {
            sandbox_image: "img",
            sandbox_network: Some("awm-sandbox"),
            sandbox_proxy: Some("http://awm-worker-egress:8888"),
            ..input(&f)
        });
        assert_eq!(args[idx(&args, "--network") + 1], "awm-sandbox");
        let names = env_args(&args);
        for n in PROXY_KEYS {
            assert!(names.contains(&n.to_string()), "{n}");
            assert_eq!(env[n], "http://awm-worker-egress:8888");
        }
        assert!(names.contains(&"NO_PROXY=localhost,127.0.0.1".to_string()));
        assert!(names.contains(&"NODE_USE_ENV_PROXY=1".to_string()));
        assert!(!args.join("\n").contains("awm-worker-egress:8888"));
    }

    #[test]
    fn has_no_proxy_env_or_network_by_default() {
        let f = fixture();
        let args = build_docker_run(&input(&f)).args;
        assert!(!args.contains(&"--network".to_string()));
        assert!(
            !env_args(&args)
                .iter()
                .any(|n| n.to_lowercase().contains("proxy"))
        );
    }

    #[test]
    fn ahead_check_has_no_network_secrets_proxy_or_plugin() {
        let f = fixture();
        let SandboxCommand { args, name, .. } = build_docker_run(&SandboxRunInput {
            kind: SandboxKind::Ahead,
            n: 4,
            command: ["git", "rev-list", "--count", "origin/main..HEAD"]
                .map(String::from)
                .to_vec(),
            sandbox_network: Some("awm-sandbox"),
            sandbox_proxy: Some("http://p:1"),
            ..input(&f)
        });
        assert_eq!(name, "awm-worker-T1-2-4");
        assert_eq!(args[idx(&args, "--network") + 1], "none");
        assert_eq!(args.iter().filter(|a| *a == "--network").count(), 1);
        assert_eq!(
            after(&args, "-v"),
            [
                format!("{WT}:{WT}:ro"),
                format!("{ROOT}/.git/objects:{ROOT}/.git/objects:ro"),
            ]
        );
        assert_eq!(env_args(&args), ["HOME=/home/awm"]);
        assert_eq!(
            args[args.len() - 5..],
            [
                "awm-worker:local",
                "git",
                "rev-list",
                "--count",
                "origin/main..HEAD"
            ]
        );
        let text = args.join("\n");
        assert!(!text.contains("secret") && !text.contains("http://p:1"));
    }

    #[test]
    fn setup_gets_home_git_and_gh_token_only() {
        let f = fixture();
        let SandboxCommand { args, env, .. } = build_docker_run(&SandboxRunInput {
            kind: SandboxKind::Setup,
            n: 0,
            command: ["sh", "-c", "pnpm install"].map(String::from).to_vec(),
            ..input(&f)
        });
        assert_eq!(
            args[args.len() - 4..],
            ["awm-worker:local", "sh", "-c", "pnpm install"]
        );
        let names = env_args(&args);
        assert!(names.contains(&"GH_TOKEN".to_string()));
        assert!(!names.contains(&"ANTHROPIC_API_KEY".to_string()));
        assert!(!names.iter().any(|n| n.starts_with("AWM_")));
        assert!(!args.iter().any(|a| a.contains("/plugins/awm")));
        assert!(!args.join("\n").contains("secret"));
        assert_eq!(env["GH_TOKEN"], "ghp_secret");
        assert!(args.contains(&"awm-worker-T1-2-0".to_string()));
    }

    #[test]
    fn full_session_argv_matches_node_order() {
        let host = map(&[("ANTHROPIC_API_KEY", "k")]);
        let runner = map(&[
            ("AWM_AGENT_ID", "A1"),
            ("AWM_URL", "http://localhost:4000"),
            ("AWM_TOKEN", "t"),
        ]);
        let args = build_docker_run(&SandboxRunInput {
            sandbox_image: "img",
            sandbox_network: Some("net"),
            sandbox_proxy: Some("http://p:1"),
            task_id: "T1",
            attempt: 2,
            n: 3,
            worktree: Path::new("/wt"),
            uid: 1000,
            gid: 100,
            sandbox_dir: Path::new("/sb"),
            host_env: &host,
            runner_env: Some(&runner),
            gh_token: Some("g"),
            git_objects: Path::new("/repo/.git/objects"),
            plugin_dir: Some(Path::new("/pl")),
            command: vec!["claude".into(), "-p".into()],
            kind: SandboxKind::Session,
        })
        .args;
        let expected = "run --rm --init --name awm-worker-T1-2-3 --label awm.worker.task=T1 --user 1000:100 \
            --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --network net \
            --add-host host.docker.internal:host-gateway -v /wt:/wt -v /repo/.git/objects:/repo/.git/objects:ro \
            -v /sb/home:/home/awm -v /pl:/pl:ro -w /wt -e HOME=/home/awm -e AWM_AGENT_ID=A1 \
            -e AWM_URL=http://host.docker.internal:4000 -e GIT_CONFIG_COUNT=3 \
            -e GIT_CONFIG_KEY_0=credential.https://github.com.helper -e GIT_CONFIG_VALUE_0=!gh|auth|git-credential \
            -e GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf -e GIT_CONFIG_VALUE_1=git@github.com: \
            -e GIT_CONFIG_KEY_2=url.https://github.com/.insteadOf -e GIT_CONFIG_VALUE_2=ssh://git@github.com/ \
            -e NO_PROXY=localhost,127.0.0.1 -e no_proxy=localhost,127.0.0.1 -e NODE_USE_ENV_PROXY=1 \
            -e AWM_TOKEN -e ANTHROPIC_API_KEY -e GH_TOKEN -e HTTP_PROXY -e HTTPS_PROXY -e http_proxy \
            -e https_proxy img claude -p";
        let expected: Vec<String> = expected
            .split_whitespace()
            .map(|a| a.replace('|', " "))
            .collect();
        assert_eq!(args, expected);
    }

    #[test]
    fn rewrite_loopback_url_rewrites_loopback_hosts_keeping_path_and_port() {
        let r = |u: &str| rewrite_loopback_url(u);
        assert_eq!(
            r("http://localhost:4000"),
            ("http://host.docker.internal:4000".into(), true)
        );
        assert_eq!(
            r("http://127.0.0.1:4000/mcp"),
            ("http://host.docker.internal:4000/mcp".into(), true)
        );
        assert_eq!(
            r("http://[::1]:4000/"),
            ("http://host.docker.internal:4000/".into(), true)
        );
        assert_eq!(
            r("http://awm.test:4000"),
            ("http://awm.test:4000".into(), false)
        );
        assert_eq!(r("not a url"), ("not a url".into(), false));
    }

    #[test]
    fn sandbox_dir_lives_under_awm_home_default_dot_awm() {
        assert_eq!(
            sandbox_dir(&map(&[("AWM_HOME", "/h")]), Path::new("/u"), "T1"),
            PathBuf::from("/h/worker/sandbox/T1")
        );
        assert_eq!(
            sandbox_dir(&HashMap::new(), Path::new("/u"), "T1"),
            PathBuf::from("/u/.awm/worker/sandbox/T1")
        );
    }

    #[test]
    fn prepare_creates_home_and_remove_deletes_the_dir() {
        let tmp = std::env::temp_dir().join(format!("awm-sandbox-{}", std::process::id()));
        let dir = tmp.join("sb");
        prepare_sandbox_dir(&dir).unwrap();
        assert!(dir.join("home").exists());
        remove_sandbox_dir(&dir);
        assert!(!dir.exists());
        remove_sandbox_dir(&tmp);
    }

    type Calls = Arc<Mutex<Vec<(String, Vec<String>)>>>;
    fn fake_exec(code: Option<i32>, stdout: &str) -> (ExecFn, Calls) {
        let calls: Calls = Arc::default();
        let c = calls.clone();
        let stdout = stdout.to_string();
        let exec: ExecFn = Arc::new(move |cmd, args, _| {
            c.lock().unwrap().push((cmd, args));
            let stdout = stdout.clone();
            Box::pin(async move {
                ExecResult {
                    code,
                    stdout,
                    stderr: String::new(),
                }
            })
        });
        (exec, calls)
    }

    #[tokio::test]
    async fn resolve_gh_token_env_then_gh_auth_token() {
        let (exec, calls) = fake_exec(Some(0), "from-gh\n");
        assert_eq!(
            resolve_gh_token(&map(&[("GH_TOKEN", " a ")]), &exec, "gh")
                .await
                .as_deref(),
            Some("a")
        );
        assert_eq!(
            resolve_gh_token(&map(&[("GITHUB_TOKEN", "b")]), &exec, "gh")
                .await
                .as_deref(),
            Some("b")
        );
        assert!(calls.lock().unwrap().is_empty());
        assert_eq!(
            resolve_gh_token(&HashMap::new(), &exec, "gh")
                .await
                .as_deref(),
            Some("from-gh")
        );
        assert_eq!(
            calls.lock().unwrap()[0],
            ("gh".into(), vec!["auth".into(), "token".into()])
        );
        let (failing, _) = fake_exec(Some(1), "");
        assert_eq!(
            resolve_gh_token(&HashMap::new(), &failing, "gh").await,
            None
        );
    }

    struct FakeFs(Option<String>);
    impl WorkerFs for FakeFs {
        fn exists(&self, _: &Path) -> bool {
            true
        }
        fn read_text(&self, _: &Path) -> Option<String> {
            self.0.clone()
        }
    }

    #[test]
    fn resolve_plugin_dir_flag_else_registry_install_path() {
        let registry = FakeFs(Some(
            r#"{"plugins":{"awm@awm":[{"installPath":"/inst/awm"}]}}"#.into(),
        ));
        let env = HashMap::new();
        let home = Path::new("/u");
        assert_eq!(
            resolve_plugin_dir(Some(Path::new("/x")), &registry, &env, home),
            Some(PathBuf::from("/x"))
        );
        assert_eq!(
            resolve_plugin_dir(None, &registry, &env, home),
            Some(PathBuf::from("/inst/awm"))
        );
        assert_eq!(resolve_plugin_dir(None, &FakeFs(None), &env, home), None);
    }

    #[test]
    fn docker_sandbox_builds_the_run_from_its_options() {
        struct NoFs;
        impl WorkerFs for NoFs {
            fn exists(&self, _: &Path) -> bool {
                false
            }
            fn read_text(&self, _: &Path) -> Option<String> {
                None
            }
        }
        let sb = DockerSandbox {
            image: "img:1".into(),
            network: Some("net".into()),
            proxy: None,
            plugin_dir: Some(PathBuf::from("/plugins/awm")),
            env: HashMap::from([("AWM_HOME".to_string(), "/awm".to_string())]),
            homedir: PathBuf::from("/home/u"),
            fs: std::sync::Arc::new(NoFs),
        };
        assert_eq!(sb.dir("T1"), PathBuf::from("/awm/worker/sandbox/T1"));
        assert_eq!(sb.resolve_plugin_dir(), Some(PathBuf::from("/plugins/awm")));
        let cmd = sb.build_run(&SandboxRun {
            kind: SandboxKind::Setup,
            task_id: "T1".into(),
            attempt: 2,
            n: 0,
            worktree: PathBuf::from("/wt"),
            sandbox_dir: sb.dir("T1"),
            git_objects: PathBuf::from("/repo/.git/objects"),
            runner_env: None,
            gh_token: None,
            plugin_dir: None,
            command: vec!["sh".into(), "-c".into(), "true".into()],
        });
        assert_eq!(cmd.name, container_name("T1", 2, 0));
        assert_eq!(cmd.args[0], "run");
        assert!(cmd.args.windows(2).any(|w| w == ["--network", "net"]));
        assert_eq!(
            &cmd.args[cmd.args.len() - 4..],
            ["img:1", "sh", "-c", "true"]
        );
    }
}
