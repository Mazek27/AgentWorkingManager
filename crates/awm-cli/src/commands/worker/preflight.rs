//! Checks before `awm worker` registers anything (`worker/preflight.ts`, plan.md §3 "Preflight"). Each failure is a
//! usage error (exit 2) whose message says what to do. The server checks come first and stop at the first failure
//! (the later ones need the project); the local checks (git, claude, plugin, gh) are collected into one message.

use super::api::{WorkerApi, http_status};
use super::child_env::session_env;
use super::git::{ExecFn, ExecOptions, WorkerGit};
use super::sandbox::{resolve_gh_token, rewrite_loopback_url};
use super::types::WorkerOptions;
use crate::client::{CliContext, CliError};
use crate::resolve::pick_project;
use awm_shared::model_a::LabelWithCount;
use awm_shared::model_b::ProjectWithCounts;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub struct PreflightResult {
    pub project: ProjectWithCounts,
    pub label: LabelWithCount,
    /// The review gate was off and `--set-review-gate` turned it on.
    #[allow(dead_code)] // reported through the log; read by tests
    pub review_gate_set: bool,
    /// Docker sandbox: the GitHub token resolved on the host (injected as GH_TOKEN); None = none / no sandbox.
    pub gh_token: Option<String>,
    /// Docker sandbox: the repo's object database (`<git common dir>/objects`), mounted read-only; None = no sandbox.
    pub git_objects: Option<PathBuf>,
}

/// File reads for the preflight (plugin registry, plugin dir).
pub trait WorkerFs {
    fn exists(&self, p: &Path) -> bool;
    fn read_text(&self, p: &Path) -> Option<String>;
}

pub struct RealFs;

impl WorkerFs for RealFs {
    fn exists(&self, p: &Path) -> bool {
        p.exists()
    }
    fn read_text(&self, p: &Path) -> Option<String> {
        std::fs::read_to_string(p).ok()
    }
}

/// What the preflight touches outside its own logic (the relevant part of `WorkerDeps`). `ctx.env` is the
/// environment, `ctx.home_dir` the home directory.
pub struct PreflightDeps<'a, G: WorkerGit> {
    pub api: &'a WorkerApi,
    pub git: &'a G,
    pub exec: &'a ExecFn,
    pub fs: &'a dyn WorkerFs,
    pub ctx: &'a CliContext,
    pub log: &'a dyn Fn(&str),
}

fn fail<T>(message: String) -> Result<T, CliError> {
    Err(CliError::usage(message))
}

/// Claude Code's configuration directory (`$CLAUDE_CONFIG_DIR` or `~/.claude`).
fn claude_config_dir(env: &HashMap<String, String>, homedir: &Path) -> PathBuf {
    match env
        .get("CLAUDE_CONFIG_DIR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        Some(d) => PathBuf::from(d),
        None => homedir.join(".claude"),
    }
}

/// Path of Claude Code's plugin registry.
pub fn installed_plugins_path(env: &HashMap<String, String>, homedir: &Path) -> PathBuf {
    claude_config_dir(env, homedir)
        .join("plugins")
        .join("installed_plugins.json")
}

/// A board address without `/mcp`, in one spelling for all loopback hosts.
fn board_of(url: &str) -> String {
    let url = rewrite_loopback_url(url.trim()).0.to_lowercase();
    let url = url.trim_end_matches('/');
    url.strip_suffix("/mcp").unwrap_or(url).to_string()
}

/// The `env` of Claude Code's settings beats the environment the worker gives the session, which would then write to
/// another board than the worker.
fn board_mismatches<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &PreflightDeps<'_, G>,
    home: &Path,
) -> Vec<String> {
    // Highest precedence first. The container has its own HOME, so no user settings.
    let mut files = vec![opts.root.join(".claude").join("settings.json")];
    if opts.sandbox != "docker" {
        files.push(claude_config_dir(&deps.ctx.env, home).join("settings.json"));
    }
    let settings: Vec<(PathBuf, serde_json::Value)> = files
        .into_iter()
        .filter_map(|f| {
            let text = deps.fs.read_text(&f)?;
            Some((f, serde_json::from_str(&text).ok()?))
        })
        .collect();
    let board = deps.api.base_url();
    ["AWM_MCP_URL", "AWM_URL"]
        .into_iter()
        .filter_map(|name| {
            let (file, url) = settings
                .iter()
                .find_map(|(f, v)| Some((f, v["env"][name].as_str()?)))?;
            (board_of(url) != board_of(board)).then(|| {
                format!(
                    "{} sets {name} to {url}, but the worker uses the board {board}: the session would follow the settings file (change it, or pass --url)",
                    file.display()
                )
            })
        })
        .collect()
}

fn awm_entry(text: &str) -> Option<serde_json::Value> {
    let parsed: serde_json::Value = serde_json::from_str(text).ok()?;
    parsed.get("plugins")?.get("awm@awm").cloned()
}

/// Whether the registry text lists `awm@awm` (format v2: `{plugins: {"awm@awm": [...]}}`).
pub fn registry_has_awm(text: Option<&str>) -> bool {
    match text.and_then(|t| if t.is_empty() { None } else { awm_entry(t) }) {
        Some(serde_json::Value::Array(a)) => !a.is_empty(),
        Some(serde_json::Value::Null) | None => false,
        Some(_) => true,
    }
}

/// `installPath` of the first `awm@awm` registry entry (`installedPluginDir` of `prompt.ts`; the prompt module owns
/// the canonical copy, this one serves the docker check only).
fn installed_plugin_dir(text: Option<&str>) -> Option<String> {
    let entry = awm_entry(text?)?;
    let first = match &entry {
        serde_json::Value::Array(a) => a.first()?.clone(),
        other => other.clone(),
    };
    first
        .get("installPath")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// First line of stderr (else stdout) trimmed, or `exit <code>`.
fn first_line(res: &super::git::ExecResult) -> String {
    let text = if res.stderr.is_empty() {
        &res.stdout
    } else {
        &res.stderr
    };
    let line = text.trim().split('\n').next().unwrap_or("");
    if line.is_empty() {
        format!(
            "exit {}",
            res.code.map_or("null".to_string(), |c| c.to_string())
        )
    } else {
        line.to_string()
    }
}

/// `env`: the complete environment (None = the worker's).
async fn run(
    exec: &ExecFn,
    bin: &str,
    args: &[&str],
    env: Option<HashMap<String, String>>,
) -> super::git::ExecResult {
    exec(
        bin.to_string(),
        args.iter().map(|a| a.to_string()).collect(),
        ExecOptions {
            env,
            timeout_ms: Some(30_000),
            ..Default::default()
        },
    )
    .await
}

pub async fn preflight<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &PreflightDeps<'_, G>,
) -> Result<PreflightResult, CliError> {
    let api = deps.api;
    let root = opts.root.to_string_lossy().into_owned();
    // 1. Server reachable (the client already maps a network failure to exit 2 with a start hint).
    api.health().await?;
    // 2. The workers routes exist.
    if let Err(err) = api.list_workers(None).await {
        if http_status(&err) == Some(404) {
            return fail(format!(
                "The AWM server at {} has no /api/workers route: update the server (node scripts/deploy.mjs) before running awm worker.",
                api.base_url()
            ));
        }
        return Err(err);
    }
    // 3. Project.
    let projects = api.projects().await?;
    let pick_ctx = CliContext {
        cwd: opts.root.clone(),
        ..deps.ctx.clone()
    };
    let Some(proj) = pick_project(&projects, &pick_ctx, None, opts.project.as_deref()) else {
        let known = if projects.is_empty() {
            "(none)".to_string()
        } else {
            projects
                .iter()
                .map(|p| p.project.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        };
        return fail(match &opts.project {
            Some(p) if !p.is_empty() => format!("Unknown AWM project \"{p}\". Known: {known}"),
            _ => format!("No AWM project for {root}; pass --project <name>. Known: {known}"),
        });
    };
    let proj_name = &proj.project.name;
    // 4. Marker label.
    let labels = api.labels(&proj.project.id).await?;
    let Some(label) = labels
        .iter()
        .find(|l| l.name.to_lowercase() == opts.label.to_lowercase())
    else {
        return fail(format!(
            "Label \"{}\" does not exist in project {proj_name}: create it in Settings > Labels, or pass --label <name>.",
            opts.label
        ));
    };
    // 5. Review gate: a worker stops at in_review, which only exists with the gate on.
    let mut review_gate_set = false;
    if !proj.project.review_required {
        if !opts.set_review_gate {
            return fail(format!(
                "Project {proj_name} has no review gate: awm worker stops its tasks at in_review, so a human must approve them. Turn it on in Settings > Review gate, or pass --set-review-gate."
            ));
        }
        if !opts.dry_run {
            api.set_review_gate(&proj.project.id).await?;
            review_gate_set = true;
            (deps.log)(&format!("review gate turned on for project {proj_name}"));
        }
    }
    // 6. Local checks, collected.
    let mut problems: Vec<String> = Vec::new();
    if !deps.git.is_repo(&opts.root).await {
        problems.push(format!(
            "{root} is not a git repository (pass --root <repo>)"
        ));
    } else if !deps.git.has_remote(&opts.root, "origin").await {
        problems.push(format!("{root} has no remote \"origin\""));
    } else {
        match deps.git.remote_has_branch(&opts.root, &opts.base).await {
            Ok(true) => {}
            Ok(false) => problems.push(format!(
                "origin has no branch \"{}\" (pass --base <branch>)",
                opts.base
            )),
            Err(e) => problems.push(e.message),
        }
    }
    let (mut gh_token, mut git_objects) = (None, None);
    if opts.sandbox == "docker" {
        (gh_token, git_objects) = sandbox_checks(opts, deps, &mut problems).await;
    } else {
        let env = session_env(&deps.ctx.env);
        let claude = run(deps.exec, &opts.claude_bin, &["--version"], Some(env)).await;
        if claude.code != Some(0) {
            let out = if claude.stderr.is_empty() {
                &claude.stdout
            } else {
                &claude.stderr
            };
            let why = out.trim();
            let why = if why.is_empty() {
                format!(
                    "exit {}",
                    claude.code.map_or("null".to_string(), |c| c.to_string())
                )
            } else {
                why.to_string()
            };
            problems.push(format!(
                "\"{} --version\" failed: {why} (install Claude Code or pass --claude-bin)",
                opts.claude_bin
            ));
        }
    }
    let home = deps.ctx.home_dir.clone().unwrap_or_default();
    problems.extend(board_mismatches(opts, deps, &home));
    if let Some(dir) = &opts.plugin_dir {
        if !deps.fs.exists(dir) {
            problems.push(format!("--plugin-dir {} does not exist", dir.display()));
        }
    } else {
        let registry = installed_plugins_path(&deps.ctx.env, &home);
        let text = deps.fs.read_text(&registry);
        if !registry_has_awm(text.as_deref()) {
            problems.push(format!(
                "the AWM plugin (awm@awm) is not installed ({}): install it, or pass --plugin-dir <awm>/plugin",
                registry.display()
            ));
        } else if opts.sandbox == "docker" {
            let dir = installed_plugin_dir(text.as_deref());
            if !dir.as_deref().is_some_and(|d| deps.fs.exists(Path::new(d))) {
                problems.push(format!(
                    "the installed AWM plugin directory{} does not exist: reinstall the plugin, or pass --plugin-dir <awm>/plugin",
                    dir.map(|d| format!(" {d}")).unwrap_or_default()
                ));
            }
        }
    }
    if opts.pr == "github" && opts.sandbox != "docker" {
        let gh = run(
            deps.exec,
            &opts.gh_bin,
            &["auth", "status"],
            Some(session_env(&deps.ctx.env)),
        )
        .await;
        if gh.code != Some(0) {
            problems.push(format!(
                "\"{} auth status\" failed: {} (run gh auth login, or pass --pr none)",
                opts.gh_bin,
                first_line(&gh)
            ));
        }
    }
    if !problems.is_empty() {
        let list: Vec<String> = problems.iter().map(|p| format!("- {p}")).collect();
        return fail(format!("awm worker preflight failed:\n{}", list.join("\n")));
    }
    Ok(PreflightResult {
        project: proj.clone(),
        label: label.clone(),
        review_gate_set,
        gh_token,
        git_objects,
    })
}

/// Docker-mode checks: the docker CLI and image, a Claude credential, a GitHub token. Returns the GitHub token and
/// the object database to mount.
async fn sandbox_checks<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &PreflightDeps<'_, G>,
    problems: &mut Vec<String>,
) -> (Option<String>, Option<PathBuf>) {
    let docker = run(deps.exec, &opts.docker_bin, &["version"], None).await;
    if docker.code != Some(0) {
        problems.push(format!(
            "\"{} version\" failed: {} (is docker installed and running? pass --docker-bin)",
            opts.docker_bin,
            first_line(&docker)
        ));
    } else {
        let image = run(
            deps.exec,
            &opts.docker_bin,
            &["image", "inspect", &opts.sandbox_image],
            None,
        )
        .await;
        if image.code != Some(0) {
            problems.push(format!(
                "docker image {} not found: build it with \"docker build -f deploy/Dockerfile.worker -t awm-worker:local deploy\", or pass --sandbox-image",
                opts.sandbox_image
            ));
        }
    }
    // The sandbox mounts the object database read-only (the clone's alternates); `--root` may be a linked worktree.
    let git_objects = deps.git.objects_dir(&opts.root).await;
    if git_objects.is_none() {
        problems.push(format!(
            "--root {} is not a git repository with an object database",
            opts.root.display()
        ));
    }
    let has = |k: &str| deps.ctx.env.get(k).is_some_and(|v| !v.trim().is_empty());
    if !has("ANTHROPIC_API_KEY") && !has("CLAUDE_CODE_OAUTH_TOKEN") {
        problems.push(
            "the sandbox needs a Claude credential: set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN (run \"claude setup-token\")"
                .to_string(),
        );
    }
    let gh_token = resolve_gh_token(&deps.ctx.env, deps.exec, &opts.gh_bin).await;
    if gh_token.is_none() && opts.pr == "github" {
        problems.push(format!(
            "the sandbox needs a GitHub token for --pr github: set GH_TOKEN, or run gh auth login (\"{} auth token\" returned none)",
            opts.gh_bin
        ));
    }
    (gh_token, git_objects)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_path_follows_claude_config_dir_else_home() {
        let home = Path::new("/home/u");
        let mut env = HashMap::new();
        assert_eq!(
            installed_plugins_path(&env, home),
            PathBuf::from("/home/u/.claude/plugins/installed_plugins.json")
        );
        env.insert("CLAUDE_CONFIG_DIR".into(), " /cfg ".into());
        assert_eq!(
            installed_plugins_path(&env, home),
            PathBuf::from("/cfg/plugins/installed_plugins.json")
        );
        env.insert("CLAUDE_CONFIG_DIR".into(), "  ".into());
        assert_eq!(
            installed_plugins_path(&env, home),
            PathBuf::from("/home/u/.claude/plugins/installed_plugins.json")
        );
    }

    #[test]
    fn registry_lists_awm_only_with_an_entry() {
        assert!(!registry_has_awm(None));
        assert!(!registry_has_awm(Some("")));
        assert!(!registry_has_awm(Some("not json")));
        assert!(!registry_has_awm(Some(r#"{"plugins":{}}"#)));
        assert!(!registry_has_awm(Some(r#"{"plugins":{"awm@awm":[]}}"#)));
        assert!(registry_has_awm(Some(
            r#"{"plugins":{"awm@awm":[{"installPath":"/p"}]}}"#
        )));
        assert!(registry_has_awm(Some(
            r#"{"plugins":{"awm@awm":{"installPath":"/p"}}}"#
        )));
    }

    #[test]
    fn installed_plugin_dir_reads_the_first_install_path() {
        let t = r#"{"plugins":{"awm@awm":[{"installPath":"/p/1"},{"installPath":"/p/2"}]}}"#;
        assert_eq!(installed_plugin_dir(Some(t)).as_deref(), Some("/p/1"));
        assert_eq!(
            installed_plugin_dir(Some(r#"{"plugins":{"awm@awm":[{}]}}"#)),
            None
        );
        assert_eq!(installed_plugin_dir(None), None);
    }
}
