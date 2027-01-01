//! `awm worker` options (`worker/options.ts`): CLI flags > `.claude/awm.json` key `worker` (camelCase) > defaults.
//! Invalid values are usage errors (exit code 2).

use super::types::*;
use crate::client::CliError;
use awm_shared::model_c::WORKER_MAX_CONCURRENCY;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// Flags as clap hands them over (strings; booleans for the switches). Keys are the camelCase setting names.
#[derive(Debug, Clone, Default)]
pub struct WorkerFlags {
    pub project: Option<String>,
    pub label: Option<String>,
    pub root: Option<String>,
    pub base: Option<String>,
    pub concurrency: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub allowed_tools: Option<String>,
    pub disallowed_tools: Option<String>,
    pub max_turns: Option<String>,
    pub max_budget_usd: Option<String>,
    pub max_attempts: Option<String>,
    pub step_timeout: Option<String>,
    pub run_timeout: Option<String>,
    pub question_timeout: Option<String>,
    pub poll: Option<String>,
    pub pr: Option<String>,
    pub setup: Option<String>,
    pub plugin_dir: Option<String>,
    pub claude_bin: Option<String>,
    pub gh_bin: Option<String>,
    pub sandbox: Option<String>,
    pub sandbox_image: Option<String>,
    pub sandbox_network: Option<String>,
    pub sandbox_proxy: Option<String>,
    pub docker_bin: Option<String>,
    pub once: bool,
    pub dry_run: bool,
    pub set_review_gate: bool,
}

impl WorkerFlags {
    fn get(&self, key: &str) -> Option<&String> {
        match key {
            "project" => &self.project,
            "label" => &self.label,
            "root" => &self.root,
            "base" => &self.base,
            "concurrency" => &self.concurrency,
            "model" => &self.model,
            "permissionMode" => &self.permission_mode,
            "allowedTools" => &self.allowed_tools,
            "disallowedTools" => &self.disallowed_tools,
            "maxTurns" => &self.max_turns,
            "maxBudgetUsd" => &self.max_budget_usd,
            "maxAttempts" => &self.max_attempts,
            "stepTimeout" => &self.step_timeout,
            "runTimeout" => &self.run_timeout,
            "questionTimeout" => &self.question_timeout,
            "poll" => &self.poll,
            "pr" => &self.pr,
            "setup" => &self.setup,
            "pluginDir" => &self.plugin_dir,
            "claudeBin" => &self.claude_bin,
            "ghBin" => &self.gh_bin,
            "sandbox" => &self.sandbox,
            "sandboxImage" => &self.sandbox_image,
            "sandboxNetwork" => &self.sandbox_network,
            "sandboxProxy" => &self.sandbox_proxy,
            "dockerBin" => &self.docker_bin,
            _ => &None,
        }
        .as_ref()
    }
}

/// Keys read from `.claude/awm.json` `worker` (the switches are flags only).
const SETTING_KEYS: [&str; 26] = [
    "project",
    "label",
    "root",
    "base",
    "concurrency",
    "model",
    "permissionMode",
    "allowedTools",
    "disallowedTools",
    "maxTurns",
    "maxBudgetUsd",
    "maxAttempts",
    "stepTimeout",
    "runTimeout",
    "questionTimeout",
    "poll",
    "pr",
    "setup",
    "pluginDir",
    "claudeBin",
    "ghBin",
    "sandbox",
    "sandboxImage",
    "sandboxNetwork",
    "sandboxProxy",
    "dockerBin",
];

/// Where a value came from, for error messages.
struct Source {
    value: Value,
    from: String,
}

type Settings = Map<String, Value>;
type R<T> = Result<T, CliError>;

fn flag_name(key: &str) -> String {
    let mut s = String::from("--");
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            s.push('-');
            s.push(c.to_ascii_lowercase());
        } else {
            s.push(c);
        }
    }
    s
}

/// The `worker` object of the repo settings (anything else in the file is the plugin's business).
pub fn worker_settings(repo_settings: &Value) -> R<Settings> {
    let mut out = Map::new();
    let Some(root) = repo_settings.as_object() else {
        return Ok(out);
    };
    let worker = match root.get("worker") {
        None | Some(Value::Null) => return Ok(out),
        Some(Value::Object(w)) => w,
        Some(_) => {
            return Err(CliError::usage(
                ".claude/awm.json: \"worker\" must be an object",
            ));
        }
    };
    for key in SETTING_KEYS {
        if let Some(v) = worker.get(key).filter(|v| !v.is_null()) {
            out.insert(key.to_string(), v.clone());
        }
    }
    Ok(out)
}

fn env_key(key: &str) -> Option<&'static str> {
    match key {
        "sandbox" => Some("AWM_WORKER_SANDBOX"),
        "sandboxImage" => Some("AWM_WORKER_SANDBOX_IMAGE"),
        "sandboxNetwork" => Some("AWM_WORKER_SANDBOX_NETWORK"),
        "sandboxProxy" => Some("AWM_WORKER_SANDBOX_PROXY"),
        _ => None,
    }
}

fn pick(
    key: &str,
    flags: &WorkerFlags,
    settings: &Settings,
    env: &HashMap<String, String>,
) -> Option<Source> {
    if let Some(f) = flags.get(key).filter(|f| !f.is_empty()) {
        return Some(Source {
            value: Value::String(f.clone()),
            from: flag_name(key),
        });
    }
    if let Some(v) = settings.get(key) {
        return Some(Source {
            value: v.clone(),
            from: format!(".claude/awm.json worker.{key}"),
        });
    }
    let name = env_key(key)?;
    let v = env.get(name).filter(|v| !v.trim().is_empty())?;
    Some(Source {
        value: Value::String(v.clone()),
        from: name.to_string(),
    })
}

fn str_of(src: &Option<Source>) -> R<Option<String>> {
    let Some(src) = src else { return Ok(None) };
    let Value::String(s) = &src.value else {
        return Err(CliError::usage(format!("{} must be a string", src.from)));
    };
    let v = s.trim();
    Ok((!v.is_empty()).then(|| v.to_string()))
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn int_of(src: &Option<Source>, fallback: i64, min: i64, max: i64) -> R<i64> {
    let Some(src) = src else { return Ok(fallback) };
    let n = match &src.value {
        Value::Number(n) => n.as_f64(),
        // `^\s*\d+\s*$`
        Value::String(s)
            if !s.trim().is_empty() && s.trim().bytes().all(|b| b.is_ascii_digit()) =>
        {
            s.trim().parse::<f64>().ok()
        }
        _ => None,
    };
    match n {
        Some(n) if n.fract() == 0.0 && n >= min as f64 && n <= max as f64 => Ok(n as i64),
        _ => {
            let range = if max == MAX_SAFE_INTEGER {
                format!(">= {min}")
            } else {
                format!("{min}..{max}")
            };
            Err(CliError::usage(format!(
                "{} must be an integer {range} (got {})",
                src.from, src.value
            )))
        }
    }
}

fn positive_number(src: &Option<Source>) -> R<Option<f64>> {
    let Some(src) = src else { return Ok(None) };
    let n = match &src.value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    match n {
        Some(n) if n.is_finite() && n > 0.0 => Ok(Some(n)),
        _ => Err(CliError::usage(format!(
            "{} must be a positive number (got {})",
            src.from, src.value
        ))),
    }
}

fn one_of(src: &Option<Source>, allowed: &[&str], fallback: &str) -> R<String> {
    let Some(v) = str_of(src)? else {
        return Ok(fallback.to_string());
    };
    if !allowed.contains(&v.as_str()) {
        let from = src.as_ref().map_or("", |s| s.from.as_str());
        return Err(CliError::usage(format!(
            "{from} must be one of {} (got \"{v}\")",
            allowed.join(", ")
        )));
    }
    Ok(v)
}

/// A comma list (flag) or a string array (settings); empty entries dropped, duplicates removed.
fn list_of(src: &Option<Source>, fallback: &[&str]) -> R<Vec<String>> {
    let Some(src) = src else {
        return Ok(fallback.iter().map(|s| s.to_string()).collect());
    };
    let items: Vec<String> = match &src.value {
        Value::String(s) => s.split(',').map(str::to_string).collect(),
        Value::Array(a) if a.iter().all(Value::is_string) => a
            .iter()
            .flat_map(|x| {
                x.as_str()
                    .unwrap_or_default()
                    .split(',')
                    .map(str::to_string)
            })
            .collect(),
        _ => {
            return Err(CliError::usage(format!(
                "{} must be a comma list or an array of strings",
                src.from
            )));
        }
    };
    let mut out: Vec<String> = Vec::new();
    for x in items {
        let x = x.trim().to_string();
        if !x.is_empty() && !out.contains(&x) {
            out.push(x);
        }
    }
    Ok(out)
}

/// `path.resolve(cwd, p)`: joins and normalises lexically (no filesystem access).
pub fn resolve_path(cwd: &Path, p: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for c in cwd.join(p).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}

/// Merges flags, the repo settings (the parsed `.claude/awm.json`, or `Null`) and the defaults. `AWM_PROJECT` is the
/// last fallback for the project; `cwd` resolves a relative `--root` (default: `cwd` itself).
pub fn parse_worker_options(
    flags: &WorkerFlags,
    repo_settings: &Value,
    env: &HashMap<String, String>,
    cwd: &Path,
) -> R<WorkerOptions> {
    let settings = worker_settings(repo_settings)?;
    let p = |key: &str| pick(key, flags, &settings, env);
    let top_project = repo_settings
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let root = resolve_path(cwd, &str_of(&p("root"))?.unwrap_or_else(|| ".".into()));
    let base = str_of(&p("base"))?.unwrap_or_else(|| DEFAULT_BASE_BRANCH.into());
    if base.starts_with('-') || base.chars().any(char::is_whitespace) {
        return Err(CliError::usage(format!(
            "{} is not a valid branch name: \"{base}\"",
            flag_name("base")
        )));
    }
    let big = MAX_SAFE_INTEGER;
    Ok(WorkerOptions {
        project: str_of(&p("project"))?.or(top_project).or_else(|| {
            env.get("AWM_PROJECT")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        }),
        label: str_of(&p("label"))?.unwrap_or_else(|| DEFAULT_LABEL.into()),
        root,
        base,
        concurrency: int_of(&p("concurrency"), 1, 1, WORKER_MAX_CONCURRENCY)?,
        model: str_of(&p("model"))?,
        permission_mode: one_of(
            &p("permissionMode"),
            &PERMISSION_MODES,
            DEFAULT_PERMISSION_MODE,
        )?,
        allowed_tools: list_of(&p("allowedTools"), &[])?,
        disallowed_tools: list_of(&p("disallowedTools"), &DEFAULT_DISALLOWED_TOOLS)?,
        max_turns: int_of(&p("maxTurns"), DEFAULT_MAX_TURNS, 1, big)?,
        max_budget_usd: positive_number(&p("maxBudgetUsd"))?,
        max_attempts: int_of(&p("maxAttempts"), DEFAULT_MAX_ATTEMPTS, 1, 20)?,
        step_timeout_min: int_of(&p("stepTimeout"), DEFAULT_STEP_TIMEOUT_MIN, 1, big)?,
        run_timeout_min: int_of(&p("runTimeout"), DEFAULT_RUN_TIMEOUT_MIN, 1, big)?,
        question_timeout_min: int_of(&p("questionTimeout"), DEFAULT_QUESTION_TIMEOUT_MIN, 1, big)?,
        poll_sec: int_of(&p("poll"), DEFAULT_POLL_SEC, 1, big)?,
        pr: one_of(&p("pr"), &PR_MODES, "github")?,
        setup: str_of(&p("setup"))?,
        plugin_dir: str_of(&p("pluginDir"))?.map(|d| resolve_path(cwd, &d)),
        claude_bin: str_of(&p("claudeBin"))?.unwrap_or_else(|| "claude".into()),
        gh_bin: str_of(&p("ghBin"))?.unwrap_or_else(|| "gh".into()),
        sandbox: one_of(&p("sandbox"), &SANDBOX_MODES, "none")?,
        sandbox_image: str_of(&p("sandboxImage"))?.unwrap_or_else(|| DEFAULT_SANDBOX_IMAGE.into()),
        sandbox_network: str_of(&p("sandboxNetwork"))?,
        sandbox_proxy: str_of(&p("sandboxProxy"))?,
        docker_bin: str_of(&p("dockerBin"))?.unwrap_or_else(|| "docker".into()),
        once: flags.once,
        dry_run: flags.dry_run,
        set_review_gate: flags.set_review_gate,
    })
}

/// The `config` the worker registers for display (Agents page): no paths or commands.
pub fn display_config(o: &WorkerOptions) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert(
        "model".into(),
        o.model.clone().map_or(Value::Null, Value::String),
    );
    m.insert("permissionMode".into(), o.permission_mode.clone().into());
    m.insert("maxAttempts".into(), o.max_attempts.into());
    m.insert("maxTurns".into(), o.max_turns.into());
    m.insert("stepTimeoutMin".into(), o.step_timeout_min.into());
    m.insert("runTimeoutMin".into(), o.run_timeout_min.into());
    m.insert("questionTimeoutMin".into(), o.question_timeout_min.into());
    m.insert("pollSec".into(), o.poll_sec.into());
    m.insert("pr".into(), o.pr.clone().into());
    m.insert("base".into(), o.base.clone().into());
    m.insert("concurrency".into(), o.concurrency.into());
    m.insert("sandbox".into(), o.sandbox.clone().into());
    m
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cwd() -> PathBuf {
        PathBuf::from("/repo")
    }
    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }
    fn parse(flags: &WorkerFlags, settings: Value) -> R<WorkerOptions> {
        parse_worker_options(flags, &settings, &env(&[]), &cwd())
    }
    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }
    fn usage(r: R<WorkerOptions>) -> String {
        let e = r.unwrap_err();
        assert_eq!(e.exit_code, 2);
        e.message
    }

    #[test]
    fn fills_the_defaults() {
        let o = parse(&WorkerFlags::default(), Value::Null).unwrap();
        assert_eq!(
            o,
            WorkerOptions {
                project: None,
                label: "ready-for-agent".into(),
                root: cwd(),
                base: "main".into(),
                concurrency: 1,
                model: None,
                permission_mode: "auto".into(),
                allowed_tools: vec![],
                disallowed_tools: vec![
                    "Bash(gh pr merge:*)".into(),
                    "Bash(node scripts/deploy.mjs:*)".into()
                ],
                max_turns: 200,
                max_budget_usd: None,
                max_attempts: 3,
                step_timeout_min: 30,
                run_timeout_min: 90,
                question_timeout_min: 60,
                poll_sec: 30,
                pr: "github".into(),
                setup: None,
                plugin_dir: None,
                claude_bin: "claude".into(),
                gh_bin: "gh".into(),
                sandbox: "none".into(),
                sandbox_image: "awm-worker:local".into(),
                sandbox_network: None,
                sandbox_proxy: None,
                docker_bin: "docker".into(),
                once: false,
                dry_run: false,
                set_review_gate: false,
            }
        );
    }

    #[test]
    fn flags_win_over_settings_which_win_over_defaults() {
        let settings = json!({"worker": {"label": "go", "concurrency": 3, "poll": 10, "model": "sonnet", "pr": "none"}});
        let flags = WorkerFlags {
            concurrency: s("2"),
            permission_mode: s("acceptEdits"),
            ..Default::default()
        };
        let o = parse(&flags, settings).unwrap();
        assert_eq!(o.concurrency, 2);
        assert_eq!(o.label, "go");
        assert_eq!(o.poll_sec, 10);
        assert_eq!(o.model.as_deref(), Some("sonnet"));
        assert_eq!(o.pr, "none");
        assert_eq!(o.permission_mode, "acceptEdits");
    }

    #[test]
    fn project_precedence() {
        let e = env(&[("AWM_PROJECT", "from-env")]);
        let both = json!({"project": "top", "worker": {"project": "w"}});
        let p = |flags: &WorkerFlags, st: &Value| {
            parse_worker_options(flags, st, &e, &cwd()).unwrap().project
        };
        let flag = WorkerFlags {
            project: s("flag"),
            ..Default::default()
        };
        let none = WorkerFlags::default();
        assert_eq!(p(&flag, &both).as_deref(), Some("flag"));
        assert_eq!(p(&none, &both).as_deref(), Some("w"));
        assert_eq!(p(&none, &json!({"project": "top"})).as_deref(), Some("top"));
        assert_eq!(p(&none, &Value::Null).as_deref(), Some("from-env"));
    }

    #[test]
    fn resolves_root_and_plugin_dir_against_cwd() {
        let flags = WorkerFlags {
            root: s("../other"),
            plugin_dir: s("plugin"),
            ..Default::default()
        };
        let o = parse(&flags, Value::Null).unwrap();
        assert_eq!(o.root, PathBuf::from("/other"));
        assert_eq!(o.plugin_dir, Some(PathBuf::from("/repo/plugin")));
    }

    #[test]
    fn splits_tool_lists() {
        let flags = WorkerFlags {
            allowed_tools: s("Read, Edit,,Read"),
            ..Default::default()
        };
        let o = parse(
            &flags,
            json!({"worker": {"disallowedTools": ["Bash(rm:*)", "WebFetch"]}}),
        )
        .unwrap();
        assert_eq!(o.allowed_tools, ["Read", "Edit"]);
        assert_eq!(o.disallowed_tools, ["Bash(rm:*)", "WebFetch"]);
    }

    #[test]
    fn accepts_every_permission_mode() {
        for mode in PERMISSION_MODES {
            let flags = WorkerFlags {
                permission_mode: s(mode),
                ..Default::default()
            };
            assert_eq!(parse(&flags, Value::Null).unwrap().permission_mode, mode);
        }
    }

    #[test]
    fn rejects_invalid_values_as_usage_errors_naming_the_source() {
        let f = |set: fn(&mut WorkerFlags)| {
            let mut fl = WorkerFlags::default();
            set(&mut fl);
            parse(&fl, Value::Null)
        };
        assert!(
            usage(f(|x| x.concurrency = s("0"))).contains("--concurrency must be an integer 1..8")
        );
        usage(f(|x| x.concurrency = s("9")));
        usage(f(|x| x.concurrency = s("1.5")));
        usage(f(|x| x.step_timeout = s("0")));
        usage(f(|x| x.run_timeout = s("x")));
        usage(f(|x| x.question_timeout = s("0")));
        usage(f(|x| x.poll = s("-1")));
        usage(f(|x| x.max_budget_usd = s("0")));
        assert!(
            usage(f(|x| x.permission_mode = s("yolo")))
                .contains("--permission-mode must be one of auto, acceptEdits")
        );
        assert!(usage(f(|x| x.pr = s("gitlab"))).contains("--pr must be one of github, none"));
        let d = WorkerFlags::default();
        assert!(
            usage(parse(&d, json!({"worker": {"concurrency": "two"}})))
                .contains(".claude/awm.json worker.concurrency")
        );
        usage(parse(&d, json!({"worker": {"allowedTools": 5}})));
        usage(parse(&d, json!({"worker": "nope"})));
        usage(f(|x| x.base = s("--evil")));
    }

    #[test]
    fn switches_come_from_flags_only() {
        let flags = WorkerFlags {
            once: true,
            dry_run: true,
            set_review_gate: true,
            ..Default::default()
        };
        let o = parse(&flags, json!({"worker": {"once": false}})).unwrap();
        assert!(o.once && o.dry_run && o.set_review_gate);
    }

    #[test]
    fn parses_a_numeric_max_budget() {
        let flags = WorkerFlags {
            max_budget_usd: s("2.5"),
            ..Default::default()
        };
        assert_eq!(
            parse(&flags, Value::Null).unwrap().max_budget_usd,
            Some(2.5)
        );
    }

    #[test]
    fn sandbox_precedence_flag_settings_env_default() {
        let e = env(&[
            ("AWM_WORKER_SANDBOX", "docker"),
            ("AWM_WORKER_SANDBOX_IMAGE", "env-img"),
            ("AWM_WORKER_SANDBOX_NETWORK", "env-net"),
            ("AWM_WORKER_SANDBOX_PROXY", "http://env:1"),
        ]);
        let none = WorkerFlags::default();
        let from_env = parse_worker_options(&none, &Value::Null, &e, &cwd()).unwrap();
        assert_eq!(
            (from_env.sandbox.as_str(), from_env.sandbox_image.as_str()),
            ("docker", "env-img")
        );
        assert_eq!(from_env.sandbox_network.as_deref(), Some("env-net"));
        assert_eq!(from_env.sandbox_proxy.as_deref(), Some("http://env:1"));
        let settings = json!({"worker": {"sandbox": "none", "sandboxImage": "set-img", "sandboxNetwork": "set-net", "dockerBin": "podman"}});
        let o = parse_worker_options(&none, &settings, &e, &cwd()).unwrap();
        assert_eq!(o.sandbox, "none");
        assert_eq!(o.sandbox_image, "set-img");
        assert_eq!(o.sandbox_network.as_deref(), Some("set-net"));
        assert_eq!(o.sandbox_proxy.as_deref(), Some("http://env:1"));
        assert_eq!(o.docker_bin, "podman");
        let flags = WorkerFlags {
            sandbox: s("docker"),
            sandbox_image: s("flag-img"),
            docker_bin: s("/usr/bin/docker"),
            ..Default::default()
        };
        let o = parse_worker_options(&flags, &settings, &e, &cwd()).unwrap();
        assert_eq!(
            (
                o.sandbox.as_str(),
                o.sandbox_image.as_str(),
                o.docker_bin.as_str()
            ),
            ("docker", "flag-img", "/usr/bin/docker")
        );
        assert_eq!(o.sandbox_network.as_deref(), Some("set-net"));
    }

    #[test]
    fn invalid_sandbox_mode_names_its_source() {
        let f = WorkerFlags {
            sandbox: s("vm"),
            ..Default::default()
        };
        assert!(usage(parse(&f, Value::Null)).contains("--sandbox must be one of none, docker"));
        assert!(
            usage(parse(
                &WorkerFlags::default(),
                json!({"worker": {"sandbox": "vm"}})
            ))
            .contains("worker.sandbox")
        );
        let r = parse_worker_options(
            &WorkerFlags::default(),
            &Value::Null,
            &env(&[("AWM_WORKER_SANDBOX", "vm")]),
            &cwd(),
        );
        assert!(usage(r).contains("AWM_WORKER_SANDBOX must be one of"));
    }

    #[test]
    fn worker_settings_reads_only_known_keys() {
        let w = worker_settings(
            &json!({"autoClaim": true, "worker": {"label": "x", "bogus": 1, "model": null}}),
        )
        .unwrap();
        assert_eq!(Value::Object(w), json!({"label": "x"}));
        assert!(worker_settings(&Value::Null).unwrap().is_empty());
        assert!(worker_settings(&json!([])).unwrap().is_empty());
    }

    #[test]
    fn display_config_holds_no_paths_or_commands() {
        let flags = WorkerFlags {
            setup: s("pnpm i"),
            plugin_dir: s("/p"),
            model: s("opus"),
            sandbox: s("docker"),
            sandbox_image: s("secret-img"),
            ..Default::default()
        };
        let cfg = Value::Object(display_config(&parse(&flags, Value::Null).unwrap())).to_string();
        assert!(cfg.contains("\"model\":\"opus\"") && cfg.contains("\"sandbox\":\"docker\""));
        assert!(!cfg.contains("pnpm i") && !cfg.contains("secret-img") && !cfg.contains("\"/p\""));
    }
}
