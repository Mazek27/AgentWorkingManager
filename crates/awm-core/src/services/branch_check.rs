//! "Commit on the default branch" check for `update_task` done / in_review (`services/branch-check.ts`, CONTRACT
//! "Branch warning"). It only ever produces a warning string: any error, timeout or missing repo gives `None`, never a
//! failure. GitHub is reached through the small [`BranchSource`] seam (the GitHub client is a different ticket), the
//! shared rate-limit pause through commit_meta's [`RatePause`].

use super::commit_meta::{GhError, RatePause, effective_github_repo};
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::pr_status::pause_error;
use awm_db::BoxFut;
use awm_db::repo::branch_check as repo;
use chrono::Utc;
use serde_json::json;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Whole check is bounded to this many ms.
pub const BRANCH_CHECK_TIMEOUT_MS: u64 = 3000;
/// At most this many commits (the most recent ones) are checked.
pub const BRANCH_CHECK_MAX_COMMITS: usize = 20;
/// The default branch of a repo is cached this long.
pub const DEFAULT_BRANCH_TTL_MS: i64 = 10 * 60_000;
const LISTED: usize = 5;

/// The GitHub calls of the check (`getDefaultBranch`, `isCommitOnBranch` of the client).
pub trait BranchSource: Send + Sync {
    fn get_default_branch<'a>(&'a self, repo: &'a str) -> BoxFut<'a, Result<String, GhError>>;
    /// True when `sha` is reachable from `branch`; false when it is not or GitHub does not know the commit.
    fn is_commit_on_branch<'a>(
        &'a self,
        repo: &'a str,
        branch: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<bool, GhError>>;
}

/// Settings (inject with `Services::with_config`): clock (epoch ms) and time budget, for tests.
#[derive(Clone, Default)]
pub struct BranchCheckConfig {
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub timeout_ms: Option<u64>,
}

struct Verdict {
    branch: String,
    missing: Vec<String>,
}

/// The warning text for commits missing from `branch` (None when none).
pub fn branch_warning_text(missing: &[String], branch: &str) -> Option<String> {
    if missing.is_empty() {
        return None;
    }
    let shown: Vec<String> = missing
        .iter()
        .take(LISTED)
        .map(|s| s.chars().take(7).collect())
        .collect();
    let more = if missing.len() > shown.len() {
        format!(", +{} more", missing.len() - shown.len())
    } else {
        String::new()
    };
    Some(format!(
        "{} linked commit(s) not on the default branch {branch}: {}{more} (unpushed or unmerged). Push and merge them, or explain in add_note.",
        missing.len(),
        shown.join(", ")
    ))
}

/// One hardened git call: `Ok((exit code, trimmed stdout))` (stdout only on code 0), `Err` for a spawn failure, a
/// signal or the timeout. `root` is client-supplied: config keys that run programs (fsmonitor, hooks, pager) and the
/// system config are neutralised.
fn git_blocking(root: &str, args: &[String], timeout_ms: i64) -> io::Result<(i32, String)> {
    let mut child = Command::new("git")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.pager=cat",
            "-C",
            root,
        ])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(50) as u64);
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::new(io::ErrorKind::TimedOut, "git timed out"));
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let Some(code) = status.code() else {
        return Err(io::Error::other("git was killed by a signal"));
    };
    let mut out = String::new();
    if code == 0
        && let Some(mut so) = child.stdout.take()
    {
        let _ = so.read_to_string(&mut out);
    }
    Ok((code, out.trim().to_string()))
}

async fn git(root: &str, args: &[&str], timeout_ms: i64) -> io::Result<(i32, String)> {
    let root = root.to_string();
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    tokio::task::spawn_blocking(move || git_blocking(&root, &args, timeout_ms))
        .await
        .map_err(io::Error::other)?
}

#[derive(Clone)]
pub struct BranchCheckService {
    ctx: ServiceContext,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    budget_ms: u64,
    branches: Arc<Mutex<HashMap<String, (String, i64)>>>,
}

impl Service for BranchCheckService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<BranchCheckConfig>();
        Self {
            ctx: svc.ctx().clone(),
            clock: cfg
                .now
                .clone()
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
            budget_ms: cfg.timeout_ms.unwrap_or(BRANCH_CHECK_TIMEOUT_MS),
            branches: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl BranchCheckService {
    async fn default_branch(
        &self,
        source: &dyn BranchSource,
        repo: &str,
    ) -> Result<String, GhError> {
        let now = (self.clock)();
        if let Some((branch, at)) = self.branches.lock().expect("branch cache").get(repo)
            && now - at < DEFAULT_BRANCH_TTL_MS
        {
            return Ok(branch.clone());
        }
        let branch = source.get_default_branch(repo).await?;
        self.branches
            .lock()
            .expect("branch cache")
            .insert(repo.to_string(), (branch.clone(), (self.clock)()));
        Ok(branch)
    }

    /// `None` = GitHub is not configured / disabled (use the local fallback); `Err` on any other failure.
    async fn via_github(
        &self,
        source: &dyn BranchSource,
        pause: &dyn RatePause,
        repo: &str,
        shas: &[String],
    ) -> Result<Option<Verdict>, GhError> {
        if pause.is_paused((self.clock)()) {
            return Err(pause_error(pause));
        }
        let branch = match self.default_branch(source, repo).await {
            Ok(b) => b,
            Err(e) if e.code == "not_configured" || e.code == "disabled" => return Ok(None),
            Err(e) => return Err(e),
        };
        let mut missing = Vec::new();
        for sha in shas {
            if !source.is_commit_on_branch(repo, &branch, sha).await? {
                missing.push(sha.clone());
            }
        }
        Ok(Some(Verdict { branch, missing }))
    }

    async fn via_git(&self, root: &str, shas: &[String], deadline: i64) -> Result<Verdict, String> {
        let left = || deadline - (self.clock)();
        let e = |x: io::Error| x.to_string();
        let mut reference: Option<String> = None;
        let head = git(
            root,
            &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"],
            left(),
        )
        .await
        .map_err(e)?;
        if head.0 == 0 && !head.1.is_empty() {
            reference = Some(
                head.1
                    .strip_prefix("refs/remotes/")
                    .unwrap_or(&head.1)
                    .to_string(),
            );
        }
        let cands: Vec<String> = match &reference {
            Some(r) => vec![r.clone()],
            None => vec!["origin/main".into(), "main".into()],
        };
        reference = None;
        for cand in cands {
            let spec = format!("{cand}^{{commit}}");
            let r = git(root, &["rev-parse", "--verify", "-q", &spec], left())
                .await
                .map_err(e)?;
            if r.0 == 0 {
                reference = Some(cand);
                break;
            }
        }
        let reference = reference.ok_or("no default branch ref")?;
        let mut missing = Vec::new();
        for sha in shas {
            let r = git(
                root,
                &["merge-base", "--is-ancestor", sha, &reference],
                left(),
            )
            .await
            .map_err(e)?;
            if r.0 == 1 {
                missing.push(sha.clone());
            } else if r.0 != 0 {
                crate::log::Logger::root().subsystem("branch-check").debug(
                    "branch check: git could not judge a commit",
                    json!({"sha": sha, "code": r.0}),
                );
            }
        }
        let branch = reference
            .strip_prefix("origin/")
            .unwrap_or(&reference)
            .to_string();
        Ok(Verdict { branch, missing })
    }

    /// The warning for `commits` (task plus subtask commits, oldest first) of `project_id`, or None.
    pub async fn check(
        &self,
        project_id: &str,
        commits: &[String],
        source: &dyn BranchSource,
        pause: &dyn RatePause,
    ) -> Option<String> {
        match self.check_inner(project_id, commits, source, pause).await {
            Ok(w) => w,
            Err(msg) => {
                crate::log::Logger::root()
                    .subsystem("branch-check")
                    .debug("branch check skipped", json!({"error": msg}));
                None
            }
        }
    }

    async fn check_inner(
        &self,
        project_id: &str,
        commits: &[String],
        source: &dyn BranchSource,
        pause: &dyn RatePause,
    ) -> Result<Option<String>, String> {
        let mut seen = std::collections::HashSet::new();
        let mut shas: Vec<String> = Vec::new();
        for c in commits {
            let sha = c.trim().to_lowercase();
            if (4..=64).contains(&sha.len())
                && sha.bytes().all(|b| b.is_ascii_hexdigit())
                && seen.insert(sha.clone())
            {
                shas.push(sha);
            }
        }
        let recent = &shas[shas.len().saturating_sub(BRANCH_CHECK_MAX_COMMITS)..];
        if recent.is_empty() {
            return Ok(None);
        }
        let mut conn = self
            .ctx
            .db
            .pool()
            .acquire()
            .await
            .map_err(|e| e.to_string())?;
        let project = repo::project_of(&mut conn, project_id)
            .await
            .map_err(|e| e.to_string())?;
        drop(conn);
        let Some((github_repo, repo_url, root_path)) = project else {
            return Ok(None);
        };
        let deadline = (self.clock)() + self.budget_ms as i64;
        let work = async {
            if let Some(gh_repo) =
                effective_github_repo(github_repo.as_deref(), repo_url.as_deref())
            {
                match self.via_github(source, pause, &gh_repo, recent).await {
                    Ok(Some(v)) => return Ok(Some(v)),
                    Ok(None) => {}
                    Err(err) => {
                        if err.code == "rate_limit" {
                            pause.pause(err.retry_at, (self.clock)());
                        }
                        return Err(err.message);
                    }
                }
            }
            match root_path {
                Some(root) if Path::new(&root).exists() => {
                    self.via_git(&root, recent, deadline).await.map(Some)
                }
                _ => Ok(None),
            }
        };
        let verdict = match tokio::time::timeout(Duration::from_millis(self.budget_ms), work).await
        {
            Ok(r) => r?,
            Err(_) => None,
        };
        Ok(verdict.and_then(|v| branch_warning_text(&v.missing, &v.branch)))
    }
}

#[cfg(test)]
mod tests;
