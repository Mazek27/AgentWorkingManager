//! Ported cases of `branch-check.test.ts`. The GitHub client is an in-memory fake: no network. The local-git cases run
//! the real `git` binary on throwaway repositories under the temp directory.

use super::*;
use crate::events::EventBus;
use crate::services::commit_meta::MemoryRatePause;
use crate::services::context::Actor;
use crate::services::projects::ProjectsService;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use std::collections::HashSet;
use std::path::PathBuf;

const SHA_A: &str = "8e43a55aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B: &str = "987eb08bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[derive(Default)]
struct Fake {
    /// Err for `get_default_branch`.
    branch_err: Option<GhError>,
    /// `get_default_branch` never answers.
    hang: bool,
    /// Err for `is_commit_on_branch`.
    commit_err: Option<GhError>,
    /// SHAs GitHub says are not on the branch.
    off_branch: HashSet<String>,
    branch_calls: usize,
    commit_calls: Vec<String>,
}

#[derive(Clone, Default)]
struct FakeGh(Arc<Mutex<Fake>>);

impl BranchSource for FakeGh {
    fn get_default_branch<'a>(&'a self, _repo: &'a str) -> BoxFut<'a, Result<String, GhError>> {
        Box::pin(async move {
            let (err, hang) = {
                let mut f = self.0.lock().unwrap();
                f.branch_calls += 1;
                (f.branch_err.clone(), f.hang)
            };
            if hang {
                std::future::pending::<()>().await;
            }
            err.map_or(Ok("main".to_string()), Err)
        })
    }
    fn is_commit_on_branch<'a>(
        &'a self,
        _repo: &'a str,
        _branch: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<bool, GhError>> {
        Box::pin(async move {
            let mut f = self.0.lock().unwrap();
            f.commit_calls.push(sha.to_string());
            if let Some(e) = &f.commit_err {
                return Err(e.clone());
            }
            Ok(!f.off_branch.contains(sha))
        })
    }
}

fn gh_err(code: &str, message: &str) -> GhError {
    GhError {
        code: code.into(),
        message: message.into(),
        retry_at: None,
    }
}

struct Fx {
    svc: Arc<BranchCheckService>,
    services: Arc<Services>,
    ctx: ServiceContext,
    gh: FakeGh,
    pause: MemoryRatePause,
}

async fn fx(timeout_ms: Option<u64>) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let services = Services::new(ctx.clone())
        .with_config(BranchCheckConfig {
            now: None,
            timeout_ms,
        })
        .start();
    Fx {
        svc: services.get::<BranchCheckService>(),
        services,
        ctx,
        gh: FakeGh::default(),
        pause: MemoryRatePause::default(),
    }
}

impl Fx {
    /// A project with the given repository columns; its id.
    async fn project(
        &self,
        github_repo: Option<&str>,
        repo_url: Option<&str>,
        root_path: Option<&str>,
    ) -> String {
        let n = crate::util::new_id();
        let p = self
            .services
            .get::<ProjectsService>()
            .create(
                serde_json::from_value(json!({"name": format!("p-{n}")})).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
        awm_db::query(
            "UPDATE projects SET github_repo = ?, repo_url = ?, root_path = ? WHERE id = ?",
        )
        .bind(github_repo)
        .bind(repo_url)
        .bind(root_path)
        .bind(&p.id)
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
        p.id
    }

    async fn check(&self, project_id: &str, commits: &[&str]) -> Option<String> {
        let commits: Vec<String> = commits.iter().map(|s| s.to_string()).collect();
        self.svc
            .check(project_id, &commits, &self.gh, &self.pause)
            .await
    }
}

// Ported from branch-check.test.ts "lists short SHAs, at most 5, then +N more"
#[test]
fn branch_warning_text_lists_short_shas() {
    assert_eq!(branch_warning_text(&[], "main"), None);
    assert_eq!(
        branch_warning_text(&[SHA_A.into(), SHA_B.into()], "main").unwrap(),
        "2 linked commit(s) not on the default branch main: 8e43a55, 987eb08 (unpushed or unmerged). Push and merge them, or explain in add_note."
    );
    let many: Vec<String> = (0..7).map(|i| format!("{i}abcdef0123")).collect();
    assert!(
        branch_warning_text(&many, "main")
            .unwrap()
            .contains("0abcdef, 1abcdef, 2abcdef, 3abcdef, 4abcdef, +2 more (unpushed")
    );
}

// Ported from branch-check.test.ts "no warning when every commit is on the default branch"
#[tokio::test]
async fn github_no_warning_when_all_on_branch() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    assert_eq!(f.check(&p, &[SHA_A, SHA_B]).await, None);
}

// Ported from branch-check.test.ts "warns about commits that are ahead / unknown (client says not on branch)"
#[tokio::test]
async fn github_warns_about_commits_not_on_branch() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    f.gh.0.lock().unwrap().off_branch.insert(SHA_B.into());
    assert_eq!(
        f.check(&p, &[SHA_A, SHA_B]).await.unwrap(),
        "1 linked commit(s) not on the default branch main: 987eb08 (unpushed or unmerged). Push and merge them, or explain in add_note."
    );
}

// Ported from branch-check.test.ts "caches the default branch and checks only the most recent 20 commits"
#[tokio::test]
async fn github_caches_branch_and_checks_last_20() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    let shas: Vec<String> = (0..30).map(|i| format!("{:040x}", i + 0x1000)).collect();
    let refs: Vec<&str> = shas.iter().map(String::as_str).collect();
    f.check(&p, &refs).await;
    f.check(&p, &refs).await;
    let g = f.gh.0.lock().unwrap();
    assert_eq!(g.branch_calls, 1);
    assert_eq!(g.commit_calls.len(), 40);
    assert!(g.commit_calls.contains(&shas[29]));
    assert!(!g.commit_calls.contains(&shas[9]));
}

// Ported from branch-check.test.ts "GitHub errors give no warning"
#[tokio::test]
async fn github_errors_give_no_warning() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    f.gh.0.lock().unwrap().commit_err = Some(gh_err("unreachable", "down"));
    assert_eq!(f.check(&p, &[SHA_A]).await, None);
}

// Ported from branch-check.test.ts "a hanging GitHub call is cut off by the time budget"
#[tokio::test]
async fn hanging_github_call_is_cut_off() {
    let f = fx(Some(50)).await;
    let p = f.project(Some("o/r"), None, None).await;
    f.gh.0.lock().unwrap().hang = true;
    assert_eq!(f.check(&p, &[SHA_A]).await, None);
}

// Ported from branch-check.test.ts "no commits, unknown project, or no repo and no root: no warning"
#[tokio::test]
async fn nothing_to_check_gives_no_warning() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    assert_eq!(f.check(&p, &[]).await, None);
    assert_eq!(f.check("nope", &[SHA_A]).await, None);
    let bare = f.project(None, None, None).await;
    assert_eq!(f.check(&bare, &[SHA_A]).await, None);
    assert!(f.gh.0.lock().unwrap().commit_calls.is_empty());
}

// The rate limit pause: no GitHub call while it is on, and a rate limit error starts it.
#[tokio::test]
async fn rate_limit_starts_and_honours_the_pause() {
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, None).await;
    f.gh.0.lock().unwrap().commit_err = Some(GhError {
        retry_at: Some(Utc::now().timestamp_millis() + 60_000),
        ..gh_err("rate_limit", "GitHub rate limit")
    });
    assert_eq!(f.check(&p, &[SHA_A]).await, None);
    assert!(f.pause.is_paused(Utc::now().timestamp_millis()));
    let before = f.gh.0.lock().unwrap().commit_calls.len();
    assert_eq!(f.check(&p, &[SHA_A]).await, None);
    assert_eq!(f.gh.0.lock().unwrap().commit_calls.len(), before);
}

// --- local git

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sh(cwd: &std::path::Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@t")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@t")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?} failed");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

struct Repos {
    _base: Dir,
    work: PathBuf,
    pushed: String,
    local: String,
}

fn repo_with_origin() -> Repos {
    let base = std::env::temp_dir().join(format!("awm-branch-{}", crate::util::new_id()));
    std::fs::create_dir_all(&base).unwrap();
    let guard = Dir(base.clone());
    let origin = base.join("origin.git");
    let work = base.join("work");
    sh(&base, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    sh(&base, &["clone", "-q", origin.to_str().unwrap(), "work"]);
    sh(&work, &["checkout", "-q", "-B", "main"]);
    std::fs::write(work.join("a.txt"), "a").unwrap();
    sh(&work, &["add", "."]);
    sh(&work, &["commit", "-q", "-m", "pushed"]);
    sh(&work, &["push", "-q", "-u", "origin", "main"]);
    let pushed = sh(&work, &["rev-parse", "HEAD"]);
    std::fs::write(work.join("b.txt"), "b").unwrap();
    sh(&work, &["add", "."]);
    sh(&work, &["commit", "-q", "-m", "local only"]);
    let local = sh(&work, &["rev-parse", "HEAD"]);
    Repos {
        _base: guard,
        work,
        pushed,
        local,
    }
}

// Ported from branch-check.test.ts "warns about the unpushed commit, not the pushed one"
#[tokio::test]
async fn git_warns_about_the_unpushed_commit() {
    let r = repo_with_origin();
    let f = fx(None).await;
    let p = f.project(None, None, r.work.to_str()).await;
    assert_eq!(f.check(&p, &[&r.pushed]).await, None);
    assert_eq!(
        f.check(&p, &[&r.pushed, &r.local]).await.unwrap(),
        format!(
            "1 linked commit(s) not on the default branch main: {} (unpushed or unmerged). Push and merge them, or explain in add_note.",
            &r.local[..7]
        )
    );
    assert_eq!(f.gh.0.lock().unwrap().branch_calls, 0);
}

// Ported from branch-check.test.ts "falls back to git when GitHub is not configured"
#[tokio::test]
async fn git_fallback_when_github_is_not_configured() {
    let r = repo_with_origin();
    let f = fx(None).await;
    let p = f.project(Some("o/r"), None, r.work.to_str()).await;
    f.gh.0.lock().unwrap().branch_err = Some(gh_err("not_configured", "no token"));
    assert!(
        f.check(&p, &[&r.local])
            .await
            .unwrap()
            .contains("not on the default branch main")
    );
}

// Ported from branch-check.test.ts "a hostile .git/config (fsmonitor, hooksPath) runs no code"
#[tokio::test]
async fn hostile_git_config_runs_no_code() {
    use std::os::unix::fs::PermissionsExt;
    let r = repo_with_origin();
    let marker = r.work.join("..").join("pwned");
    let script = r.work.join("..").join("evil.sh");
    std::fs::write(
        &script,
        format!("#!/bin/sh\ntouch \"{}\"\n", marker.display()),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    sh(
        &r.work,
        &["config", "core.fsmonitor", script.to_str().unwrap()],
    );
    sh(&r.work, &["config", "core.pager", script.to_str().unwrap()]);
    let f = fx(None).await;
    let p = f.project(None, None, r.work.to_str()).await;
    assert!(
        f.check(&p, &[&r.local])
            .await
            .unwrap()
            .contains("not on the default branch main")
    );
    assert!(!marker.exists());
}

// Ported from branch-check.test.ts "a path that is not a git repo gives no warning"
#[tokio::test]
async fn path_that_is_not_a_repo_gives_no_warning() {
    let dir = std::env::temp_dir().join(format!("awm-nogit-{}", crate::util::new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let _guard = Dir(dir.clone());
    let f = fx(None).await;
    let p = f.project(None, None, dir.to_str()).await;
    assert_eq!(f.check(&p, &[SHA_A]).await, None);
}
