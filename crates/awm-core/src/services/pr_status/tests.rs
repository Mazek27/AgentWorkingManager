//! Ported cases of `pr-status.test.ts`. The GitHub client is an in-memory fake: no network. The list-item rollup
//! (`prState` / `prChecks` of `tasks.list`) belongs to the task list queries and is not ported with this service.

use super::*;
use crate::events::EventBus;
use crate::services::commit_meta::MemoryRatePause;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::CreateOpts;
use awm_db::Db;
use awm_shared::model_d::ServerEventType;
use std::sync::atomic::{AtomicI64, Ordering};

const T0: i64 = 1_791_892_800_000; // 2026-10-13T12:00:00Z

fn url(n: i64) -> String {
    format!("https://github.com/octo/demo/pull/{n}")
}

#[derive(Default)]
struct Gh {
    prs: HashMap<i64, (String, PrState, Option<String>)>,
    checks: HashMap<i64, PrChecks>,
    configured: bool,
    fail: Option<GhError>,
    calls: Vec<String>,
    etags_seen: Vec<Option<String>>,
}

#[derive(Clone)]
struct FakeGh(Arc<Mutex<Gh>>);

impl PrSource for FakeGh {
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
    fn get_pull_request<'a>(
        &'a self,
        repo: &'a str,
        number: i64,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullFetch, GhError>> {
        Box::pin(async move {
            let mut g = self.0.lock().unwrap();
            g.calls.push(format!("pr {number}"));
            g.etags_seen.push(etag.map(str::to_string));
            if !g.configured {
                return Err(gh("not_configured", "not configured"));
            }
            if let Some(e) = &g.fail {
                return Err(e.clone());
            }
            let Some((title, state, merged_at)) = g.prs.get(&number).cloned() else {
                return Err(gh(
                    "not_found",
                    &format!("Pull request not found (or token lacks access): {repo}#{number}"),
                ));
            };
            let tag = format!("\"{number}-{}-{title}\"", state_str(state));
            if etag == Some(tag.as_str()) {
                return Ok(PullFetch::NotModified);
            }
            Ok(PullFetch::Pr(GhPullRequest {
                number,
                title,
                state,
                merged_at,
                head_sha: format!("sha{number}"),
                etag: Some(tag),
                url: url(number),
                repo: repo.to_string(),
            }))
        })
    }
    fn get_checks<'a>(
        &'a self,
        _repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<PrChecks, GhError>> {
        Box::pin(async move {
            let mut g = self.0.lock().unwrap();
            g.calls.push(format!("checks {sha}"));
            let n: i64 = sha[3..].parse().unwrap();
            Ok(g.checks.get(&n).copied().unwrap_or(PrChecks::None))
        })
    }
}

fn gh(code: &str, message: &str) -> GhError {
    GhError {
        code: code.into(),
        message: message.into(),
        retry_at: None,
    }
}

struct Fx {
    svc: Arc<PrStatusService>,
    services: Arc<Services>,
    ctx: ServiceContext,
    gh: FakeGh,
    pause: MemoryRatePause,
    clock: Arc<AtomicI64>,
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
    let clock = Arc::new(AtomicI64::new(T0));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(PrStatusConfig {
            now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
            log: Some(Arc::new(|_| {})),
        })
        .start();
    Fx {
        svc: services.get::<PrStatusService>(),
        services,
        ctx,
        gh: FakeGh(Arc::new(Mutex::new(Gh {
            configured: true,
            ..Default::default()
        }))),
        pause: MemoryRatePause::default(),
        clock,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

impl Fx {
    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }
    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    fn set_pr(&self, n: i64, state: PrState) {
        self.set_pr_merged(n, state, None);
    }

    /// `setPr`: a merged PR merged "now" unless `merged_at` says otherwise.
    fn set_pr_merged(&self, n: i64, state: PrState, merged_at: Option<&str>) {
        let m = match (state, merged_at) {
            (_, Some(m)) => Some(m.to_string()),
            (PrState::Merged, None) => Some(iso_ms(self.now())),
            _ => None,
        };
        self.gh
            .0
            .lock()
            .unwrap()
            .prs
            .insert(n, (format!("PR {n}"), state, m));
    }

    fn set_checks(&self, n: i64, c: PrChecks) {
        self.gh.0.lock().unwrap().checks.insert(n, c);
    }

    fn calls(&self) -> Vec<String> {
        self.gh.0.lock().unwrap().calls.clone()
    }

    fn clear_calls(&self) {
        self.gh.0.lock().unwrap().calls.clear();
    }

    async fn project(&self, action: Option<&str>, review: bool) -> String {
        let n = crate::util::new_id();
        let projects = self.services.get::<ProjectsService>();
        let p = projects
            .create(
                serde_json::from_value(json!({"name": format!("p-{n}")})).unwrap(),
                &ui(),
            )
            .await
            .unwrap();
        if review {
            projects
                .update(
                    &p.id,
                    serde_json::from_value(json!({"reviewRequired": true})).unwrap(),
                    &ui(),
                    UpdateOpts::default(),
                )
                .await
                .unwrap();
        }
        if let Some(a) = action {
            awm_db::query("UPDATE projects SET pr_merge_action = ? WHERE id = ?")
                .bind(a)
                .bind(&p.id)
                .execute(self.ctx.db.pool())
                .await
                .unwrap();
        }
        p.id
    }

    async fn task(&self, project_id: &str, prs: &[String], status: &str) -> String {
        let tasks = self.services.get::<TasksService>();
        let mut v = json!({"projectId": project_id, "title": "t"});
        if status != "todo" {
            v["status"] = json!(status);
        }
        let t = tasks
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        self.update(&t.task.id, json!({"prs": prs})).await;
        t.task.id
    }

    async fn update(&self, id: &str, v: serde_json::Value) {
        self.services
            .get::<TasksService>()
            .update(id, serde_json::from_value(v).unwrap(), &ui())
            .await
            .unwrap();
    }

    async fn detail(&self, id: &str) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }

    async fn poll(&self) -> PrPollResult {
        self.svc.refresh_due(&self.gh, &self.pause).await.unwrap()
    }

    async fn merged_activity(
        &self,
        task_id: &str,
    ) -> Vec<serde_json::Map<String, serde_json::Value>> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 100, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| a.activity_type == ActivityType::PrMerged)
            .map(|a| a.payload)
            .collect()
    }

    fn task_changed(&self, task_id: &str) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                e.r#type == ServerEventType::TaskChanged && e.task_id.as_deref() == Some(task_id)
            })
            .count()
    }

    async fn row(&self, u: &str) -> awm_db::rows::PrStatusesRow {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        repo::find(&mut c, u).await.unwrap().unwrap()
    }
}

// Ported from pr-status.test.ts "coerces done to in_review under the gate and drops in_review without it"
#[test]
fn effective_merge_action_cases() {
    assert_eq!(effective_merge_action(PrMergeAction::None, true), None);
    assert_eq!(
        effective_merge_action(PrMergeAction::Done, false),
        Some(Status::Done)
    );
    assert_eq!(
        effective_merge_action(PrMergeAction::Done, true),
        Some(Status::InReview)
    );
    assert_eq!(
        effective_merge_action(PrMergeAction::InReview, true),
        Some(Status::InReview)
    );
    assert_eq!(effective_merge_action(PrMergeAction::InReview, false), None);
}

#[test]
fn parse_pr_url_cases() {
    assert_eq!(
        parse_pr_url("https://github.com/octo/demo/pull/7"),
        Some(("octo/demo".to_string(), 7))
    );
    assert_eq!(
        parse_pr_url("https://gitlab.com/x/y/-/merge_requests/1"),
        None
    );
    assert_eq!(parse_pr_url("https://github.com/octo/demo/pull/07"), None);
}

// Ported from pr-status.test.ts "fills rows, rolls them up on list items and returns them on the detail in prs order"
// (the list-item rollup is not part of this service)
#[tokio::test]
async fn poller_fills_rows_in_prs_order() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(1, PrState::Open);
    f.set_pr(2, PrState::Draft);
    f.set_checks(1, PrChecks::Success);
    f.set_checks(2, PrChecks::Failure);
    let t = f
        .task(
            &p,
            &[
                url(2),
                "https://gitlab.com/x/y/-/merge_requests/1".into(),
                url(1),
            ],
            "in_progress",
        )
        .await;
    f.events.lock().unwrap().clear();
    assert_eq!(
        f.poll().await,
        PrPollResult {
            fetched: 2,
            stopped: None
        }
    );
    let d = f.detail(&t).await;
    let got: Vec<_> = d
        .pr_statuses
        .iter()
        .map(|s| (s.number, s.state, s.checks, s.error.clone()))
        .collect();
    assert_eq!(
        got,
        vec![
            (2, PrState::Draft, PrChecks::Failure, None),
            (1, PrState::Open, PrChecks::Success, None)
        ]
    );
    assert_eq!(d.pr_statuses[0].checked_at, Some(iso_ms(T0)));
    assert!(f.task_changed(&t) >= 1);
}

// Ported from pr-status.test.ts "polls open PRs again only after the interval, merged never, with the ETag (304 keeps
// the row)"
#[tokio::test]
async fn polls_after_the_interval_with_the_etag() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(1, PrState::Open);
    f.set_pr_merged(2, PrState::Merged, Some("2026-01-01T00:00:00Z"));
    let t = f.task(&p, &[url(1), url(2)], "in_progress").await;
    f.poll().await;
    f.clear_calls();
    assert_eq!(f.poll().await.fetched, 0);
    f.advance(PR_POLL_INTERVAL_MS);
    f.set_checks(1, PrChecks::Pending);
    f.events.lock().unwrap().clear();
    assert_eq!(f.poll().await.fetched, 1);
    assert_eq!(f.calls(), vec!["pr 1", "checks sha1"]);
    assert_eq!(
        f.gh.0.lock().unwrap().etags_seen.last().unwrap().as_deref(),
        Some("\"1-open-PR 1\"")
    );
    let row = f.row(&url(1)).await;
    assert_eq!((row.checks.as_str(), row.error), ("pending", None));
    assert_eq!(f.task_changed(&t), 1);
    f.advance(PR_POLL_INTERVAL_MS);
    f.events.lock().unwrap().clear();
    f.poll().await;
    assert_eq!(f.task_changed(&t), 0); // nothing changed, no event
}

// Ported from pr-status.test.ts "skips done, archived and deleted tasks; respects the per-tick budget"
#[tokio::test]
async fn skips_done_archived_deleted_and_respects_the_budget() {
    let f = fx().await;
    let p = f.project(None, false).await;
    let b = PR_POLL_BUDGET as i64;
    for n in 1..=b + 5 {
        f.set_pr(n, PrState::Open);
    }
    let nums: Vec<String> = (1..=b + 2).map(url).collect();
    f.task(&p, &nums, "in_progress").await;
    f.task(&p, &[url(b + 3)], "done").await;
    let archived = f.task(&p, &[url(b + 4)], "in_progress").await;
    f.update(&archived, json!({"status": "done"})).await;
    f.update(&archived, json!({"archived": true})).await;
    let deleted = f.task(&p, &[url(b + 5)], "in_progress").await;
    f.services
        .get::<TasksService>()
        .delete(&deleted, &ui())
        .await
        .unwrap();
    assert_eq!(f.poll().await.fetched, PR_POLL_BUDGET);
    assert_eq!(f.poll().await.fetched, 2);
    assert_eq!(f.poll().await.fetched, 0);
}

// Ported from pr-status.test.ts "stores a per-PR error and keeps polling the others"
#[tokio::test]
async fn stores_a_per_pr_error_and_goes_on() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(2, PrState::Open);
    let t = f.task(&p, &[url(1), url(2)], "in_progress").await;
    f.poll().await;
    let d = f.detail(&t).await;
    let (s1, s2) = (&d.pr_statuses[0], &d.pr_statuses[1]);
    assert_eq!(s1.number, 1);
    assert_eq!(s1.checked_at, None);
    assert_eq!(
        s1.error.as_deref(),
        Some("Pull request not found (or token lacks access): octo/demo#1")
    );
    assert_eq!(
        (s2.number, s2.state, s2.error.clone()),
        (2, PrState::Open, None)
    );
}

// Ported from pr-status.test.ts "pauses after a rate limit until the reset and does nothing without a token"
#[tokio::test]
async fn pauses_after_a_rate_limit_and_stops_without_a_token() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(1, PrState::Open);
    f.task(&p, &[url(1)], "in_progress").await;
    f.gh.0.lock().unwrap().fail = Some(GhError {
        retry_at: Some(T0 + 60_000),
        ..gh("rate_limit", "GitHub rate limit")
    });
    assert_eq!(
        f.poll().await,
        PrPollResult {
            fetched: 0,
            stopped: Some("rate_limit".into())
        }
    );
    f.gh.0.lock().unwrap().fail = None;
    f.clear_calls();
    f.advance(30_000);
    assert_eq!(f.poll().await.stopped.as_deref(), Some("rate_limit"));
    assert!(f.calls().is_empty());
    f.advance(30_000);
    assert_eq!(f.poll().await.fetched, 1);

    f.svc.reset_for_tests();
    f.gh.0.lock().unwrap().configured = false;
    f.advance(PR_POLL_INTERVAL_MS);
    f.clear_calls();
    assert_eq!(
        f.poll().await,
        PrPollResult {
            fetched: 0,
            stopped: Some("not_configured".into())
        }
    );
    assert!(f.calls().is_empty());
}

// --- pr.merged and the merge action

struct MergeCase {
    action: Option<&'static str>,
    review: bool,
    status: &'static str,
    second: Option<PrState>,
}

impl Fx {
    /// `mergeAfterOpen`: polls PR 1 (and 2) open, merges them, polls again; the task's detail.
    async fn merge_after_open(&self, c: MergeCase) -> (String, TaskDetail) {
        let p = self.project(c.action, c.review).await;
        self.set_pr(1, PrState::Open);
        if c.second.is_some() {
            self.set_pr(2, PrState::Open);
        }
        let prs = if c.second.is_some() {
            vec![url(1), url(2)]
        } else {
            vec![url(1)]
        };
        let t = self.task(&p, &prs, c.status).await;
        self.poll().await;
        self.set_pr(1, PrState::Merged);
        if c.second == Some(PrState::Merged) {
            self.set_pr(2, PrState::Merged);
        }
        self.advance(PR_POLL_INTERVAL_MS);
        self.poll().await;
        let d = self.detail(&t).await;
        (t, d)
    }
}

fn plain(action: Option<&'static str>, review: bool, status: &'static str) -> MergeCase {
    MergeCase {
        action,
        review,
        status,
        second: None,
    }
}

// Ported from pr-status.test.ts "records pr.merged once, on the transition only"
#[tokio::test]
async fn records_pr_merged_once() {
    let f = fx().await;
    let (t, d) = f.merge_after_open(plain(None, false, "in_progress")).await;
    let merged = f.merged_activity(&t).await;
    assert_eq!(merged.len(), 1);
    assert_eq!(
        serde_json::Value::Object(merged[0].clone()),
        json!({"url": url(1), "repo": "octo/demo", "number": 1, "mergedAt": iso_ms(T0)})
    );
    assert_eq!(
        serde_json::to_string(&merged[0]).unwrap(),
        format!(
            "{{\"url\":\"{}\",\"repo\":\"octo/demo\",\"number\":1,\"mergedAt\":\"{}\"}}",
            url(1),
            iso_ms(T0)
        )
    );
    assert_eq!(d.task.status, Status::InProgress);
    f.advance(PR_POLL_INTERVAL_MS * 3);
    f.poll().await;
    f.svc.refresh_task(&t, None, &f.gh, &f.pause).await.unwrap();
    assert_eq!(f.merged_activity(&t).await.len(), 1);
}

// Ported from pr-status.test.ts "action $action, gate $review, from $status -> $expected"
#[tokio::test]
async fn merge_action_table() {
    let cases = [
        (Some("done"), false, "in_progress", "done"),
        (Some("done"), true, "in_progress", "in_review"),
        (Some("in_review"), true, "todo", "in_review"),
        (Some("in_review"), false, "in_progress", "in_progress"),
        (Some("none"), false, "in_progress", "in_progress"),
        (Some("done"), false, "blocked", "done"),
    ];
    for (action, review, status, expected) in cases {
        let f = fx().await;
        let (t, d) = f.merge_after_open(plain(action, review, status)).await;
        let got = serde_json::to_value(d.task.status).unwrap();
        assert_eq!(got, json!(expected), "{action:?} {review} {status}");
        let payload = &f.merged_activity(&t).await[0];
        let moved = payload.get("movedTo").and_then(|v| v.as_str());
        assert_eq!(
            moved,
            (expected != status).then_some(expected),
            "{action:?} {review} {status}"
        );
    }
}

// Ported from pr-status.test.ts "does not move while another linked PR is still open; moves when the last one merges"
#[tokio::test]
async fn does_not_move_while_another_pr_is_open() {
    let f = fx().await;
    let (t, d) = f
        .merge_after_open(MergeCase {
            action: Some("done"),
            review: false,
            status: "in_progress",
            second: Some(PrState::Open),
        })
        .await;
    assert_eq!(d.task.status, Status::InProgress);
    f.set_pr(2, PrState::Merged);
    f.advance(PR_POLL_INTERVAL_MS);
    f.poll().await;
    assert_eq!(f.detail(&t).await.task.status, Status::Done);
}

// Ported from pr-status.test.ts "moves once when both PRs merge in the same tick"
#[tokio::test]
async fn moves_once_when_both_merge_in_one_tick() {
    let f = fx().await;
    let (t, d) = f
        .merge_after_open(MergeCase {
            action: Some("done"),
            review: false,
            status: "in_progress",
            second: Some(PrState::Merged),
        })
        .await;
    assert_eq!(d.task.status, Status::Done);
    let mut moved: Vec<Option<String>> = f
        .merged_activity(&t)
        .await
        .iter()
        .map(|p| {
            p.get("movedTo")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .collect();
    moved.sort();
    assert_eq!(moved, vec![None, Some("done".to_string())]);
}

// Ported from pr-status.test.ts "never touches in_review tasks"
#[tokio::test]
async fn never_touches_in_review_tasks() {
    let f = fx().await;
    let p = f.project(Some("in_review"), true).await;
    f.set_pr(1, PrState::Open);
    let t = f.task(&p, &[url(1)], "in_progress").await;
    f.update(&t, json!({"status": "in_review"})).await;
    f.poll().await;
    f.set_pr(1, PrState::Merged);
    f.advance(PR_POLL_INTERVAL_MS);
    f.poll().await;
    assert_eq!(f.detail(&t).await.task.status, Status::InReview);
}

// Ported from pr-status.test.ts "a PR first seen already merged counts only when it merged recently"
#[tokio::test]
async fn first_seen_merged_counts_only_when_recent() {
    let f = fx().await;
    let p = f.project(Some("done"), false).await;
    f.set_pr_merged(1, PrState::Merged, Some(&iso_ms(T0 - 5 * 60_000)));
    f.set_pr_merged(2, PrState::Merged, Some("2026-01-01T00:00:00Z"));
    let fresh = f.task(&p, &[url(1)], "in_progress").await;
    let old = f.task(&p, &[url(2)], "in_progress").await;
    f.poll().await;
    assert_eq!(f.detail(&fresh).await.task.status, Status::Done);
    assert!(f.merged_activity(&old).await.is_empty());
    assert_eq!(f.detail(&old).await.task.status, Status::InProgress);
}

// --- refresh_task

// Ported from pr-status.test.ts "refetches now, past the interval, with a cooldown per URL"
#[tokio::test]
async fn refresh_task_has_a_cooldown_per_url() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(1, PrState::Open);
    let t = f.task(&p, &[url(1)], "in_progress").await;
    let d = f.svc.refresh_task(&t, None, &f.gh, &f.pause).await.unwrap();
    assert_eq!(d.pr_statuses[0].state, PrState::Open);
    f.set_pr(1, PrState::Closed);
    f.advance(1000);
    let d = f.svc.refresh_task(&t, None, &f.gh, &f.pause).await.unwrap();
    assert_eq!(d.pr_statuses[0].state, PrState::Open); // cooldown
    f.advance(PR_REFRESH_COOLDOWN_MS);
    let d = f
        .svc
        .refresh_task(&t, Some(&format!("{}/", url(1))), &f.gh, &f.pause)
        .await
        .unwrap();
    assert_eq!(d.pr_statuses[0].state, PrState::Closed);
}

// Ported from pr-status.test.ts "400 for an unlinked URL, 409 without a github.com PR, 503 without a token, 404 for
// an unknown task"
#[tokio::test]
async fn refresh_task_errors() {
    let f = fx().await;
    let p = f.project(None, false).await;
    let t = f
        .task(
            &p,
            &["https://gitlab.com/x/y/-/merge_requests/1".into()],
            "in_progress",
        )
        .await;
    let r = |id: &str, u: Option<&str>| {
        let (id, u) = (id.to_string(), u.map(str::to_string));
        let f = &f;
        async move { f.svc.refresh_task(&id, u.as_deref(), &f.gh, &f.pause).await }
    };
    assert!(matches!(
        r(&t, Some(&url(9))).await,
        Err(AwmError::InvalidInput(_))
    ));
    assert_eq!(
        r(&t, None).await.unwrap_err(),
        AwmError::Conflict("Task links no github.com pull request".into())
    );
    let t2 = f.task(&p, &[url(1)], "in_progress").await;
    f.gh.0.lock().unwrap().configured = false;
    let e = r(&t2, None).await.unwrap_err();
    assert_eq!((e.status(), e.message()), (503, "not configured"));
    assert!(matches!(r("nope", None).await, Err(AwmError::NotFound(_))));
}

// Ported from pr-status.test.ts "refetches ... rate limit": a paused refresh fails fast with the 502 pause error and
// a rate limit error starts the pause.
#[tokio::test]
async fn refresh_task_honours_and_starts_the_pause() {
    let f = fx().await;
    let p = f.project(None, false).await;
    f.set_pr(1, PrState::Open);
    let t = f.task(&p, &[url(1)], "in_progress").await;
    f.gh.0.lock().unwrap().fail = Some(GhError {
        retry_at: Some(T0 + 60_000),
        ..gh("rate_limit", "GitHub rate limit")
    });
    let e = f
        .svc
        .refresh_task(&t, None, &f.gh, &f.pause)
        .await
        .unwrap_err();
    assert_eq!((e.status(), e.message()), (502, "GitHub rate limit"));
    f.clear_calls();
    let e = f
        .svc
        .refresh_task(&t, None, &f.gh, &f.pause)
        .await
        .unwrap_err();
    assert_eq!(
        e.message(),
        format!("GitHub rate limit, paused until {}", iso_ms(T0 + 60_000))
    );
    assert!(f.calls().is_empty());
}
