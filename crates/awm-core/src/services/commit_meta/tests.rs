//! Ported cases of `commit-meta.test.ts` and `commit-meta-job.test.ts`. `TaskDetail.commitMeta` is not wired in the
//! Rust tasks service yet (`tasks/read.rs` stand-in), so the stored rows are read with [`commit_meta_of`] over the
//! task's linked SHAs, which is what `mustGet` does. The GitHub client is an in-memory fake: no network.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::context::Actor;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_b::TaskDetail;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicI64, Ordering};

const FULL: &str = "abcdef1234567890abcdef1234567890abcdef12";
const T0: i64 = 1_791_979_200_000; // 2026-10-14T12:00:00Z

fn full(n: u64) -> String {
    format!("{n:040x}")
}

#[derive(Default)]
struct GhState {
    commits: Vec<(String, GhCommit)>,
    configured: bool,
    fail: Option<GhError>,
    calls: Vec<String>,
}

#[derive(Clone)]
struct FakeGh(Arc<Mutex<GhState>>);

impl FakeGh {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(GhState {
            configured: true,
            ..Default::default()
        })))
    }
    fn add(&self, sha: &str, subject: &str) {
        self.0.lock().unwrap().commits.push((
            sha.to_string(),
            GhCommit {
                sha: sha.to_string(),
                subject: Some(subject.into()),
                author: Some("Ann".into()),
                author_login: Some("ann".into()),
                committed_at: Some("2026-10-01T10:00:00.000Z".into()),
            },
        ));
    }
    fn calls(&self) -> Vec<String> {
        self.0.lock().unwrap().calls.clone()
    }
    fn clear_calls(&self) {
        self.0.lock().unwrap().calls.clear();
    }
}

impl CommitSource for FakeGh {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async move {
            let configured = self.0.lock().unwrap().configured;
            GhStatus {
                enabled: true,
                configured,
                reason: (!configured).then(|| "not configured".to_string()),
            }
        })
    }
    fn get_commit<'a>(
        &'a self,
        repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<GhCommit, GhError>> {
        Box::pin(async move {
            let mut s = self.0.lock().unwrap();
            s.calls.push(sha.to_string());
            if let Some(e) = &s.fail {
                return Err(e.clone());
            }
            match s.commits.iter().find(|(k, _)| k.starts_with(sha)) {
                Some((_, c)) => Ok(c.clone()),
                None => Err(GhError {
                    code: "not_found".into(),
                    message: format!("Commit not found (or token lacks access): {repo}@{sha}"),
                    retry_at: None,
                }),
            }
        })
    }
}

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    svc: Arc<CommitMetaService>,
    gh: FakeGh,
    pause: MemoryRatePause,
    clock: Arc<AtomicI64>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(AtomicI64::new(T0));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(CommitMetaConfig {
            now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
            log: Some(Arc::new(|_| {})),
        })
        .start();
    Fx {
        svc: services.get::<CommitMetaService>(),
        services,
        ctx,
        gh: FakeGh::new(),
        pause: MemoryRatePause::default(),
        clock,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

impl Fx {
    async fn mk(&self, github_repo: Option<&str>) -> (String, TaskDetail) {
        let n = crate::util::new_id();
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(
                    json!({"name": format!("a-{n}"), "project": format!("p-{n}")}),
                )
                .unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        if let Some(repo) = github_repo {
            self.services
                .get::<ProjectsService>()
                .update(
                    &r.project.id,
                    serde_json::from_value(json!({"githubRepo": repo})).unwrap(),
                    &ui(),
                    UpdateOpts::default(),
                )
                .await
                .unwrap();
        }
        let t = self
            .services
            .get::<TasksService>()
            .create(
                serde_json::from_value(
                    json!({"projectId": r.project.id, "title": "T", "subtasks": ["s1"]}),
                )
                .unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        (r.project.id, t)
    }

    /// `tasks.addLinks` (MCP form: manual meta). `AddLinksOptions` is not re-exported by `tasks`, so a `plugin`
    /// source is applied by linking the commits and then upserting the meta directly.
    async fn link(&self, task_id: &str, mut v: Value, source: Option<CommitMetaSource>) {
        let plugin_meta = match source {
            Some(_) => v.as_object_mut().unwrap().remove("commitMeta"),
            None => None,
        };
        self.services
            .get::<TasksService>()
            .add_links(
                task_id,
                &serde_json::from_value(v).unwrap(),
                &ui(),
                &Default::default(),
            )
            .await
            .unwrap();
        if let (Some(source), Some(meta)) = (source, plugin_meta) {
            let (project_id, _) = sqlx_row(
                &self.ctx,
                "SELECT project_id, commits FROM tasks WHERE id = ?",
                task_id,
            )
            .await;
            let rows: Vec<CommitMetaIn> = meta
                .as_array()
                .unwrap()
                .iter()
                .map(|m| CommitMetaIn {
                    sha: m["sha"].as_str().unwrap().into(),
                    subject: m["subject"].as_str().map(str::to_string),
                    ..Default::default()
                })
                .collect();
            self.ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        upsert_commit_meta(
                            tx.conn(),
                            &project_id,
                            &rows,
                            source,
                            "2026-10-14T12:00:00.000Z",
                        )
                        .await
                    })
                })
                .await
                .unwrap();
        }
    }

    /// `mustGet(...).commitMeta` over the task's and its subtasks' linked commits.
    async fn meta_of(&self, task_id: &str) -> Vec<CommitMeta> {
        let (project_id, commits): (String, String) = sqlx_row(
            &self.ctx,
            "SELECT project_id, commits FROM tasks WHERE id = ?",
            task_id,
        )
        .await;
        let mut shas: Vec<String> = serde_json::from_str(&commits).unwrap();
        let subs: Vec<String> = sqlx_col(
            &self.ctx,
            "SELECT commits FROM subtasks WHERE task_id = ? ORDER BY position",
            task_id,
        )
        .await;
        for s in subs {
            for c in serde_json::from_str::<Vec<String>>(&s).unwrap() {
                if !shas.contains(&c) {
                    shas.push(c);
                }
            }
        }
        let mut conn = self.ctx.db.pool().acquire().await.unwrap();
        commit_meta_of(&mut conn, &project_id, &shas).await.unwrap()
    }

    async fn run(&self) -> CommitMetaPollResult {
        self.svc.refresh_due(&self.gh, &self.pause).await.unwrap()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

async fn sqlx_row(ctx: &ServiceContext, sql: &'static str, id: &str) -> (String, String) {
    let mut c = ctx.db.pool().acquire().await.unwrap();
    awm_db::sqlx::query_as(sql)
        .bind(id.to_string())
        .fetch_one(&mut *c)
        .await
        .unwrap()
}

async fn sqlx_col(ctx: &ServiceContext, sql: &'static str, id: &str) -> Vec<String> {
    let mut c = ctx.db.pool().acquire().await.unwrap();
    awm_db::sqlx::query_scalar(sql)
        .bind(id.to_string())
        .fetch_all(&mut *c)
        .await
        .unwrap()
}

fn meta_in(sha: &str, subject: &str) -> Value {
    json!({"sha": sha, "subject": subject})
}

// --- commit-meta.test.ts

// Ported from commit-meta.test.ts "stores and returns it on TaskDetail; committedAt is normalised, missing fields are null"
#[tokio::test]
async fn stores_and_normalises_committed_at() {
    let f = fx().await;
    let (_, t) = f.mk(None).await;
    f.link(
        &t.task.id,
        json!({"commits": ["ABCDEF1"], "commitMeta": [
            {"sha": "ABCDEF1", "subject": "Fix it", "committedAt": "2026-03-01T12:00:00+02:00"}]}),
        None,
    )
    .await;
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(m.len(), 1);
    assert_eq!(
        (
            m[0].sha.as_str(),
            m[0].subject.as_deref(),
            m[0].author.clone(),
            m[0].author_login.clone()
        ),
        ("abcdef1", Some("Fix it"), None, None)
    );
    assert_eq!(
        m[0].committed_at.as_deref(),
        Some("2026-03-01T10:00:00.000Z")
    );
    assert_eq!(
        (m[0].source, m[0].error.clone()),
        (CommitMetaSource::Manual, None)
    );
}

// Ported from commit-meta.test.ts "keys a prefix by the longer stored sha"
#[tokio::test]
async fn prefix_is_keyed_by_the_longer_sha() {
    let f = fx().await;
    let (_, t) = f.mk(None).await;
    f.link(&t.task.id, json!({"commits": ["abcdef1"]}), None)
        .await;
    f.link(
        &t.task.id,
        json!({"commits": [FULL], "commitMeta": [meta_in("abcdef1", "s")]}),
        None,
    )
    .await;
    let shas: Vec<String> = f
        .meta_of(&t.task.id)
        .await
        .into_iter()
        .map(|m| m.sha)
        .collect();
    assert_eq!(shas, vec![FULL.to_string()]);
}

// Ported from commit-meta.test.ts "is stored when every commit was a duplicate: task.changed, no activity row"
#[tokio::test]
async fn duplicate_commit_still_stores_meta_and_emits_task_changed() {
    let f = fx().await;
    let (_, t) = f.mk(None).await;
    f.link(&t.task.id, json!({"commits": ["abcdef1"]}), None)
        .await;
    let before: i64 = sqlx_scalar(&f.ctx, "SELECT COUNT(*) FROM activity").await;
    f.clear();
    f.link(
        &t.task.id,
        json!({"commits": ["abcdef1"], "commitMeta": [meta_in("abcdef1", "x")]}),
        None,
    )
    .await;
    assert_eq!(f.meta_of(&t.task.id).await.len(), 1);
    assert_eq!(
        sqlx_scalar(&f.ctx, "SELECT COUNT(*) FROM activity").await,
        before
    );
    assert!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.r#type == awm_shared::model_d::ServerEventType::TaskChanged)
    );
}

async fn sqlx_scalar(ctx: &ServiceContext, sql: &'static str) -> i64 {
    let mut c = ctx.db.pool().acquire().await.unwrap();
    awm_db::sqlx::query_scalar(sql)
        .fetch_one(&mut *c)
        .await
        .unwrap()
}

// Ported from commit-meta.test.ts "precedence: manual never overwrites plugin, plugin overwrites manual"
#[tokio::test]
async fn precedence_plugin_over_manual() {
    let f = fx().await;
    let (_, t) = f.mk(None).await;
    let meta = |s: &str| json!({"commits": ["abcdef1"], "commitMeta": [meta_in("abcdef1", s)]});
    f.link(&t.task.id, meta("manual 1"), None).await;
    f.link(&t.task.id, meta("plugin"), Some(CommitMetaSource::Plugin))
        .await;
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m[0].subject.as_deref(), m[0].source),
        (Some("plugin"), CommitMetaSource::Plugin)
    );
    f.link(&t.task.id, meta("manual 2"), None).await;
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m[0].subject.as_deref(), m[0].source),
        (Some("plugin"), CommitMetaSource::Plugin)
    );
}

// Ported from commit-meta.test.ts "a subtask commit appears in the task commitMeta"
#[tokio::test]
async fn subtask_commit_appears_in_task_meta() {
    let f = fx().await;
    let (_, t) = f.mk(None).await;
    f.link(
        &t.task.id,
        json!({"subtaskId": t.subtasks[0].id, "commits": ["1234567"], "commitMeta": [meta_in("1234567", "sub")]}),
        None,
    )
    .await;
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m.len(), m[0].sha.as_str(), m[0].subject.as_deref()),
        (1, "1234567", Some("sub"))
    );
}

// --- commit-meta-job.test.ts

// Ported from commit-meta-job.test.ts "fills missing rows for task and subtask commits and emits task.changed"
#[tokio::test]
async fn job_fills_missing_rows_and_emits_task_changed() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    f.gh.add(&full(1), "First line\n\nbody");
    f.gh.add(&full(2), "Subject");
    f.link(&t.task.id, json!({"commits": [full(1)]}), None)
        .await;
    f.link(
        &t.task.id,
        json!({"subtaskId": t.subtasks[0].id, "commits": [full(2)]}),
        None,
    )
    .await;
    f.clear();
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 2,
            stopped: None
        }
    );
    let m = f.meta_of(&t.task.id).await;
    let one = m.iter().find(|m| m.sha == full(1)).unwrap();
    assert_eq!(
        (
            one.subject.as_deref(),
            one.author.as_deref(),
            one.author_login.as_deref(),
            one.source,
            one.error.clone()
        ),
        (
            Some("First line\n\nbody"),
            Some("Ann"),
            Some("ann"),
            CommitMetaSource::Github,
            None
        )
    );
    assert_eq!(
        m.iter().find(|m| m.sha == full(2)).unwrap().source,
        CommitMetaSource::Github
    );
    let changed = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| {
            e.r#type == awm_shared::model_d::ServerEventType::TaskChanged
                && e.task_id.as_deref() == Some(t.task.id.as_str())
        })
        .count();
    assert_eq!(changed, 1);
    f.gh.clear_calls();
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 0,
            stopped: None
        }
    );
    assert!(f.gh.calls().is_empty());
}

// Ported from commit-meta-job.test.ts "respects the budget per tick"
#[tokio::test]
async fn job_respects_the_budget() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    let shas: Vec<String> = (0..COMMIT_META_BUDGET as u64 + 5)
        .map(|i| full(i + 1))
        .collect();
    for s in &shas {
        f.gh.add(s, "Subject");
    }
    f.link(&t.task.id, json!({"commits": shas}), None).await;
    assert_eq!(f.run().await.fetched, COMMIT_META_BUDGET);
    assert_eq!(f.run().await.fetched, 5);
    assert_eq!(f.run().await.fetched, 0);
}

// Ported from commit-meta-job.test.ts "does not overwrite a plugin row"
#[tokio::test]
async fn job_does_not_overwrite_a_plugin_row() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    f.gh.add(&full(1), "from github");
    f.link(
        &t.task.id,
        json!({"commits": [full(1)], "commitMeta": [meta_in(&full(1), "from plugin")]}),
        Some(CommitMetaSource::Plugin),
    )
    .await;
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 0,
            stopped: None
        }
    );
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m[0].subject.as_deref(), m[0].source),
        (Some("from plugin"), CommitMetaSource::Plugin)
    );
}

// Ported from commit-meta-job.test.ts "stores an error on 404 and retries only after one hour"
#[tokio::test]
async fn job_stores_a_404_and_retries_after_an_hour() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    f.link(&t.task.id, json!({"commits": [full(9)]}), None)
        .await;
    assert_eq!(f.run().await.fetched, 1);
    let m = f.meta_of(&t.task.id).await;
    assert_eq!((m[0].sha.clone(), m[0].subject.clone()), (full(9), None));
    assert!(m[0].error.as_deref().unwrap().contains("not found"));
    f.gh.clear_calls();
    f.clock
        .fetch_add(COMMIT_META_RETRY_MS - 1000, Ordering::SeqCst);
    assert_eq!(f.run().await.fetched, 0);
    f.clock.fetch_add(1000, Ordering::SeqCst);
    assert_eq!(f.run().await.fetched, 1);
    assert_eq!(f.gh.calls().len(), 1);
    // the identical error moved the attempt time: not due again right away
    assert_eq!(f.run().await.fetched, 0);
    // the commit appears later: the retry fills the row
    f.gh.add(&full(9), "now there");
    f.clock.fetch_add(COMMIT_META_RETRY_MS, Ordering::SeqCst);
    assert_eq!(f.run().await.fetched, 1);
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m[0].subject.as_deref(), m[0].error.clone()),
        (Some("now there"), None)
    );
}

// Ported from commit-meta-job.test.ts "a rate limit pauses the shared pause and stops the round"
#[tokio::test]
async fn job_rate_limit_pauses_and_stops() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    f.link(&t.task.id, json!({"commits": [full(1), full(2)]}), None)
        .await;
    let now = f.clock.load(Ordering::SeqCst);
    f.gh.0.lock().unwrap().fail = Some(GhError {
        code: "rate_limit".into(),
        message: "GitHub rate limit".into(),
        retry_at: Some(now + 600_000),
    });
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 0,
            stopped: Some("rate_limit".into())
        }
    );
    assert_eq!(f.gh.calls().len(), 1);
    assert!(f.pause.is_paused(now));
    f.gh.0.lock().unwrap().fail = None;
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 0,
            stopped: Some("rate_limit".into())
        }
    );
    assert_eq!(f.gh.calls().len(), 1);
    f.clock.fetch_add(600_001, Ordering::SeqCst);
    f.gh.add(&full(1), "Subject");
    f.gh.add(&full(2), "Subject");
    assert_eq!(f.run().await.fetched, 2);
}

// Ported from commit-meta-job.test.ts "is a no-op without a token, for non-GitHub projects, done and archived tasks"
#[tokio::test]
async fn job_skips_unconfigured_non_github_and_done() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    let (_, other) = f.mk(None).await;
    let (_, done) = f.mk(Some("octo/demo")).await;
    f.link(&t.task.id, json!({"commits": [full(1)]}), None)
        .await;
    f.link(&other.task.id, json!({"commits": [full(2)]}), None)
        .await;
    f.link(&done.task.id, json!({"commits": [full(3)]}), None)
        .await;
    f.services
        .get::<TasksService>()
        .update(
            &done.task.id,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    f.gh.0.lock().unwrap().configured = false;
    assert_eq!(
        f.run().await,
        CommitMetaPollResult {
            fetched: 0,
            stopped: Some("not_configured".into())
        }
    );
    assert!(f.gh.calls().is_empty());
    f.gh.0.lock().unwrap().configured = true;
    f.gh.add(&full(1), "Subject");
    f.run().await;
    assert_eq!(f.gh.calls(), vec![full(1)]);
}

// Ported from commit-meta-job.test.ts "a prefix-linked sha is stored under the full sha and not fetched again"
#[tokio::test]
async fn job_prefix_is_stored_under_the_full_sha() {
    let f = fx().await;
    let (_, t) = f.mk(Some("octo/demo")).await;
    let short = "abcdef1";
    let long = format!("{short}{}", "0".repeat(33));
    f.gh.add(&long, "prefixed");
    f.link(&t.task.id, json!({"commits": [short]}), None).await;
    assert_eq!(f.run().await.fetched, 1);
    assert_eq!(f.gh.calls(), vec![short.to_string()]);
    let m = f.meta_of(&t.task.id).await;
    assert_eq!(
        (m[0].sha.clone(), m[0].subject.as_deref()),
        (long, Some("prefixed"))
    );
    assert_eq!(f.run().await.fetched, 0);
    assert_eq!(f.gh.calls(), vec![short.to_string()]);
}

#[test]
fn github_repo_from_url_cases() {
    assert_eq!(
        github_repo_from_url(Some("https://github.com/o/r.git")).as_deref(),
        Some("o/r")
    );
    assert_eq!(
        github_repo_from_url(Some("http://user@www.GitHub.com:443/o/r/tree/x")).as_deref(),
        Some("o/r")
    );
    assert_eq!(github_repo_from_url(Some("https://gitlab.com/o/r")), None);
    assert_eq!(github_repo_from_url(Some("git@github.com:o/r.git")), None);
    assert_eq!(
        effective_github_repo(Some("a/b"), Some("https://github.com/o/r")).as_deref(),
        Some("a/b")
    );
}
