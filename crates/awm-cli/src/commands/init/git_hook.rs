//! `awm init --git-hook`: a git `post-commit` hook that runs `awm task link-commit` (`cli/git-hook.ts`). Pure helpers
//! (marker parsing, hook block merge / remove) plus the file install / remove. The hook never fails or slows a commit.

use awm_shared::helpers::task_key::find_task_keys;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

pub const HOOK_START: &str = "# >>> awm post-commit >>>";
pub const HOOK_END: &str = "# <<< awm post-commit <<<";
const SHEBANG: &str = "#!/bin/sh";

static REF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[awm:([A-Za-z0-9_-]{4,32})\]|\[([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8})\]")
        .unwrap()
});

/// Task references of a commit: every `[awm:<taskId>]` and `[KEY-12]` marker of the message (deduplicated, in order of
/// appearance; keys upper-cased), else the first task key found in the branch name.
pub fn parse_commit_refs(message: &str, branch: &str) -> Vec<String> {
    let mut refs: Vec<String> = Vec::new();
    for m in REF_RE.captures_iter(message) {
        let r = m
            .get(1)
            .map_or_else(|| m[2].to_uppercase(), |g| g.as_str().to_string());
        if !refs.contains(&r) {
            refs.push(r);
        }
    }
    if !refs.is_empty() {
        return refs;
    }
    find_task_keys(branch).into_iter().take(1).collect()
}

fn q(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '"' | '\\' | '$' | '`') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `"<exe>"` of this binary, quoted for the hook script (the Node CLI writes `node "<cli.js>"` here).
pub fn default_invocation() -> String {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("awm"));
    format!("\"{}\"", q(&exe.display().to_string()))
}

/// The block between the markers; `url` is the REST base URL baked in, overridable at run time with env `AWM_URL`,
/// then `AWM_MCP_URL`. `invocation` is the already-quoted command that runs the CLI.
pub fn hook_block(invocation: &str, url: &str) -> String {
    [
        HOOK_START.to_string(),
        "# Links this commit to its AWM task ([awm:<id>] / [KEY-12] in the message, or the key in the branch name)."
            .to_string(),
        format!(
            "{invocation} task link-commit --url \"${{AWM_URL:-${{AWM_MCP_URL:-{}}}}}\" >/dev/null 2>&1 || true",
            q(url)
        ),
        HOOK_END.to_string(),
    ]
    .join("\n")
}

/// Inserts or replaces the AWM block in a hook file's text, keeping everything else. Idempotent.
pub fn merge_hook_block(existing: Option<&str>, block: &str) -> String {
    let Some(existing) = existing.filter(|e| !e.trim().is_empty()) else {
        return format!("{SHEBANG}\n\n{block}\n");
    };
    let start = existing.find(HOOK_START);
    let end = existing.find(HOOK_END);
    if let (Some(s), Some(e)) = (start, end)
        && e > s
    {
        return format!(
            "{}{block}{}",
            &existing[..s],
            &existing[e + HOOK_END.len()..]
        );
    }
    format!("{}\n\n{block}\n", existing.trim_end_matches('\n'))
}

/// Removes the AWM block; the text is None when only a shebang / blank lines would be left (delete the file).
pub fn remove_hook_block(existing: &str) -> (Option<String>, bool) {
    let (Some(start), Some(end)) = (existing.find(HOOK_START), existing.find(HOOK_END)) else {
        return (Some(existing.to_string()), false);
    };
    if end < start {
        return (Some(existing.to_string()), false);
    }
    let head = format!("{}\n", existing[..start].trim_end_matches('\n'));
    let tail = existing[end + HOOK_END.len()..].trim_start_matches('\n');
    let rest = format!("{head}{tail}").trim_start_matches('\n').to_string();
    let meaningful = rest
        .split('\n')
        .any(|l| !l.trim().is_empty() && !l.starts_with("#!"));
    if !meaningful {
        return (None, true);
    }
    (Some(format!("{}\n", rest.trim_end_matches('\n'))), true)
}

/// Runs git with a timeout; None when it fails, times out or cannot start.
pub fn run_git(cwd: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = std::io::Read::read_to_end(&mut pipe, &mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let out = reader.join().ok()?;
    status.filter(|s| s.success())?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// `git rev-parse --git-path hooks` in `dir` as an absolute path (honours core.hooksPath and worktrees).
pub fn git_hooks_dir(cwd: &Path, target: &str) -> Result<PathBuf, String> {
    let dir = super::settings::resolve_path(cwd, target);
    let out = run_git(
        &dir,
        &["rev-parse", "--git-path", "hooks"],
        Duration::from_secs(5),
    )
    .ok_or_else(|| format!("Not a git repository: {target}"))?;
    Ok(super::settings::resolve_path(&dir, out.trim()))
}

/// MCP endpoint or REST URL -> REST base URL (no trailing `/` or `/mcp`).
pub fn rest_base_url(url: &str) -> String {
    let t = url.trim().trim_end_matches('/');
    t.strip_suffix("/mcp").unwrap_or(t).to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitHookAction {
    Created,
    Updated,
    Unchanged,
    Removed,
    Deleted,
    Absent,
}

#[derive(Debug, Clone)]
pub struct GitHookResult {
    pub path: PathBuf,
    pub action: GitHookAction,
}

#[cfg(unix)]
fn make_executable(file: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn make_executable(_file: &Path) -> std::io::Result<()> {
    Ok(())
}

fn io_err(file: &Path, e: &std::io::Error) -> String {
    format!("{}: {e}", file.display())
}

fn read_text(file: &Path) -> Result<String, String> {
    let bytes = std::fs::read(file).map_err(|e| io_err(file, &e))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn install_git_hook(
    cwd: &Path,
    target: &str,
    url: &str,
    invocation: &str,
) -> Result<GitHookResult, String> {
    let dir = git_hooks_dir(cwd, target)?;
    let file = dir.join("post-commit");
    let existed = file.exists();
    let before = if existed {
        Some(read_text(&file)?)
    } else {
        None
    };
    let after = merge_hook_block(
        before.as_deref(),
        &hook_block(invocation, &rest_base_url(url)),
    );
    let same = before.as_deref() == Some(after.as_str());
    if !same {
        std::fs::create_dir_all(&dir).map_err(|e| io_err(&dir, &e))?;
        std::fs::write(&file, &after).map_err(|e| io_err(&file, &e))?;
    }
    make_executable(&file).map_err(|e| io_err(&file, &e))?;
    let action = match (existed, same) {
        (false, _) => GitHookAction::Created,
        (true, true) => GitHookAction::Unchanged,
        (true, false) => GitHookAction::Updated,
    };
    Ok(GitHookResult { path: file, action })
}

pub fn remove_git_hook(cwd: &Path, target: &str) -> Result<GitHookResult, String> {
    let file = git_hooks_dir(cwd, target)?.join("post-commit");
    let done = |action| {
        Ok(GitHookResult {
            path: file.clone(),
            action,
        })
    };
    if !file.exists() {
        return done(GitHookAction::Absent);
    }
    match remove_hook_block(&read_text(&file)?) {
        (_, false) => done(GitHookAction::Absent),
        (None, true) => {
            std::fs::remove_file(&file).map_err(|e| io_err(&file, &e))?;
            done(GitHookAction::Deleted)
        }
        (Some(t), true) => {
            std::fs::write(&file, t).map_err(|e| io_err(&file, &e))?;
            done(GitHookAction::Removed)
        }
    }
}

pub fn git_hook_lines(r: &GitHookResult) -> Vec<String> {
    let p = r.path.display();
    match r.action {
        GitHookAction::Created | GitHookAction::Updated => vec![format!(
            "Wrote ({}) {p} (AWM post-commit hook: links commits by [awm:<id>] / [KEY-12] / branch key)",
            if r.action == GitHookAction::Created {
                "created"
            } else {
                "updated"
            }
        )],
        GitHookAction::Unchanged => vec![format!("Unchanged {p} (AWM post-commit hook)")],
        GitHookAction::Removed => vec![format!("Removed the AWM block from {p}")],
        GitHookAction::Deleted => vec![format!(
            "Removed the AWM block from {p}; file deleted (nothing else left)"
        )],
        GitHookAction::Absent => vec![format!("{p}: no AWM post-commit hook (nothing to remove)")],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refs_from_message_then_branch() {
        assert_eq!(
            parse_commit_refs(
                "fix [awm:AbCd1234] and [awm-12] [AWM-7] [awm:AbCd1234]",
                "x"
            ),
            vec!["AbCd1234", "AWM-12", "AWM-7"]
        );
        assert_eq!(
            parse_commit_refs("no marker [a] [awm:abc]", "feat/awm-9-thing"),
            vec!["AWM-9"]
        );
        assert!(parse_commit_refs("", "main").is_empty());
    }

    #[test]
    fn merge_and_remove_are_inverse_and_idempotent() {
        let block = hook_block("\"/x/awm\"", "http://h:1");
        assert!(block.contains(
            "\"/x/awm\" task link-commit --url \"${AWM_URL:-${AWM_MCP_URL:-http://h:1}}\" >/dev/null 2>&1 || true"
        ));
        let fresh = merge_hook_block(None, &block);
        assert!(fresh.starts_with("#!/bin/sh\n\n# >>> awm post-commit >>>"));
        assert_eq!(merge_hook_block(Some(&fresh), &block), fresh);
        assert_eq!(remove_hook_block(&fresh), (None, true));
        let foreign = "#!/bin/sh\necho mine\n";
        let both = merge_hook_block(Some(foreign), &block);
        assert_eq!(remove_hook_block(&both), (Some(foreign.to_string()), true));
        assert_eq!(
            remove_hook_block(foreign),
            (Some(foreign.to_string()), false)
        );
    }

    #[test]
    fn quoting_escapes_shell_specials() {
        assert_eq!(q("a\"b\\c$d`e"), "a\\\"b\\\\c\\$d\\`e");
        assert_eq!(rest_base_url(" http://h:1/mcp/ "), "http://h:1");
    }
}
