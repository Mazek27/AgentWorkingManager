//! Ported cases of `pr-key-sync.test.ts`. The GitHub client is an in-memory fake: no network. The "network call
//! happened outside the transaction" case is structural here (the fake is awaited before `ctx.mutate` is entered) and
//! the abort-signal case is not ported (the Rust jobs drop the future instead, see `sync_all`).

use super::*;
use crate::events::EventBus;
use crate::services::activity::ActivityService;
use crate::services::commit_meta::MemoryRatePause;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::CreateOpts;
use awm_db::Db;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use std::collections::HashMap;
use std::sync::Mutex;

const REPO: &str = "octo/demo";

fn pr_url(n: i64, repo: &str) -> String {
    format!("https://github.com/{repo}/pull/{n}")
}

#[derive(Default)]
struct Gh {
    prs: HashMap<String, Vec<GhPullListItem>>,
    etag: String,
    fail: HashMap<String, GhError>,
    configured: bool,
    enabled: bool,
    /// `(repo, etag)` per `list_pull_requests` call.
    calls: Vec<(String, Option<String>)>,
    status_calls: usize,
}

#[derive(Clone)]
struct FakeGh(Arc<Mutex<Gh>>);

impl PrListSource for FakeGh {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async move {
            let mut g = self.0.lock().unwrap();
            g.status_calls += 1;
            GhStatus {
                enabled: g.enabled,
                configured: g.configured,
                reason: None,
            }
        })
    }
    fn list_pull_requests<'a>(
        &'a self,
        repo: &'a str,
        limit: u32,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullList, GhError>> {
        Box::pin(async move {
            let mut g = self.0.lock().unwrap();
            g.calls.push((repo.to_string(), etag.map(str::to_string)));
            if let Some(e) = g.fail.get(repo) {
                return Err(e.clone());
            }
            if etag == Some(g.etag.as_str()) {
                return Ok(PullList::NotModified);
            }
            Ok(PullList::List {
                etag: Some(g.etag.clone()),
                prs: g
                    .prs
                    .get(repo)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .take(limit as usize)
                    .collect(),
            })
        })
    }
}

fn gh_err(code: &str, message: &str, retry_at: Option<i64>) -> GhError {
    GhError {
        code: code.into(),
        message: message.into(),
        retry_at,
    }
}

fn pr(number: i64, head_ref: &str, title: &str, repo: &str) -> GhPullListItem {
    GhPullListItem {
        number,
        title: title.into(),
        url: pr_url(number, repo),
        head_ref: head_ref.into(),
        state: "open".into(),
        draft: false,
    }
}

struct Fx {
    svc: Arc<PrKeySyncService>,
    services: Arc<Services>,
    ctx: ServiceContext,
    gh: FakeGh,
    pause: MemoryRatePause,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<PrKeySyncService>(),
        services,
        ctx,
        gh: FakeGh(Arc::new(Mutex::new(Gh {
            etag: "W/\"v1\"".into(),
            configured: true,
            enabled: true,
            ..Default::default()
        }))),
        pause: MemoryRatePause::default(),
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

impl Fx {
    fn set_prs(&self, prs: Vec<GhPullListItem>) {
        self.gh.0.lock().unwrap().prs.insert(REPO.into(), prs);
    }

    fn fail(&self, repo: &str, e: GhError) {
        self.gh.0.lock().unwrap().fail.insert(repo.into(), e);
    }

    fn calls(&self) -> Vec<(String, Option<String>)> {
        self.gh.0.lock().unwrap().calls.clone()
    }

    /// Project `key` on `github_repo` with tasks `<key>-1..n`.
    async fn setup(&self, n: usize, key: &str, github_repo: Option<&str>) -> (String, Vec<String>) {
        let mut v = json!({"name": key.to_lowercase(), "key": key});
        if let Some(r) = github_repo {
            v["githubRepo"] = json!(r);
        }
        let p = self
            .services
            .get::<ProjectsService>()
            .create(serde_json::from_value(v).unwrap(), &ui())
            .await
            .unwrap();
        let tasks = self.services.get::<TasksService>();
        let mut ids = Vec::new();
        for i in 0..n {
            let t = tasks
                .create(
                    serde_json::from_value(
                        json!({"projectId": p.id, "title": format!("T{}", i + 1)}),
                    )
                    .unwrap(),
                    &ui(),
                    CreateOpts::default(),
                )
                .await
                .unwrap();
            ids.push(t.task.id);
        }
        (p.id, ids)
    }

    async fn sync(&self, project_id: &str) -> Result<SyncPrsResult, AwmError> {
        self.sync_with(project_id, true).await
    }

    async fn sync_with(
        &self,
        project_id: &str,
        conditional: bool,
    ) -> Result<SyncPrsResult, AwmError> {
        self.svc
            .sync_project(
                project_id,
                &ui(),
                SyncProjectOptions { conditional },
                &self.gh,
                &self.pause,
            )
            .await
    }

    async fn sync_all(&self, now_ms: i64) -> SyncAllResult {
        self.svc
            .sync_all(now_ms, &self.gh, &self.pause)
            .await
            .unwrap()
    }

    async fn detail(&self, id: &str) -> awm_shared::model_b::TaskDetail {
        self.services
            .get::<TasksService>()
            .must_get(id, Default::default())
            .await
            .unwrap()
    }

    async fn prs_of(&self, id: &str) -> Vec<String> {
        self.detail(id).await.prs
    }

    async fn add_links(&self, id: &str, prs: Vec<String>) {
        self.services
            .get::<TasksService>()
            .add_links(
                id,
                &serde_json::from_value(json!({"prs": prs})).unwrap(),
                &ui(),
                &Default::default(),
            )
            .await
            .unwrap();
    }

    async fn set_task_prs(&self, id: &str, prs: Vec<String>) {
        self.services
            .get::<TasksService>()
            .update(
                id,
                serde_json::from_value(json!({"prs": prs})).unwrap(),
                &ui(),
            )
            .await
            .unwrap();
    }

    async fn types_of(&self, id: &str) -> Vec<String> {
        self.services
            .get::<ActivityService>()
            .list_for_task(id, 100, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| json!(a.activity_type).as_str().unwrap().to_string())
            .collect()
    }

    /// `(source, matched_key, matched_in, removed_at)` of the task's source row.
    async fn source_row(
        &self,
        task_id: &str,
        url: &str,
    ) -> Option<(String, Option<String>, Option<String>, Option<String>)> {
        awm_db::query_as(
            "SELECT source, matched_key, matched_in, removed_at FROM task_pr_sources WHERE task_id = ? AND url = ?",
        )
        .bind(task_id)
        .bind(url)
        .fetch_optional(self.ctx.db.pool())
        .await
        .unwrap()
    }
}

fn linked(task_id: &str, key: &str, url: &str, matched_in: PrMatchedIn) -> SyncPrsLinked {
    SyncPrsLinked {
        task_id: task_id.into(),
        key: key.into(),
        url: url.into(),
        matched_in,
    }
}

// Ported from pr-key-sync.test.ts "finds branch keys first, then title keys not already in the branch"
#[test]
fn pr_key_matches_branch_first_then_title() {
    assert_eq!(
        pr_key_matches("feat/awm-12-x", "AWM-12: fix, also [AWM-3]"),
        vec![
            ("AWM-12".to_string(), PrMatchedIn::Branch),
            ("AWM-3".to_string(), PrMatchedIn::Title)
        ]
    );
}

// Ported from pr-key-sync.test.ts "links a PR by its branch name: prs, source row, pr.linked + links.changed,
// task.changed, prSources"
#[tokio::test]
async fn links_a_pr_by_its_branch_name() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(7, "feat/awm-1-login", "Login page", REPO)]);
    f.events.lock().unwrap().clear();
    let res = f.sync(&pid).await.unwrap();
    assert_eq!(
        res,
        SyncPrsResult {
            checked: 1,
            linked: vec![linked(
                &tasks[0],
                "AWM-1",
                &pr_url(7, REPO),
                PrMatchedIn::Branch
            )],
            skipped: 0,
            disabled: None
        }
    );
    let d = f.detail(&tasks[0]).await;
    assert_eq!(d.prs, vec![pr_url(7, REPO)]);
    assert_eq!(d.pr_sources.len(), 1);
    let s = &d.pr_sources[0];
    assert_eq!(
        (
            s.url.as_str(),
            s.source,
            s.matched_key.as_deref(),
            s.matched_in
        ),
        (
            pr_url(7, REPO).as_str(),
            PrLinkSource::KeyMatch,
            Some("AWM-1"),
            Some(PrMatchedIn::Branch)
        )
    );
    let acts = f
        .services
        .get::<ActivityService>()
        .list_for_task(&tasks[0], 100, None)
        .await
        .unwrap();
    let row = acts
        .iter()
        .find(|a| a.activity_type == awm_shared::model_a::ActivityType::PrLinked)
        .unwrap();
    assert_eq!(
        serde_json::to_string(&row.payload).unwrap(),
        format!(
            "{{\"url\":\"{}\",\"repo\":\"octo/demo\",\"number\":7,\"title\":\"Login page\",\"source\":\"key-match\",\"matchedKey\":\"AWM-1\",\"matchedIn\":\"branch\"}}",
            pr_url(7, REPO)
        )
    );
    assert!(
        f.types_of(&tasks[0])
            .await
            .contains(&"links.changed".to_string())
    );
    assert!(f.events.lock().unwrap().iter().any(|e| {
        e.r#type == ServerEventType::TaskChanged && e.task_id.as_deref() == Some(tasks[0].as_str())
    }));
}

// Ported from pr-key-sync.test.ts "links by PR title, case-insensitive"
#[tokio::test]
async fn links_by_pr_title() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(8, "some-branch", "awm-2: fix the thing", REPO)]);
    assert_eq!(
        f.sync(&pid).await.unwrap().linked,
        vec![linked(
            &tasks[1],
            "AWM-2",
            &pr_url(8, REPO),
            PrMatchedIn::Title
        )]
    );
}

// Ported from pr-key-sync.test.ts "ignores keys without word boundaries or with a leading zero"
#[tokio::test]
async fn ignores_keys_without_word_boundaries() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.set_prs(vec![
        pr(1, "fooAWM-1", "AWM-1x", REPO),
        pr(2, "x/AWM-01", "AWM-012 and AWM-1a", REPO),
    ]);
    let res = f.sync(&pid).await.unwrap();
    assert_eq!((res.checked, res.linked.len(), res.skipped), (2, 0, 0));
    assert!(f.prs_of(&tasks[0]).await.is_empty());
}

// Ported from pr-key-sync.test.ts "links one PR to every task it names (branch and title)"
#[tokio::test]
async fn links_one_pr_to_every_task_it_names() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(9, "feat/awm-1", "AWM-1 and AWM-3", REPO)]);
    let res = f.sync(&pid).await.unwrap();
    let got: Vec<_> = res
        .linked
        .iter()
        .map(|l| (l.key.clone(), l.matched_in))
        .collect();
    assert_eq!(
        got,
        vec![
            ("AWM-1".to_string(), PrMatchedIn::Branch),
            ("AWM-3".to_string(), PrMatchedIn::Title)
        ]
    );
    assert_eq!(f.prs_of(&tasks[2]).await, vec![pr_url(9, REPO)]);
}

// Ported from pr-key-sync.test.ts "links at most 5 tasks per PR"
#[tokio::test]
async fn links_at_most_five_tasks_per_pr() {
    let f = fx().await;
    let (pid, tasks) = f.setup(7, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(
        10,
        "awm-1-awm-2",
        "AWM-3 AWM-4 AWM-5 AWM-6 AWM-7",
        REPO,
    )]);
    let res = f.sync(&pid).await.unwrap();
    let keys: Vec<_> = res.linked.iter().map(|l| l.key.as_str()).collect();
    assert_eq!(keys, vec!["AWM-1", "AWM-2", "AWM-3", "AWM-4", "AWM-5"]);
    assert!(f.prs_of(&tasks[5]).await.is_empty());
}

// Ported from pr-key-sync.test.ts "skips tasks of another project, trashed tasks and unknown keys"
#[tokio::test]
async fn skips_other_projects_trashed_tasks_and_unknown_keys() {
    let f = fx().await;
    let (pid, tasks) = f.setup(2, "AWM", Some(REPO)).await;
    let (_, other) = f.setup(1, "OTH", Some("octo/other")).await;
    f.services
        .get::<TasksService>()
        .delete(&tasks[1], &ui())
        .await
        .unwrap();
    f.set_prs(vec![pr(11, "oth-1", "AWM-2 and AWM-99", REPO)]);
    let res = f.sync(&pid).await.unwrap();
    assert_eq!((res.checked, res.linked.len(), res.skipped), (1, 0, 0));
    assert!(f.prs_of(&other[0]).await.is_empty());
}

// Ported from pr-key-sync.test.ts "a PR already linked is a no-op (no activity, not skipped)"
#[tokio::test]
async fn a_linked_pr_is_a_no_op() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.add_links(&tasks[0], vec![format!("{}/", pr_url(12, REPO))])
        .await;
    let before = f.types_of(&tasks[0]).await.len();
    f.set_prs(vec![pr(12, "awm-1", "Some change", REPO)]);
    let res = f.sync(&pid).await.unwrap();
    assert_eq!((res.checked, res.linked.len(), res.skipped), (1, 0, 0));
    assert_eq!(f.types_of(&tasks[0]).await.len(), before);
    // A manual link has no source entry.
    assert!(f.detail(&tasks[0]).await.pr_sources.is_empty());
}

// Ported from pr-key-sync.test.ts "an unlinked PR is never relinked; a human re-add clears removed_at and makes it
// manual"
#[tokio::test]
async fn an_unlinked_pr_is_never_relinked() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    let id = &tasks[0];
    let u = pr_url(13, REPO);
    f.set_prs(vec![pr(13, "awm-1", "Some change", REPO)]);
    f.sync(&pid).await.unwrap();
    f.set_task_prs(id, vec![]).await;
    assert!(f.source_row(id, &u).await.unwrap().3.is_some());
    assert!(f.detail(id).await.pr_sources.is_empty());

    let again = f.sync_with(&pid, false).await.unwrap();
    assert_eq!(
        (again.checked, again.linked.len(), again.skipped),
        (1, 0, 1)
    );
    assert!(f.prs_of(id).await.is_empty());

    f.add_links(id, vec![u.clone()]).await;
    assert_eq!(
        f.source_row(id, &u).await,
        Some(("manual".into(), None, None, None))
    );
    let d = f.detail(id).await;
    assert_eq!(d.pr_sources.len(), 1);
    assert_eq!(d.pr_sources[0].source, PrLinkSource::Manual);
    assert_eq!(d.pr_sources[0].matched_key, None);
}

// Ported from pr-key-sync.test.ts "unlinking a manual PR (PATCH prs) inserts a manual row with removed_at;
// re-adding via PATCH clears it"
#[tokio::test]
async fn unlinking_a_manual_pr_keeps_a_removed_row() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    let id = &tasks[0];
    let u = pr_url(14, REPO);
    f.set_task_prs(id, vec![u.clone()]).await;
    f.set_task_prs(id, vec![]).await;
    let row = f.source_row(id, &u).await.unwrap();
    assert!(row.0 == "manual" && row.3.is_some());
    f.set_prs(vec![pr(14, "awm-1", "Some change", REPO)]);
    assert_eq!(f.sync(&pid).await.unwrap().skipped, 1);
    f.set_task_prs(id, vec![u.clone()]).await;
    assert_eq!(f.source_row(id, &u).await.unwrap().3, None);
}

// Ported from pr-key-sync.test.ts "respects the per-task PR cap (skipped)"
#[tokio::test]
async fn respects_the_per_task_pr_cap() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.add_links(
        &tasks[0],
        (0..LINK_LIMITS.prs_per_entity as i64)
            .map(|i| pr_url(100 + i, "octo/else"))
            .collect(),
    )
    .await;
    f.set_prs(vec![pr(15, "awm-1", "Some change", REPO)]);
    let res = f.sync(&pid).await.unwrap();
    assert_eq!((res.checked, res.linked.len(), res.skipped), (1, 0, 1));
}

// Ported from pr-key-sync.test.ts "stores the ETag and answers 304 with nothing to do; conditional:false re-reads"
#[tokio::test]
async fn stores_the_etag_and_answers_304() {
    let f = fx().await;
    let (pid, tasks) = f.setup(3, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(16, "awm-1", "Some change", REPO)]);
    f.sync(&pid).await.unwrap();
    let stored: Option<String> =
        awm_db::query_scalar("SELECT pr_sync_etag FROM projects WHERE id = ?")
            .bind(&pid)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(stored.as_deref(), Some("W/\"v1\""));
    f.set_prs(vec![
        pr(16, "awm-1", "Some change", REPO),
        pr(17, "awm-2", "Some change", REPO),
    ]);
    let res = f.sync(&pid).await.unwrap();
    assert_eq!((res.checked, res.linked.len(), res.skipped), (0, 0, 0));
    assert_eq!(f.calls().last().unwrap().1.as_deref(), Some("W/\"v1\""));
    let full = f.sync_with(&pid, false).await.unwrap();
    assert_eq!(f.calls().last().unwrap().1, None);
    let ids: Vec<_> = full.linked.iter().map(|l| l.task_id.clone()).collect();
    assert_eq!(ids, vec![tasks[1].clone()]);
}

// Ported from pr-key-sync.test.ts "works with prKeyMatch off (manual sync)"
#[tokio::test]
async fn works_with_pr_key_match_off() {
    let f = fx().await;
    let (pid, _) = f.setup(3, "AWM", Some(REPO)).await;
    f.services
        .get::<ProjectsService>()
        .update(
            &pid,
            serde_json::from_value(json!({"prKeyMatch": false})).unwrap(),
            &ui(),
            UpdateOpts::default(),
        )
        .await
        .unwrap();
    f.set_prs(vec![pr(18, "awm-1", "Some change", REPO)]);
    assert_eq!(f.sync(&pid).await.unwrap().linked.len(), 1);
}

// Ported from pr-key-sync.test.ts "errors: unknown project 404, no repo 409, GitHub failure passes through"
#[tokio::test]
async fn errors_pass_through() {
    let f = fx().await;
    assert!(matches!(f.sync("nope").await, Err(AwmError::NotFound(_))));
    let (no_repo, _) = f.setup(0, "NOR", None).await;
    assert_eq!(
        f.sync(&no_repo).await.unwrap_err(),
        AwmError::Conflict(
            "Project has no githubRepo (set it to owner/repo, or set a github.com repoUrl)".into()
        )
    );
    let (pid, _) = f.setup(0, "AWM", Some(REPO)).await;
    f.fail(
        REPO,
        gh_err("not_configured", "GitHub is not configured", None),
    );
    let e = f.sync(&pid).await.unwrap_err();
    assert_eq!((e.status(), e.message()), (503, "GitHub is not configured"));
    assert!(!f.pause.is_paused(Utc::now().timestamp_millis()));
}

// Ported from pr-key-sync.test.ts "a rate limit starts the pause; later syncs fail fast without calling GitHub"
#[tokio::test]
async fn a_rate_limit_starts_the_pause() {
    let f = fx().await;
    let (pid, _) = f.setup(0, "AWM", Some(REPO)).await;
    let until = Utc::now().timestamp_millis() + 60_000;
    f.fail(REPO, gh_err("rate_limit", "GitHub rate limit", Some(until)));
    let e = f.sync(&pid).await.unwrap_err();
    assert_eq!((e.status(), e.message()), (502, "GitHub rate limit"));
    assert_eq!(f.pause.pause(Some(0), 0), until);
    let calls = f.calls().len();
    let e = f.sync(&pid).await.unwrap_err();
    assert!(e.message().starts_with("GitHub rate limit, paused until"));
    assert_eq!(f.calls().len(), calls);
}

// --- sync_all

// Ported from pr-key-sync.test.ts "syncs projects with a repo and prKeyMatch on, isolating per-project errors"
#[tokio::test]
async fn sync_all_isolates_per_project_errors() {
    let f = fx().await;
    let (_, a) = f.setup(1, "AWM", Some(REPO)).await;
    f.set_prs(vec![pr(1, "awm-1", "Some change", REPO)]);
    let (off, _) = f.setup(1, "OFF", Some("octo/off")).await;
    f.services
        .get::<ProjectsService>()
        .update(
            &off,
            serde_json::from_value(json!({"prKeyMatch": false})).unwrap(),
            &ui(),
            UpdateOpts::default(),
        )
        .await
        .unwrap();
    f.setup(1, "NOR", None).await;
    let (broken, _) = f.setup(1, "BRK", Some("octo/broken")).await;
    f.fail(
        "octo/broken",
        gh_err(
            "not_found",
            "Repository or issue not found (or token lacks access): octo/broken",
            None,
        ),
    );
    let (_, late) = f.setup(1, "LAT", Some("octo/late")).await;
    f.gh.0
        .lock()
        .unwrap()
        .prs
        .insert("octo/late".into(), vec![pr(2, "lat-1", "x", "octo/late")]);

    let res = f.sync_all(Utc::now().timestamp_millis()).await;
    assert_eq!(
        res,
        SyncAllResult {
            synced: 2,
            linked: 2,
            skipped: 0,
            failed: vec![(
                broken,
                "Repository or issue not found (or token lacks access): octo/broken".into()
            )],
            stopped: None
        }
    );
    let mut repos: Vec<_> = f.calls().into_iter().map(|c| c.0).collect();
    repos.sort();
    assert_eq!(repos, vec!["octo/broken", "octo/demo", "octo/late"]);
    assert_eq!(f.prs_of(&a[0]).await, vec![pr_url(1, REPO)]);
    assert_eq!(f.prs_of(&late[0]).await, vec![pr_url(2, "octo/late")]);
}

// Ported from pr-key-sync.test.ts "is a no-op without a token or with GitHub disabled"
#[tokio::test]
async fn sync_all_is_a_no_op_without_a_token() {
    let f = fx().await;
    f.setup(1, "AWM", Some(REPO)).await;
    f.gh.0.lock().unwrap().configured = false;
    let r = f.sync_all(Utc::now().timestamp_millis()).await;
    assert_eq!((r.synced, r.stopped.as_deref()), (0, Some("unavailable")));
    {
        let mut g = f.gh.0.lock().unwrap();
        g.enabled = false;
    }
    let r = f.sync_all(Utc::now().timestamp_millis()).await;
    assert_eq!((r.synced, r.stopped.as_deref()), (0, Some("unavailable")));
    assert!(f.calls().is_empty());
}

// Ported from pr-key-sync.test.ts "stops on a rate limit and stays paused until the reset"
#[tokio::test]
async fn sync_all_stops_on_a_rate_limit() {
    let f = fx().await;
    f.setup(1, "AAA", Some("octo/a")).await;
    f.setup(1, "BBB", Some("octo/b")).await;
    let until = Utc::now().timestamp_millis() + 60_000;
    f.fail(
        "octo/a",
        gh_err("rate_limit", "GitHub rate limit", Some(until)),
    );
    f.fail(
        "octo/b",
        gh_err("rate_limit", "GitHub rate limit", Some(until)),
    );
    let r = f.sync_all(Utc::now().timestamp_millis()).await;
    assert_eq!(
        (r.synced, r.failed.len(), r.stopped.as_deref()),
        (0, 0, Some("rate_limit"))
    );
    assert_eq!(f.calls().len(), 1);
    assert_eq!(
        f.sync_all(until - 1).await.stopped.as_deref(),
        Some("rate_limit")
    );
    assert_eq!(f.calls().len(), 1);
    assert_eq!(f.gh.0.lock().unwrap().status_calls, 1);
}

// Ported from pr-key-sync.test.ts "a rate limit without a reset time pauses for the default period"
#[tokio::test]
async fn a_rate_limit_without_a_reset_time_pauses_for_the_default_period() {
    let f = fx().await;
    f.setup(0, "AWM", Some(REPO)).await;
    let (p, _) = f.setup(0, "BBB", Some("octo/b")).await;
    let before = Utc::now().timestamp_millis();
    f.fail(
        "octo/b",
        gh_err("rate_limit", "GitHub rate limit, try again later", None),
    );
    let _ = f.sync(&p).await;
    assert!(f.pause.pause(Some(0), 0) >= before + 15 * 60_000);
}
