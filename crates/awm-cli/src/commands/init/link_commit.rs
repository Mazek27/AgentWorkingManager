//! `awm task link-commit` (`cli/link-commit.ts`): links a git commit to the task(s) named by its message markers or
//! branch. Called by the git post-commit hook, so it never fails: exit code 0 always. The `task` command group
//! (AWM-763) calls [`run_link_commit`] from its `link-commit` subcommand (`--rev <rev>` plus the common options).

use super::git_hook::{parse_commit_refs, run_git};
use crate::client::{Api, ApiRequest, CliContext, CommonOptions, Method};
use serde_json::{Value, json};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

pub const LINK_COMMIT_TIMEOUT_MS: u64 = 2000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInfo {
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub committed_at: String,
    pub message: String,
    pub branch: String,
}

#[allow(dead_code)] // called by the `task` group (AWM-763) once its link-commit subcommand is wired
/// Reads `rev` and the current branch with git; None when git fails.
pub fn read_commit(cwd: &Path, rev: &str) -> Option<CommitInfo> {
    let out = run_git(
        cwd,
        &["log", "-1", "--format=%H%x00%s%x00%an%x00%cI%x00%B", rev],
        Duration::from_secs(3),
    )?;
    let mut parts = out.split('\0');
    let mut next = || parts.next().unwrap_or("").to_string();
    let (sha, subject, author, committed_at) = (next(), next(), next(), next());
    let message = parts.collect::<Vec<_>>().join("\0");
    let branch = run_git(
        cwd,
        &["rev-parse", "--abbrev-ref", "HEAD"],
        Duration::from_secs(3),
    )
    .unwrap_or_default()
    .trim()
    .to_string();
    Some(CommitInfo {
        sha: sha.trim().to_string(),
        subject,
        author,
        committed_at: committed_at.trim().to_string(),
        message,
        branch,
    })
}

/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn take_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Posts `info` to every task it references; never fails. Base URL: `--url` > `AWM_URL` > `AWM_MCP_URL` (`/mcp`
/// stripped) > default.
pub async fn link_commit(ctx: &CliContext, mut opts: CommonOptions, info: Option<CommitInfo>) {
    let Some(info) = info.filter(|i| !i.sha.is_empty()) else {
        return;
    };
    let refs = parse_commit_refs(&info.message, &info.branch);
    if refs.is_empty() {
        return;
    }
    if opts.url.as_deref().is_none_or(str::is_empty) {
        opts.url = ctx
            .var("AWM_URL")
            .or_else(|| ctx.var("AWM_MCP_URL"))
            .map(str::to_string);
    }
    let api = Api::new(ctx, &opts, Duration::from_millis(LINK_COMMIT_TIMEOUT_MS));
    let mut meta = serde_json::Map::new();
    meta.insert("sha".into(), json!(info.sha));
    if !info.subject.is_empty() {
        meta.insert("subject".into(), json!(take_chars(&info.subject, 300)));
    }
    if !info.author.is_empty() {
        meta.insert("author".into(), json!(take_chars(&info.author, 200)));
    }
    if !info.committed_at.is_empty() {
        meta.insert("committedAt".into(), json!(info.committed_at));
    }
    let short = take_chars(&info.sha, 7);
    for r in refs {
        let req = ApiRequest::with(
            Method::Post,
            format!("/api/tasks/{}/links", encode_component(&r)),
            json!({"commits": [info.sha], "commitMeta": [Value::Object(meta.clone())]}),
        );
        match api.call::<Value>(req).await {
            Ok(_) => ctx.out(&format!("awm: linked {short} to {r}\n")),
            Err(e) => {
                let why = if e.status == Some(404) {
                    "task not found".to_string()
                } else {
                    e.message
                };
                ctx.err(&format!("awm: could not link {short} to {r}: {why}\n"));
            }
        }
    }
}

#[allow(dead_code)] // see read_commit
/// `awm task link-commit [--rev <rev>]`: always exit code 0 (a hook must not fail a commit).
pub async fn run_link_commit(ctx: &CliContext, opts: CommonOptions, rev: Option<&str>) -> ExitCode {
    let cwd = ctx.cwd.clone();
    let rev = rev.filter(|r| !r.is_empty()).unwrap_or("HEAD").to_string();
    // git runs blocking (with its own timeout): keep it off the async worker thread.
    let info = tokio::task::spawn_blocking(move || read_commit(&cwd, &rev))
        .await
        .ok()
        .flatten();
    link_commit(ctx, opts, info).await;
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn component_encoding_matches_encode_uri_component() {
        assert_eq!(encode_component("AWM-12_a.b"), "AWM-12_a.b");
        assert_eq!(encode_component("a b/é"), "a%20b%2F%C3%A9");
    }

    #[tokio::test]
    async fn without_refs_nothing_is_posted_and_the_exit_is_zero() {
        let err = Arc::new(Mutex::new(String::new()));
        let mut ctx = CliContext::from_process();
        let sink = err.clone();
        ctx.stderr = Arc::new(move |t| sink.lock().unwrap().push_str(t));
        let info = CommitInfo {
            sha: "abcdef0123".into(),
            subject: "s".into(),
            author: "a".into(),
            committed_at: String::new(),
            message: "no marker".into(),
            branch: "main".into(),
        };
        link_commit(&ctx, CommonOptions::default(), Some(info)).await;
        link_commit(&ctx, CommonOptions::default(), None).await;
        assert_eq!(*err.lock().unwrap(), "");
    }

    #[tokio::test]
    async fn an_unreachable_server_is_reported_but_never_fails() {
        let err = Arc::new(Mutex::new(String::new()));
        let mut ctx = CliContext::from_process();
        let sink = err.clone();
        ctx.stderr = Arc::new(move |t| sink.lock().unwrap().push_str(t));
        ctx.env.clear();
        let info = CommitInfo {
            sha: "abcdef0123".into(),
            subject: "s".into(),
            author: "a".into(),
            committed_at: String::new(),
            message: "x [AWM-1]".into(),
            branch: "main".into(),
        };
        let opts = CommonOptions {
            url: Some("http://127.0.0.1:1".into()),
            ..CommonOptions::default()
        };
        link_commit(&ctx, opts, Some(info)).await;
        let text = err.lock().unwrap().clone();
        assert!(
            text.starts_with("awm: could not link abcdef0 to AWM-1: AWM server not reachable"),
            "{text}"
        );
    }
}
