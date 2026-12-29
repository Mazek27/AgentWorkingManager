//! The part of `plugin/hooks/scripts/gates.mjs` that the skill commands use: running git, HEAD and worktree state,
//! glob matching and the state of the review gate.

use std::io::{ErrorKind, Read};
use std::process::{Child, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use regex_lite::Regex;
use serde_json::{Value, json};

use crate::js;

/// Default timeout of `git()`.
pub const GIT_TIMEOUT_MS: u64 = 10_000;
/// Default timeout of one git call made by the gate helpers.
pub const GATE_GIT_TIMEOUT_MS: u64 = 5000;
const GIT_OUTPUT_MAX: u64 = 16 * 1024 * 1024;

/// A git invocation failed (the first line of git's stderr), or git is missing.
#[derive(Debug, Clone, PartialEq)]
pub struct GitError(pub String);

/// `git -c core.quotepath=off <args>` in `cwd`, stdout as text.
pub fn git(args: &[&str], cwd: &str) -> Result<String, GitError> {
    git_within(args, cwd, GIT_TIMEOUT_MS)
}

fn read_all(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        if let Some(pipe) = pipe {
            let _ = pipe.take(GIT_OUTPUT_MAX + 1).read_to_end(&mut out);
        }
        let _ = tx.send(out);
    });
    rx
}

fn wait_until(child: &mut Child, until: Instant) -> Option<ExitStatus> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(1)),
            _ => return None,
        }
    }
}

/// `git()` with another timeout.
pub fn git_within(args: &[&str], cwd: &str, timeout_ms: u64) -> Result<String, GitError> {
    let mut command = crate::identity::read_only_git();
    command
        .args(["-c", "core.quotepath=off"])
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
    let until = Instant::now() + Duration::from_millis(timeout_ms);
    let mut child = command.spawn().map_err(|e| {
        GitError(if e.kind() == ErrorKind::NotFound {
            "git not found".to_owned()
        } else {
            format!("spawnSync git {e}")
        })
    })?;
    let stdout = read_all(child.stdout.take());
    let stderr = read_all(child.stderr.take());
    // Read before the wait: git blocks on a full pipe.
    let out = stdout
        .recv_timeout(until.saturating_duration_since(Instant::now()))
        .ok();
    let too_big = out
        .as_ref()
        .is_some_and(|o| o.len() as u64 > GIT_OUTPUT_MAX);
    let status = match &out {
        Some(_) if !too_big => wait_until(&mut child, until),
        _ => None,
    };
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if let (Some(out), Some(status)) = (out, status)
        && status.success()
    {
        return Ok(String::from_utf8_lossy(&out).into_owned());
    }
    // A grandchild that outlives git can hold the pipe open.
    let err = stderr
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();
    let err = String::from_utf8_lossy(&err);
    let first = err.split('\n').map(js::trim).find(|l| !l.is_empty());
    Err(GitError(match first {
        Some(line) => line.to_owned(),
        None if too_big => "spawnSync git ENOBUFS".to_owned(),
        None if status.is_none() => {
            format!("git {} timed out", args.first().copied().unwrap_or(""))
        }
        None => format!(
            "Command failed: git -c core.quotepath=off {}",
            args.join(" ")
        ),
    }))
}

/// A full commit id: 40 hex digits, or 64 in a SHA-256 repository.
pub fn is_full_sha(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The full sha of HEAD; an error also without commits.
pub fn head_sha(cwd: &str) -> Result<String, GitError> {
    let args = ["rev-parse", "--verify", "HEAD^{commit}"];
    let out = git_within(&args, cwd, GATE_GIT_TIMEOUT_MS)?;
    let sha = js::trim(&out);
    if !is_full_sha(sha) {
        return Err(GitError(format!("unexpected HEAD sha: {sha}")));
    }
    Ok(sha.to_owned())
}

/// True when tracked files have uncommitted changes; untracked files do not count.
pub fn is_dirty(cwd: &str) -> Result<bool, GitError> {
    let args = ["status", "--porcelain", "--untracked-files=no"];
    Ok(!js::trim(&git_within(&args, cwd, GATE_GIT_TIMEOUT_MS)?).is_empty())
}

const MAX_BRACE_EXPANSIONS: usize = 64;

/// Index of the `}` closing the `{` at `open` (nesting and `\` escapes respected).
fn closing_brace(glob: &[char], open: usize) -> Option<usize> {
    let mut depth = 0;
    let mut i = open;
    while i < glob.len() {
        match glob[i] {
            '\\' => i += 1,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The inside of a brace group split at its top-level commas.
fn brace_parts(inner: &[char]) -> Vec<&[char]> {
    let mut parts = Vec::new();
    let (mut depth, mut start, mut i) = (0, 0, 0);
    while i < inner.len() {
        match inner[i] {
            '\\' => i += 1,
            '{' => depth += 1,
            '}' => depth -= 1,
            ',' if depth == 0 => {
                parts.push(&inner[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&inner[start..]);
    parts
}

/// `{a,b}` groups expanded (nested too); a group without a comma stays literal.
fn expand_braces(glob: &[char]) -> Vec<Vec<char>> {
    let mut i = 0;
    while i < glob.len() {
        if glob[i] == '\\' {
            i += 2;
            continue;
        }
        if glob[i] != '{' {
            i += 1;
            continue;
        }
        let Some(close) = closing_brace(glob, i) else {
            break;
        };
        let parts = brace_parts(&glob[i + 1..close]);
        if parts.len() < 2 {
            i += 1;
            continue;
        }
        let mut out = Vec::new();
        for tail in expand_braces(&glob[close + 1..]) {
            for part in &parts {
                for p in expand_braces(part) {
                    out.push([&glob[..i], &p, &tail].concat());
                    if out.len() >= MAX_BRACE_EXPANSIONS {
                        return out;
                    }
                }
            }
        }
        return out;
    }
    vec![glob.to_vec()]
}

fn push_escaped(src: &mut String, c: char) {
    if r"\^$.*+?()[]{}|".contains(c) {
        src.push('\\');
    }
    src.push(c);
}

/// Regex source of one brace-free glob, anchored by the caller.
fn glob_source(glob: &[char]) -> String {
    let mut src = String::new();
    let mut i = 0;
    while i < glob.len() {
        let c = glob[i];
        if c == '\\' {
            if let Some(&next) = glob.get(i + 1) {
                push_escaped(&mut src, next);
            }
            i += 2;
        } else if c == '*' {
            let end = i + glob[i..].iter().take_while(|&&c| c == '*').count();
            let whole_segment = end - i > 1 && (i == 0 || glob[i - 1] == '/');
            if whole_segment && end == glob.len() {
                src.push_str(r"[^\n\r\u{2028}\u{2029}]*"); // JavaScript's `.*`
                i = end;
            } else if whole_segment && glob[end] == '/' {
                src.push_str("(?:[^/]+/)*");
                i = end + 1;
            } else {
                src.push_str("[^/]*");
                i = end;
            }
        } else if c == '?' {
            src.push_str("[^/]");
            i += 1;
        } else if let Some(end) = (c == '[').then(|| closing_bracket(glob, i)).flatten() {
            let mut body = &glob[i + 1..end];
            src.push('[');
            if let Some(rest) = body.strip_prefix(&['!']).or(body.strip_prefix(&['^'])) {
                body = rest;
                // No lookahead in regex-lite; `/` in the class says the same.
                src.push_str("^/");
                if body.first() == Some(&'-') {
                    src.push('\\'); // else a range from `/`
                }
            }
            for &c in body {
                if r"\[]&~".contains(c) {
                    src.push('\\');
                }
                src.push(c);
            }
            src.push(']');
            i = end + 1;
        } else {
            push_escaped(&mut src, c);
            i += 1;
        }
    }
    src
}

/// The `]` of the class opened at `open`; one right after the opening (or the negation) is literal.
fn closing_bracket(glob: &[char], open: usize) -> Option<usize> {
    let mut j = open + 1;
    if matches!(glob.get(j), Some('!' | '^')) {
        j += 1;
    }
    if glob.get(j) == Some(&']') {
        j += 1;
    }
    (j..glob.len()).find(|&j| glob[j] == ']')
}

/// Without leading `./` and `/`.
fn from_root(mut p: &str) -> &str {
    while let Some(rest) = p.strip_prefix("./") {
        p = rest;
    }
    p.trim_start_matches('/')
}

/// The regex of a gate glob, matched against repo-relative `/` paths: `**`, `*`, `?`, `{a,b}`, `[...]`, `\` escapes. A
/// pattern without `/` matches the basename at any depth, a trailing `/` means everything below.
pub fn glob_to_regex(glob: &str) -> Result<Regex, String> {
    let glob: Vec<char> = js::trim(glob).chars().collect();
    let alternatives: Vec<String> = expand_braces(&glob)
        .into_iter()
        .map(|g| {
            let g: String = g.into_iter().collect();
            let mut p = from_root(&g).to_owned();
            if p.ends_with('/') {
                p.push_str("**");
            }
            let src = glob_source(&p.chars().collect::<Vec<_>>());
            if p.contains('/') {
                src
            } else {
                format!("(?:[^/]+/)*{src}")
            }
        })
        .collect();
    Regex::new(&format!("^(?:{})$", alternatives.join("|"))).map_err(|e| e.to_string())
}

/// True when the repo-relative `path` matches one of `globs` (non-strings and empty globs are skipped).
pub fn matches_any(path: &str, globs: &[Value]) -> Result<bool, String> {
    let path = path.replace('\\', "/");
    let path = from_root(&path);
    for glob in globs.iter().filter_map(Value::as_str) {
        if !js::trim(glob).is_empty() && glob_to_regex(glob)?.is_match(path) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The reviewer models the plugin knows (REVIEW_MODELS in @awm/shared).
pub const REVIEW_MODELS: [&str; 4] = ["haiku", "sonnet", "opus", "fable"];

/// Number of the task's open `review:` subtasks.
pub fn open_review_subtasks(task: &Value) -> usize {
    let open = |s: &&Value| {
        s["title"]
            .as_str()
            .is_some_and(|t| t.starts_with("review: "))
            && s["status"] != "done"
            && !js::truthy(&s["deletedAt"])
    };
    task["subtasks"]
        .as_array()
        .map_or(0, |all| all.iter().filter(open).count())
}

/// Freshness of a recorded review, checked in this order: none, failed, dirty, stale, open-findings, ok. `sha` = HEAD,
/// or `None` to skip the checks of the current tree.
pub fn review_state(record: &Value, open: usize, sha: Option<&str>, dirty: bool) -> &'static str {
    if !record.is_object() && !record.is_array() {
        "none"
    } else if record["verdict"] == "fail" {
        "failed"
    } else if record["dirty"] == true || (dirty && sha.is_some()) {
        "dirty"
    } else if sha.is_some_and(|sha| record["sha"] != sha) {
        "stale"
    } else if open > 0 {
        "open-findings"
    } else {
        "ok"
    }
}

/// `review_state` plus the gate's forced model: `{state, model?, problem?}`. `problem` names a forced model this plugin
/// does not know, which no review it starts can satisfy.
pub fn review_gate_state(
    review: &Value,
    record: &Value,
    open: usize,
    sha: Option<&str>,
    dirty: bool,
) -> Value {
    let mut state = review_state(record, open, sha, dirty);
    let model = &review["model"];
    if model.is_null() {
        return json!({ "state": state });
    }
    if state == "ok" && record["model"] != *model {
        state = "wrong-model";
    }
    if state == "ok" || REVIEW_MODELS.iter().any(|m| model == m) {
        return json!({ "state": state, "model": model });
    }
    let problem = format!(
        "the project's review gate forces model {}, which this plugin does not know ({}): update the awm plugin, do not review on another model",
        js::string(model),
        REVIEW_MODELS.join(", ")
    );
    json!({ "state": state, "model": model, "problem": problem })
}
