//! Prompt, system prompt and `claude` command line of a worker's headless session (`worker/prompt.ts`); the output
//! is byte-equal to the Node worker (golden: `golden/prompt.json`, recorded by `golden/record-prompt.mjs`).

use super::types::WorkerOptions;
use std::path::{Path, PathBuf};

/// The orchestrator agent definition inside the plugin directory.
pub const ORCHESTRATOR_FILE: [&str; 2] = ["agents", "orchestrator.md"];

/// JS `String.prototype.trim`: `\u{feff}` counts as whitespace, U+0085 does not.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Whether `s` starts with `\r?\n---[ \t]*(\r?\n|$)`; the length of that match.
fn closing_fence(s: &str) -> Option<usize> {
    let mut i = 0;
    let b = s.as_bytes();
    if b.get(i) == Some(&b'\r') {
        i += 1;
    }
    if b.get(i) != Some(&b'\n') {
        return None;
    }
    i += 1;
    if !s[i..].starts_with("---") {
        return None;
    }
    i += 3;
    while matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    if i == b.len() {
        return Some(i);
    }
    if b[i] == b'\n' {
        return Some(i + 1);
    }
    (b[i] == b'\r' && b.get(i + 1) == Some(&b'\n')).then_some(i + 2)
}

/// Markdown without its leading `---` frontmatter block.
pub fn strip_frontmatter(text: &str) -> String {
    let rest = text.strip_prefix('\u{feff}').unwrap_or(text);
    let body = rest
        .strip_prefix("---")
        .and_then(|r| r.strip_prefix("\r\n").or_else(|| r.strip_prefix('\n')))
        .and_then(|r| {
            // Lazy `[\s\S]*?`: the earliest position where the closing fence matches.
            (0..=r.len())
                .filter(|&p| r.is_char_boundary(p))
                .find_map(|p| closing_fence(&r[p..]).map(|n| &r[p + n..]))
        });
    js_trim(body.unwrap_or(text)).to_string()
}

/// Install path of `awm@awm` from Claude Code's plugin registry, else None.
pub fn installed_plugin_dir(registry_text: Option<&str>) -> Option<String> {
    let parsed: serde_json::Value =
        serde_json::from_str(registry_text.filter(|t| !t.is_empty())?).ok()?;
    let entry = parsed.get("plugins")?.get("awm@awm")?;
    let first = if entry.is_array() {
        entry.get(0)?
    } else {
        entry
    };
    first
        .get("installPath")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// `installed_plugins.json` under `CLAUDE_CONFIG_DIR` (else `<home>/.claude`), as `preflight.ts` `installedPluginsPath`.
pub fn installed_plugins_path(claude_config_dir: Option<&str>, homedir: &Path) -> PathBuf {
    match claude_config_dir.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => homedir.join(".claude"),
    }
    .join("plugins")
    .join("installed_plugins.json")
}

/// The orchestrator body (frontmatter stripped) from `--plugin-dir`, else the installed plugin; None when not found.
/// `read_text` returns the file's text, or None when it is missing or unreadable.
pub fn load_orchestrator_body(
    plugin_dir: Option<&Path>,
    claude_config_dir: Option<&str>,
    homedir: &Path,
    read_text: &dyn Fn(&Path) -> Option<String>,
) -> Option<String> {
    let dir = match plugin_dir {
        Some(d) => d.to_path_buf(),
        None => PathBuf::from(installed_plugin_dir(
            read_text(&installed_plugins_path(claude_config_dir, homedir)).as_deref(),
        )?),
    };
    let text = read_text(&dir.join(ORCHESTRATOR_FILE[0]).join(ORCHESTRATOR_FILE[1]))
        .filter(|t| !t.is_empty())?;
    Some(strip_frontmatter(&text))
}

pub struct PromptTask<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub key: Option<&'a str>,
}

pub struct PromptInput<'a> {
    pub task: PromptTask<'a>,
    pub attempt: i64,
    pub max_attempts: i64,
    /// The previous attempt's error (attempt > 1).
    pub previous_error: Option<&'a str>,
    /// The task was taken over from a stale agent (orphan pick): start with the recovery skill.
    pub recover: bool,
}

/// `s.slice(0, n)` in UTF-16 code units, as JS does.
fn slice_utf16(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&u)
}

pub fn build_prompt(i: &PromptInput) -> String {
    let key = i
        .task
        .key
        .filter(|k| !k.is_empty())
        .map(|k| format!(" {k}"))
        .unwrap_or_default();
    let mut lines = vec![
        format!("AWM-Delegate: task={} role=implementer", i.task.id),
        String::new(),
        format!("Task{key}: {}", i.task.title),
        format!(
            "Attempt {} of {} by an awm worker (headless).",
            i.attempt, i.max_attempts
        ),
    ];
    if let Some(e) = i.previous_error.filter(|e| i.attempt > 1 && !e.is_empty()) {
        lines.extend([
            String::new(),
            "The previous attempt failed with:".into(),
            slice_utf16(js_trim(e), 1500),
            "Avoid repeating that failure.".into(),
        ]);
    }
    if i.recover {
        lines.extend([
            String::new(),
            "This task was taken over from a stale agent. Start with `/awm:awm-resume --recover` (commit any uncommitted work of the previous agent, then rebuild the context), and continue the existing plan instead of starting from scratch.".into(),
        ]);
    }
    lines.extend([
        String::new(),
        "Read the task with get_task, then work through its plan as the system prompt describes."
            .into(),
    ]);
    lines.join("\n")
}

pub struct SystemPromptInput<'a> {
    /// The orchestrator body; None = not found (the worker rules still apply).
    pub orchestrator: Option<&'a str>,
    pub task_id: &'a str,
    pub branch: &'a str,
    pub worktree: &'a str,
    pub base: &'a str,
    /// `github` or `none`.
    pub pr: &'a str,
}

/// The worker rules appended after the orchestrator body.
pub fn worker_rules(i: &SystemPromptInput) -> String {
    let (task_id, branch, worktree, base) = (i.task_id, i.branch, i.worktree, i.base);
    let finish = if i.pr == "none" {
        format!(
            "- Finish: run the related tests, commit, `git push -u origin {branch}` (no pull request in this setup), then `update_task` status \"in_review\" with `summary` {{changed, files, remaining}} and `dodConfirmed`."
        )
    } else {
        format!(
            "- Finish: run the related tests, commit, `git push -u origin {branch}`, then `gh pr create --base {base}` with `[awm:{task_id}]` in the title, then `update_task` status \"in_review\" with `summary` {{changed, files, remaining}} and `dodConfirmed`."
        )
    };
    [
        "# AWM worker rules (these override the repository CLAUDE.md where they differ)".to_string(),
        String::new(),
        "You run headless, started by `awm worker` on an approved task. Nobody reads your terminal output: report only on the AWM board (subtask statuses, notes, questions, the handoff).".into(),
        String::new(),
        format!("- Workspace: the git worktree `{worktree}` on branch `{branch}` (from `origin/{base}`). Work and commit only there; never touch the main checkout or other branches."),
        "- You already hold the task: the worker claimed it for your agent. `claim_task` is a no-op; do not `release_task`.".into(),
        finish,
        "- Never merge a pull request and never deploy, whatever the repository CLAUDE.md \"Finishing a task\" section says: a worker stops at in_review and a human merges.".into(),
        "- If the push gate denies a push, fix what it found and push again.".into(),
        "- Questions you cannot decide: `ask_human` on the task, then `wait_for_answer`. If the wait times out, end your turn: the worker resumes this session once the human answers.".into(),
        "- If you are stuck, `add_note` on the task saying why, then end your turn.".into(),
    ]
    .join("\n")
}

pub fn build_system_prompt(i: &SystemPromptInput) -> String {
    let rules = worker_rules(i);
    match i.orchestrator.filter(|o| !o.is_empty()) {
        Some(o) => format!("{}\n\n{rules}", js_trim(o)),
        None => rules,
    }
}

pub struct ClaudeInvocation<'a> {
    /// The `-p` text.
    pub prompt: &'a str,
    pub system: &'a str,
    pub session_id: &'a str,
    /// Continue the existing session (`--resume <id>`) instead of starting it (`--session-id <id>`).
    pub resume: bool,
}

/// Arguments of `claude` for one invocation.
pub fn claude_args(opts: &WorkerOptions, inv: &ClaudeInvocation) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p",
        inv.prompt,
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    .map(String::from)
    .into();
    a.extend([
        (if inv.resume {
            "--resume"
        } else {
            "--session-id"
        })
        .to_string(),
        inv.session_id.to_string(),
        "--permission-mode".into(),
        opts.permission_mode.clone(),
    ]);
    if !opts.allowed_tools.is_empty() {
        a.push("--allowedTools".into());
        a.extend(opts.allowed_tools.iter().cloned());
    }
    if !opts.disallowed_tools.is_empty() {
        a.push("--disallowedTools".into());
        a.extend(opts.disallowed_tools.iter().cloned());
    }
    a.extend(["--max-turns".to_string(), opts.max_turns.to_string()]);
    if let Some(m) = opts.model.as_deref().filter(|m| !m.is_empty()) {
        a.extend(["--model".to_string(), m.to_string()]);
    }
    if let Some(d) = &opts.plugin_dir {
        a.extend(["--plugin-dir".to_string(), d.to_string_lossy().into_owned()]);
    }
    if let Some(b) = opts.max_budget_usd {
        a.extend(["--max-budget-usd".to_string(), b.to_string()]);
    }
    a.extend(["--append-system-prompt".to_string(), inv.system.to_string()]);
    a
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::HashMap;

    fn golden() -> Value {
        serde_json::from_str(include_str!("../../../golden/prompt.json")).unwrap()
    }
    fn list(g: &Value, k: &str) -> Vec<Value> {
        g[k].as_array().unwrap().clone()
    }
    fn s(v: &Value) -> &str {
        v.as_str().unwrap()
    }
    fn opt_s(v: &Value) -> Option<&str> {
        v.as_str()
    }

    fn options(o: &Value) -> WorkerOptions {
        let strs = |k: &str| -> Vec<String> {
            o[k].as_array()
                .unwrap()
                .iter()
                .map(|x| s(x).to_string())
                .collect()
        };
        WorkerOptions {
            project: None,
            label: String::new(),
            root: PathBuf::from("/repo"),
            base: "main".into(),
            concurrency: 1,
            model: opt_s(&o["model"]).map(String::from),
            permission_mode: s(&o["permissionMode"]).into(),
            allowed_tools: strs("allowedTools"),
            disallowed_tools: strs("disallowedTools"),
            max_turns: o["maxTurns"].as_i64().unwrap(),
            max_budget_usd: o["maxBudgetUsd"].as_f64(),
            max_attempts: 3,
            step_timeout_min: 30,
            run_timeout_min: 90,
            poll_sec: 30,
            pr: "github".into(),
            setup: None,
            plugin_dir: opt_s(&o["pluginDir"]).map(PathBuf::from),
            claude_bin: "claude".into(),
            gh_bin: "gh".into(),
            sandbox: "none".into(),
            sandbox_image: String::new(),
            sandbox_network: None,
            sandbox_proxy: None,
            docker_bin: "docker".into(),
            once: false,
            dry_run: false,
            set_review_gate: false,
        }
    }

    fn sys_input(i: &Value) -> SystemPromptInput<'_> {
        SystemPromptInput {
            orchestrator: opt_s(&i["orchestrator"]),
            task_id: s(&i["taskId"]),
            branch: s(&i["branch"]),
            worktree: s(&i["worktree"]),
            base: s(&i["base"]),
            pr: s(&i["pr"]),
        }
    }

    #[test]
    fn frontmatter_matches_node() {
        for c in list(&golden(), "frontmatter") {
            assert_eq!(strip_frontmatter(s(&c["text"])), s(&c["expected"]), "{c}");
        }
    }

    #[test]
    fn prompts_match_node() {
        for c in list(&golden(), "prompts") {
            let i = &c["input"];
            let input = PromptInput {
                task: PromptTask {
                    id: s(&i["task"]["id"]),
                    title: s(&i["task"]["title"]),
                    key: opt_s(&i["task"]["key"]),
                },
                attempt: i["attempt"].as_i64().unwrap(),
                max_attempts: i["maxAttempts"].as_i64().unwrap(),
                previous_error: opt_s(&i["previousError"]),
                recover: i["recover"].as_bool().unwrap_or(false),
            };
            assert_eq!(build_prompt(&input), s(&c["expected"]), "{i}");
        }
    }

    #[test]
    fn rules_and_system_prompts_match_node() {
        for c in list(&golden(), "rules") {
            assert_eq!(worker_rules(&sys_input(&c["input"])), s(&c["expected"]));
        }
        for c in list(&golden(), "system") {
            assert_eq!(
                build_system_prompt(&sys_input(&c["input"])),
                s(&c["expected"]),
                "{}",
                c["input"]
            );
        }
    }

    #[test]
    fn claude_args_match_node() {
        for c in list(&golden(), "args") {
            let inv = &c["inv"];
            let got = claude_args(
                &options(&c["options"]),
                &ClaudeInvocation {
                    prompt: s(&inv["prompt"]),
                    system: s(&inv["system"]),
                    session_id: s(&inv["sessionId"]),
                    resume: inv["resume"].as_bool().unwrap(),
                },
            );
            let want: Vec<&str> = c["expected"].as_array().unwrap().iter().map(s).collect();
            assert_eq!(got, want, "{}", c["inv"]);
        }
    }

    #[test]
    fn registry_matches_node() {
        for c in list(&golden(), "registries") {
            assert_eq!(
                installed_plugin_dir(opt_s(&c["text"])).as_deref(),
                opt_s(&c["expected"]),
                "{c}"
            );
        }
    }

    #[test]
    fn orchestrator_body_from_plugin_dir_then_installed_plugin() {
        let files: HashMap<PathBuf, String> = HashMap::from([
            (
                PathBuf::from("/pd/agents/orchestrator.md"),
                "---\nname: orchestrator\nmodel: opus\n---\n\nYou are the orchestrator.\n".into(),
            ),
            (
                PathBuf::from("/inst/agents/orchestrator.md"),
                "---\na: b\n---\nInstalled body".into(),
            ),
            (
                PathBuf::from("/home/u/.claude/plugins/installed_plugins.json"),
                r#"{"plugins":{"awm@awm":[{"installPath":"/inst"}]}}"#.into(),
            ),
        ]);
        let read = |p: &Path| files.get(p).cloned();
        let home = Path::new("/home/u");
        assert_eq!(
            load_orchestrator_body(Some(Path::new("/pd")), None, home, &read).as_deref(),
            Some("You are the orchestrator.")
        );
        assert_eq!(
            load_orchestrator_body(None, None, home, &read).as_deref(),
            Some("Installed body")
        );
        assert_eq!(
            load_orchestrator_body(None, None, Path::new("/nobody"), &read),
            None
        );
        assert_eq!(
            installed_plugins_path(Some(" /cfg "), home),
            PathBuf::from("/cfg/plugins/installed_plugins.json")
        );
    }
}
