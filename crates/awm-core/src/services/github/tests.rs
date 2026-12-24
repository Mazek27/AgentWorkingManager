//! Ported cases of `github.test.ts` (list / import / export / unlink), `github-rate-limit.test.ts` and
//! `github/rate-limit.test.ts`. The GitHub client is an in-memory fake: no network.

use super::*;
use crate::events::EventBus;
use crate::services::commit_meta::{GhStatus, MemoryRatePause, RatePause};
use crate::services::pr_key_sync::{PrKeySyncService, PrListSource, PullList};
use crate::services::pr_status::{
    PrSource, PrStatusConfig, PrStatusService, PullFetch, pause_error,
};
use crate::services::subtasks::SubtaskOpts;
use awm_db::Db;
use awm_shared::model_a::PrChecks;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};

const T0: i64 = 1_791_892_800_000; // 2026-10-13T12:00:00Z

fn ghe(code: &str, message: &str) -> GhError {
    GhError {
        code: code.into(),
        message: message.into(),
        retry_at: None,
    }
}

#[derive(Default)]
struct State {
    issues: Vec<(GhIssue, bool)>, // (issue, is a PR)
    created: Vec<(String, String, String)>,
    list_calls: Vec<(String, ListIssuesOptions)>,
    fail: Option<GhError>,
    next: i64,
}

/// `fakeGitHub`: issues per number; `fail` makes the next calls fail; `gate` holds `create_issue` until opened.
struct FakeGh {
    repo: String,
    st: Mutex<State>,
    gate: AtomicBool,
    pr_get: AtomicUsize,
    pr_list: AtomicUsize,
}

impl FakeGh {
    fn new() -> Self {
        Self {
            repo: "octo/demo".into(),
            st: Mutex::new(State {
                next: 100,
                ..Default::default()
            }),
            gate: AtomicBool::new(false),
            pr_get: AtomicUsize::new(0),
            pr_list: AtomicUsize::new(0),
        }
    }
    fn add(&self, n: i64, f: impl FnOnce(&mut GhIssue)) {
        let mut i = GhIssue {
            number: n,
            title: format!("Issue {n}"),
            body: Some(format!("Body {n}")),
            state: "open".into(),
            labels: vec![],
            url: format!("https://github.com/{}/issues/{n}", self.repo),
            updated_at: "2026-10-01T00:00:00Z".into(),
            repo: self.repo.clone(),
        };
        f(&mut i);
        let mut st = self.st.lock().unwrap();
        st.issues.retain(|(x, _)| x.number != n);
        st.issues.push((i, false));
    }
    fn add_pr(&self, n: i64) {
        self.add(n, |_| {});
        self.st.lock().unwrap().issues.last_mut().unwrap().1 = true;
    }
    fn fail_with(&self, e: Option<GhError>) {
        self.st.lock().unwrap().fail = e;
    }
    fn created(&self) -> Vec<(String, String, String)> {
        self.st.lock().unwrap().created.clone()
    }
}

impl IssueSource for FakeGh {
    fn github_status(&self) -> BoxFut<'_, GithubStatus> {
        Box::pin(async {
            serde_json::from_value(
                json!({"enabled": true, "configured": true, "tokenSource": "env", "reason": null}),
            )
            .unwrap()
        })
    }
    fn list_issues<'a>(
        &'a self,
        repo: &'a str,
        opts: ListIssuesOptions,
    ) -> BoxFut<'a, Result<Vec<GhIssue>, GhError>> {
        Box::pin(async move {
            let mut st = self.st.lock().unwrap();
            st.list_calls.push((repo.to_string(), opts.clone()));
            if let Some(e) = &st.fail {
                return Err(e.clone());
            }
            Ok(st
                .issues
                .iter()
                .filter(|(i, pr)| {
                    !pr && (opts.state == "all" || i.state == opts.state)
                        && opts.labels.iter().all(|l| i.labels.contains(l))
                })
                .take(opts.limit as usize)
                .map(|(i, _)| i.clone())
                .collect())
        })
    }
    fn get_issue<'a>(&'a self, repo: &'a str, number: i64) -> BoxFut<'a, Result<GhIssue, GhError>> {
        Box::pin(async move {
            let st = self.st.lock().unwrap();
            if let Some(e) = &st.fail {
                return Err(e.clone());
            }
            match st.issues.iter().find(|(i, _)| i.number == number) {
                None => Err(ghe(
                    "not_found",
                    &format!("Repository or issue not found (or token lacks access): {repo}"),
                )),
                Some((_, true)) => {
                    Err(ghe("pull_request", &format!("#{number} is a pull request")))
                }
                Some((i, _)) => Ok(i.clone()),
            }
        })
    }
    fn create_issue<'a>(
        &'a self,
        repo: &'a str,
        title: &'a str,
        body: &'a str,
    ) -> BoxFut<'a, Result<GhIssue, GhError>> {
        Box::pin(async move {
            while self.gate.load(Ordering::SeqCst) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            let number = {
                let mut st = self.st.lock().unwrap();
                if let Some(e) = &st.fail {
                    return Err(e.clone());
                }
                st.created.push((repo.into(), title.into(), body.into()));
                st.next += 1;
                st.next - 1
            };
            let (t, b) = (title.to_string(), body.to_string());
            self.add(number, |i| {
                i.title = t;
                i.body = Some(b);
            });
            Ok(self.st.lock().unwrap().issues.last().unwrap().0.clone())
        })
    }
}

fn status_ok() -> GhStatus {
    GhStatus {
        enabled: true,
        configured: true,
        reason: None,
    }
}

impl PrSource for FakeGh {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async { status_ok() })
    }
    fn get_pull_request<'a>(
        &'a self,
        _repo: &'a str,
        _number: i64,
        _etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullFetch, GhError>> {
        Box::pin(async move {
            self.pr_get.fetch_add(1, Ordering::SeqCst);
            if let Some(e) = &self.st.lock().unwrap().fail {
                return Err(e.clone());
            }
            Err::<PullFetch, _>(ghe("not_found", "not found"))
        })
    }
    fn get_checks<'a>(&'a self, _r: &'a str, _s: &'a str) -> BoxFut<'a, Result<PrChecks, GhError>> {
        Box::pin(async { Ok(PrChecks::None) })
    }
}

impl PrListSource for FakeGh {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async { status_ok() })
    }
    fn list_pull_requests<'a>(
        &'a self,
        _repo: &'a str,
        _limit: u32,
        _etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullList, GhError>> {
        Box::pin(async move {
            self.pr_list.fetch_add(1, Ordering::SeqCst);
            if let Some(e) = &self.st.lock().unwrap().fail {
                return Err(e.clone());
            }
            Ok(PullList::List {
                etag: Some("W/\"v1\"".into()),
                prs: vec![],
            })
        })
    }
}

struct Fx {
    services: Arc<Services>,
    svc: Arc<GithubService>,
    ctx: ServiceContext,
    gh: Arc<FakeGh>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    clock: Arc<AtomicI64>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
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
        svc: services.get::<GithubService>(),
        services,
        ctx,
        gh: Arc::new(FakeGh::new()),
        events,
        clock,
    }
}

fn ui() -> Actor {
    Actor::default()
}

impl Fx {
    async fn project_with(&self, v: serde_json::Value) -> String {
        let mut v = v;
        v["name"] = json!(format!("p-{}", crate::util::new_id()));
        self.services
            .get::<ProjectsService>()
            .create(serde_json::from_value(v).unwrap(), &ui())
            .await
            .unwrap()
            .id
    }
    async fn project(&self) -> String {
        self.project_with(json!({"githubRepo": "octo/demo"})).await
    }
    async fn project_without_repo(&self) -> String {
        self.project_with(json!({})).await
    }
    async fn agent(&self, project_id: &str, name: &str) -> String {
        let id = crate::util::new_id();
        awm_db::query(
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, 't', 't')",
        )
        .bind(&id)
        .bind(name)
        .bind(project_id)
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
        id
    }
    async fn create_task(&self, v: serde_json::Value, opts: CreateOpts) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .create(serde_json::from_value(v).unwrap(), &ui(), opts)
            .await
            .unwrap()
    }
    async fn get(&self, id: &str) -> TaskDetail {
        self.services
            .get::<TasksService>()
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }
    async fn task_count(&self, project_id: &str) -> i64 {
        awm_db::query_scalar("SELECT COUNT(*) FROM tasks WHERE project_id = ?")
            .bind(project_id)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
    async fn import(
        &self,
        pid: &str,
        v: serde_json::Value,
    ) -> Result<ImportGithubIssuesResult, AwmError> {
        self.svc
            .import_issues(pid, &serde_json::from_value(v).unwrap(), &ui(), &*self.gh)
            .await
    }
    async fn activity(&self, task_id: &str) -> Vec<(ActivityType, Map<String, Value>)> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 100, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| (a.activity_type, a.payload))
            .collect()
    }
    fn changed_task_ids(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == awm_shared::model_d::ServerEventType::TaskChanged)
            .filter_map(|e| e.task_id.clone())
            .collect()
    }
    fn query(&self, v: serde_json::Value) -> ListGithubIssuesQuery {
        serde_json::from_value(v).unwrap()
    }
}

// --- helpers

// Ported from github.test.ts "formatGithubRef / parseExternalRef round-trip; unknown formats are null"
#[test]
fn external_ref_round_trip() {
    let r = format_github_ref("octo/demo", 123);
    assert_eq!(r, "github:octo/demo#123");
    let p = parse_external_ref(&r).unwrap();
    assert_eq!(
        (
            p.provider.as_str(),
            p.repo.as_str(),
            p.number,
            p.url.as_str()
        ),
        (
            "github",
            "octo/demo",
            123,
            "https://github.com/octo/demo/issues/123"
        )
    );
    for bad in [
        "",
        "jira:ABC-1",
        "github:octo#1",
        "github:octo/demo#0",
        "github:octo/demo/x#1",
        "github:octo/demo#1a",
    ] {
        assert!(parse_external_ref(bad).is_none(), "{bad}");
    }
}

// Ported from github.test.ts "exportBody without description, subtasks or commits is just the footer"
#[tokio::test]
async fn export_body_without_anything_is_just_the_footer() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(json!({"projectId": p, "title": "x"}), CreateOpts::default())
        .await;
    assert_eq!(
        export_body(&t),
        format!("---\nExported from AWM [awm:{}]", t.task.id)
    );
}

// --- list_issues

// Ported from github.test.ts "annotates taskId of already linked issues; requires a repo (409) and a known project (404)"
#[tokio::test]
async fn list_issues_annotates_linked_tasks() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    f.gh.add(2, |_| {});
    let res = f.import(&p, json!({"numbers": [1]})).await.unwrap();
    let list = f
        .svc
        .list_issues(&p, &f.query(json!({"state": "open"})), &*f.gh)
        .await
        .unwrap();
    assert_eq!(
        list.iter()
            .map(|i| (i.number, i.task_id.clone()))
            .collect::<Vec<_>>(),
        [(1, Some(res.created[0].task_id.clone())), (2, None)]
    );
    let no_repo = f.project_without_repo().await;
    assert!(matches!(
        f.svc
            .list_issues(&no_repo, &f.query(json!({})), &*f.gh)
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        f.svc.list_issues("nope", &f.query(json!({})), &*f.gh).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from github.test.ts "falls back to a github.com repoUrl when githubRepo is unset"
#[tokio::test]
async fn list_issues_falls_back_to_the_repo_url() {
    let f = fx().await;
    let p = f
        .project_with(json!({"repoUrl": "https://github.com/octo/demo.git"}))
        .await;
    f.gh.add(1, |_| {});
    f.svc
        .list_issues(&p, &f.query(json!({"labels": "bug, p1"})), &*f.gh)
        .await
        .unwrap();
    let st = f.gh.st.lock().unwrap();
    let (repo, o) = &st.list_calls[0];
    assert_eq!(repo, "octo/demo");
    assert_eq!(
        (o.state.as_str(), o.labels.clone(), o.limit),
        ("open", vec!["bug".to_string(), "p1".into()], 50)
    );
}

// --- import_issues

// Ported from github.test.ts "creates todo / done tasks with externalRef and the task.created payload; emits task.changed per task"
#[tokio::test]
async fn import_creates_todo_and_done_tasks() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    f.gh.add(2, |i| {
        i.state = "closed".into();
        i.body = Some("   ".into());
    });
    f.events.lock().unwrap().clear();
    let res = f.import(&p, json!({"state": "all"})).await.unwrap();
    assert!(res.skipped.is_empty() && res.errors.is_empty());
    assert_eq!(
        res.created.iter().map(|c| c.number).collect::<Vec<_>>(),
        [1, 2]
    );
    let t1 = f.get(&res.created[0].task_id).await;
    let t2 = f.get(&res.created[1].task_id).await;
    assert_eq!(
        (
            t1.task.title.as_str(),
            t1.task.description.as_deref(),
            json!(t1.task.status),
            t1.task.external_ref.as_deref(),
            t1.task.assigned_agent_id.clone()
        ),
        (
            "Issue 1",
            Some("Body 1"),
            json!("todo"),
            Some("github:octo/demo#1"),
            None
        )
    );
    assert_eq!(
        (
            json!(t2.task.status),
            t2.task.description.clone(),
            t2.task.external_ref.as_deref()
        ),
        (json!("done"), None, Some("github:octo/demo#2"))
    );
    let act = f.activity(&t1.task.id).await;
    assert_eq!(act.len(), 1);
    assert_eq!(act[0].0, ActivityType::TaskCreated);
    let keys: Vec<&String> = act[0].1.keys().collect();
    // `jsonb` does not keep the order of object keys.
    if !crate::on_pg() {
        assert_eq!(
            keys,
            [
                "title",
                "key",
                "subtaskCount",
                "status",
                "priority",
                "externalRef"
            ]
        );
    }
    assert_eq!(act[0].1["title"], "Issue 1");
    assert!(act[0].1["key"].is_string());
    assert_eq!(
        (
            &act[0].1["subtaskCount"],
            &act[0].1["status"],
            &act[0].1["priority"],
            &act[0].1["externalRef"]
        ),
        (
            &json!(0),
            &json!("todo"),
            &json!("p2"),
            &json!("github:octo/demo#1")
        )
    );
    let changed = f.changed_task_ids();
    assert!(changed.contains(&t1.task.id) && changed.contains(&t2.task.id));
}

// Ported from github.test.ts "imports closed issues as done on a review-gate project, also with an agent actor (reviewed upstream)"
#[tokio::test]
async fn import_closed_issues_as_done_under_the_review_gate() {
    let f = fx().await;
    let p = f.project().await;
    f.services
        .get::<ProjectsService>()
        .update(
            &p,
            serde_json::from_value(json!({"reviewRequired": true})).unwrap(),
            &ui(),
            Default::default(),
        )
        .await
        .unwrap();
    let agent = f.agent(&p, "importer").await;
    f.gh.add(1, |_| {});
    f.gh.add(2, |i| i.state = "closed".into());
    let res = f
        .svc
        .import_issues(
            &p,
            &serde_json::from_value(json!({"state": "all"})).unwrap(),
            &Actor::agent(&agent),
            &*f.gh,
        )
        .await
        .unwrap();
    assert_eq!(res.created.len(), 2);
    let (t1, t2) = (
        f.get(&res.created[0].task_id).await,
        f.get(&res.created[1].task_id).await,
    );
    assert_eq!(
        (json!(t1.task.status), json!(t2.task.status)),
        (json!("todo"), json!("done"))
    );
    // the gate still holds for a normal agent transition
    let r = f
        .services
        .get::<TasksService>()
        .update(
            &t1.task.id,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &Actor::agent(&agent),
        )
        .await;
    assert!(matches!(r, Err(AwmError::Conflict(_))), "{r:?}");
}

// Ported from github.test.ts "skips already linked issues (idempotent re-import) without refreshing them"
#[tokio::test]
async fn import_skips_linked_issues() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    let first = f.import(&p, json!({"numbers": [1]})).await.unwrap();
    let id = first.created[0].task_id.clone();
    f.services
        .get::<TasksService>()
        .update(
            &id,
            serde_json::from_value(json!({"title": "Renamed"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    f.gh.add(1, |i| i.title = "Changed upstream".into());
    let again = f.import(&p, json!({"numbers": [1, 1]})).await.unwrap();
    assert!(again.created.is_empty() && again.errors.is_empty());
    assert_eq!(
        (again.skipped[0].number, again.skipped[0].task_id.as_str()),
        (1, id.as_str())
    );
    assert_eq!(f.get(&id).await.task.title, "Renamed");
    assert_eq!(f.task_count(&p).await, 1);
    // The same issue may be linked in another project.
    let other = f.project().await;
    assert_eq!(
        f.import(&other, json!({"numbers": [1]}))
            .await
            .unwrap()
            .created
            .len(),
        1
    );
}

// Ported from github.test.ts "truncates long titles and bodies"
#[tokio::test]
async fn import_truncates_long_titles_and_bodies() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |i| {
        i.title = "T".repeat(400);
        i.body = Some("B".repeat(GITHUB_BODY_MAX + 50));
    });
    f.gh.add(2, |i| i.title = "  ".into());
    let res = f.import(&p, json!({"numbers": [1, 2]})).await.unwrap();
    let t = f.get(&res.created[0].task_id).await;
    assert_eq!(utf16_len(&t.task.title), GITHUB_TITLE_MAX);
    assert!(t.task.title.ends_with('…'));
    let d = t.task.description.unwrap();
    assert_eq!(utf16_len(&d), GITHUB_BODY_MAX);
    assert!(d.ends_with("[truncated, see https://github.com/octo/demo/issues/1]"));
    assert_eq!(f.get(&res.created[1].task_id).await.task.title, "Issue #2");
}

// Ported from github.test.ts "reports PR and 404 numbers in errors and imports the rest"
#[tokio::test]
async fn import_reports_pr_and_missing_numbers() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    f.gh.add_pr(2);
    let res = f.import(&p, json!({"numbers": [1, 2, 3]})).await.unwrap();
    assert_eq!(
        res.created.iter().map(|c| c.number).collect::<Vec<_>>(),
        [1]
    );
    assert_eq!(
        res.errors
            .iter()
            .map(|e| (e.number, e.error.as_str()))
            .collect::<Vec<_>>(),
        [
            (2, "#2 is a pull request"),
            (
                3,
                "Repository or issue not found (or token lacks access): octo/demo"
            )
        ]
    );
}

// Ported from github.test.ts "token / availability errors abort the import as UpstreamError and write nothing"
#[tokio::test]
async fn import_aborts_on_upstream_errors() {
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    f.gh.fail_with(Some(ghe("auth", "GitHub token rejected")));
    let e = f.import(&p, json!({"numbers": [1]})).await.unwrap_err();
    assert_eq!(
        (e.status(), e.to_string()),
        (502, "GitHub token rejected".to_string())
    );
    f.gh.fail_with(Some(ghe("not_configured", "not configured")));
    let e = f.import(&p, json!({})).await.unwrap_err();
    assert_eq!(e.status(), 503);
    assert_eq!(f.task_count(&p).await, 0);
}

// Ported from github.test.ts "requires githubRepo"
#[tokio::test]
async fn import_requires_a_repo() {
    let f = fx().await;
    let p = f.project_without_repo().await;
    let e = f.import(&p, json!({})).await.unwrap_err();
    assert!(e.to_string().contains("Project has no githubRepo"));
    assert!(f.gh.st.lock().unwrap().list_calls.is_empty());
}

// Ported from github.test.ts "rolls back every row on a DB error" (the second insert fails in a trigger)
#[tokio::test]
async fn import_rolls_back_every_row_on_a_db_error() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    let p = f.project().await;
    f.gh.add(1, |_| {});
    f.gh.add(2, |_| {});
    awm_db::query(
        "CREATE TRIGGER fail_second BEFORE INSERT ON tasks WHEN NEW.external_ref = 'github:octo/demo#2' \
         BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    )
    .execute(f.ctx.db.pool())
    .await
    .unwrap();
    assert!(f.import(&p, json!({})).await.is_err());
    assert_eq!(f.task_count(&p).await, 0);
}

// Ported from github.test.ts "attributes the import to the acting agent"
#[tokio::test]
async fn import_is_attributed_to_the_acting_agent() {
    let f = fx().await;
    let p = f.project().await;
    let agent = f.agent(&p, "importer").await;
    f.gh.add(1, |_| {});
    let res = f
        .svc
        .import_issues(
            &p,
            &serde_json::from_value(json!({})).unwrap(),
            &Actor::agent(&agent),
            &*f.gh,
        )
        .await
        .unwrap();
    let rows = f
        .services
        .get::<ActivityService>()
        .list_for_task(&res.created[0].task_id, 10, None)
        .await
        .unwrap();
    assert_eq!(rows[0].agent_name.as_deref(), Some("importer"));
}

// --- export_task

// Ported from github.test.ts "builds the body (description, checklist, [awm:id] marker, commits) and links the task"
#[tokio::test]
async fn export_builds_the_body_and_links_the_task() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "Ship it", "description": "Details", "subtasks": ["a", "b"]}),
            CreateOpts::default(),
        )
        .await;
    f.services
        .get::<crate::services::subtasks::SubtasksService>()
        .update(
            &t.subtasks[0].id,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &ui(),
            SubtaskOpts::default(),
        )
        .await
        .unwrap();
    f.services
        .get::<TasksService>()
        .add_links(
            &t.task.id,
            &serde_json::from_value(json!({"commits": ["abcdef1234567"]})).unwrap(),
            &ui(),
            &Default::default(),
        )
        .await
        .unwrap();
    f.events.lock().unwrap().clear();
    let linked = f.svc.export_task(&t.task.id, &ui(), &*f.gh).await.unwrap();
    assert_eq!(
        f.gh.created(),
        [(
            "octo/demo".to_string(),
            "Ship it".to_string(),
            format!(
                "Details\n\n- [x] a\n- [ ] b\n\n---\nExported from AWM [awm:{}]\nCommits: abcdef1234567",
                t.task.id
            )
        )]
    );
    assert_eq!(
        linked.task.external_ref.as_deref(),
        Some("github:octo/demo#100")
    );
    let a = &f.activity(&t.task.id).await[0];
    assert_eq!(a.0, ActivityType::TaskLinked);
    assert_eq!(
        Value::Object(a.1.clone()),
        json!({"externalRef": "github:octo/demo#100", "url": "https://github.com/octo/demo/issues/100", "via": "export"})
    );
    assert!(f.changed_task_ids().contains(&t.task.id));
}

// Ported from github.test.ts "rejects a linked task without calling GitHub; 404 / 409 without repo"
#[tokio::test]
async fn export_rejects_linked_tasks_and_missing_repos() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "x"}),
            CreateOpts {
                external_ref: Some("github:octo/demo#5".into()),
                ..Default::default()
            },
        )
        .await;
    let e = f
        .svc
        .export_task(&t.task.id, &ui(), &*f.gh)
        .await
        .unwrap_err();
    assert!(
        e.to_string()
            .contains("Task is already linked to github:octo/demo#5")
    );
    assert!(matches!(
        f.svc.export_task("nope", &ui(), &*f.gh).await,
        Err(AwmError::NotFound(_))
    ));
    let none = f.project_without_repo().await;
    let no_repo = f
        .create_task(
            json!({"projectId": none, "title": "y"}),
            CreateOpts::default(),
        )
        .await;
    assert!(matches!(
        f.svc.export_task(&no_repo.task.id, &ui(), &*f.gh).await,
        Err(AwmError::Conflict(_))
    ));
    assert!(f.gh.created().is_empty());
}

// Ported from github.test.ts "rejects a concurrent export of the same task (409), only one issue is created"
#[tokio::test]
async fn export_rejects_a_concurrent_export() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "once"}),
            CreateOpts::default(),
        )
        .await;
    f.gh.gate.store(true, Ordering::SeqCst);
    let (svc, gh, id) = (f.svc.clone(), f.gh.clone(), t.task.id.clone());
    let first = tokio::spawn(async move { svc.export_task(&id, &Actor::default(), &*gh).await });
    // the first call reaches `create_issue` (it holds the in-flight lock) before the second starts
    while !f.svc.exporting.lock().unwrap().contains(&t.task.id) {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let e = f
        .svc
        .export_task(&t.task.id, &ui(), &*f.gh)
        .await
        .unwrap_err();
    assert!(
        e.to_string()
            .contains("An export of this task is already in progress")
    );
    f.gh.gate.store(false, Ordering::SeqCst);
    let done = first.await.unwrap().unwrap();
    assert_eq!(
        done.task.external_ref.as_deref(),
        Some("github:octo/demo#100")
    );
    assert_eq!(f.gh.created().len(), 1);
    let e = f
        .svc
        .export_task(&t.task.id, &ui(), &*f.gh)
        .await
        .unwrap_err();
    assert!(e.to_string().contains("already linked"));
}

// Ported from github.test.ts "upstream failure leaves the task unchanged and records nothing; the lock is released"
#[tokio::test]
async fn export_failure_changes_nothing_and_releases_the_lock() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "fails"}),
            CreateOpts::default(),
        )
        .await;
    let before = f.get(&t.task.id).await;
    f.gh.fail_with(Some(ghe(
        "rate_limit",
        "GitHub rate limit, try again later",
    )));
    let e = f
        .svc
        .export_task(&t.task.id, &ui(), &*f.gh)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    assert_eq!(f.get(&t.task.id).await, before);
    f.gh.fail_with(None);
    assert!(
        f.svc
            .export_task(&t.task.id, &ui(), &*f.gh)
            .await
            .unwrap()
            .task
            .external_ref
            .is_some()
    );
}

// Ported from github.test.ts "a task linked during the export keeps its ref; the error names the orphan issue"
#[tokio::test]
async fn export_of_a_task_linked_meanwhile_names_the_orphan_issue() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "race"}),
            CreateOpts::default(),
        )
        .await;
    f.gh.gate.store(true, Ordering::SeqCst);
    let (svc, gh, id) = (f.svc.clone(), f.gh.clone(), t.task.id.clone());
    let pending = tokio::spawn(async move { svc.export_task(&id, &Actor::default(), &*gh).await });
    while !f.svc.exporting.lock().unwrap().contains(&t.task.id) {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    awm_db::query("UPDATE tasks SET external_ref = ? WHERE id = ?")
        .bind("github:octo/demo#1")
        .bind(&t.task.id)
        .execute(f.ctx.db.pool())
        .await
        .unwrap();
    f.gh.gate.store(false, Ordering::SeqCst);
    let e = pending.await.unwrap().unwrap_err();
    assert!(
        e.to_string()
            .contains("issue https://github.com/octo/demo/issues/100 is not linked"),
        "{e}"
    );
    assert_eq!(
        f.get(&t.task.id).await.task.external_ref.as_deref(),
        Some("github:octo/demo#1")
    );
}

// --- unlink

// Ported from github.test.ts "clears the ref and records task.unlinked"
#[tokio::test]
async fn unlink_clears_the_ref() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": p, "title": "x"}),
            CreateOpts {
                external_ref: Some("github:octo/demo#5".into()),
                ..Default::default()
            },
        )
        .await;
    f.events.lock().unwrap().clear();
    assert_eq!(
        f.svc
            .unlink(&t.task.id, &ui())
            .await
            .unwrap()
            .task
            .external_ref,
        None
    );
    let a = &f.activity(&t.task.id).await[0];
    assert_eq!(a.0, ActivityType::TaskUnlinked);
    assert_eq!(
        Value::Object(a.1.clone()),
        json!({"externalRef": "github:octo/demo#5", "url": "https://github.com/octo/demo/issues/5"})
    );
    assert!(f.changed_task_ids().contains(&t.task.id));
    // Unlinked issues can be imported again.
    f.gh.add(5, |_| {});
    assert_eq!(
        f.import(&p, json!({"numbers": [5]}))
            .await
            .unwrap()
            .created
            .len(),
        1
    );
}

// Ported from github.test.ts "is a no-op when not linked; 404 for an unknown task"
#[tokio::test]
async fn unlink_is_a_noop_when_not_linked() {
    let f = fx().await;
    let p = f.project().await;
    let t = f
        .create_task(json!({"projectId": p, "title": "x"}), CreateOpts::default())
        .await;
    let before = f.activity(&t.task.id).await.len();
    f.events.lock().unwrap().clear();
    f.svc.unlink(&t.task.id, &ui()).await.unwrap();
    assert_eq!(f.activity(&t.task.id).await.len(), before);
    assert!(f.events.lock().unwrap().is_empty());
    assert!(matches!(
        f.svc.unlink("nope", &ui()).await,
        Err(AwmError::NotFound(_))
    ));
}

// --- the shared rate-limit pause (github/rate-limit.test.ts)

fn limited(retry_at: Option<i64>) -> GhError {
    GhError {
        code: "rate_limit".into(),
        message: "GitHub rate limit".into(),
        retry_at,
    }
}

// Ported from rate-limit.test.ts "starts unpaused" / "pauses until the error retryAt (exclusive end)"
#[test]
fn pause_starts_unpaused_and_ends_exclusive() {
    let p = MemoryRatePause::default();
    assert_eq!(p.until(), 0);
    assert!(!p.is_paused(1));
    assert_eq!(p.pause(limited(Some(5000)).retry_at, 1000), 5000);
    assert_eq!(p.until(), 5000);
    assert!(p.is_paused(4999));
    assert!(!p.is_paused(5000));
}

// Ported from rate-limit.test.ts "pauses for the default period without a retryAt" / "only extends, never shortens"
#[test]
fn pause_default_period_and_only_extends() {
    let p = MemoryRatePause::default();
    assert_eq!(p.pause(None, 1000), 1000 + 15 * 60_000);
    let p = MemoryRatePause::default();
    p.pause(Some(9000), 0);
    p.pause(Some(3000), 0);
    assert_eq!(p.until(), 9000);
    p.pause(Some(12_000), 0);
    assert_eq!(p.until(), 12_000);
}

// Ported from rate-limit.test.ts "clear ends the pause; instances are independent" / "error() is the 502 rate_limit error with retryAt"
#[test]
fn pause_clear_and_error() {
    let (a, b) = (MemoryRatePause::default(), MemoryRatePause::default());
    a.pause(Some(9000), 0);
    assert_eq!(b.until(), 0);
    a.clear();
    assert_eq!(a.until(), 0);
    assert!(!a.is_paused(1));
    let p = MemoryRatePause::default();
    p.pause(Some(T0), 0);
    let e = pause_error(&p);
    assert_eq!(
        (e.code.as_str(), e.retry_at, e.message.as_str()),
        (
            "rate_limit",
            Some(T0),
            "GitHub rate limit, paused until 2026-10-13T12:00:00.000Z"
        )
    );
}

// --- one pause shared by the PR status poller / refresh and the PR key sync (github-rate-limit.test.ts)

struct Shared {
    f: Fx,
    status: Arc<PrStatusService>,
    sync: Arc<PrKeySyncService>,
    pause: MemoryRatePause,
    project: String,
    task: String,
}

async fn shared() -> Shared {
    let f = fx().await;
    let project = f.project().await;
    let t = f
        .create_task(
            json!({"projectId": project, "title": "t", "status": "in_progress"}),
            CreateOpts::default(),
        )
        .await;
    f.services
        .get::<TasksService>()
        .update(
            &t.task.id,
            serde_json::from_value(json!({"prs": ["https://github.com/octo/demo/pull/1"]}))
                .unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    Shared {
        status: f.services.get::<PrStatusService>(),
        sync: f.services.get::<PrKeySyncService>(),
        pause: MemoryRatePause::default(),
        project,
        task: t.task.id,
        f,
    }
}

// Ported from github-rate-limit.test.ts "a PR key sync rate limit stops the status poller and refresh without calling GitHub"
#[tokio::test]
async fn key_sync_rate_limit_stops_the_status_poller_and_refresh() {
    let s = shared().await;
    let now = chrono::Utc::now().timestamp_millis();
    s.f.clock.store(now, Ordering::SeqCst);
    s.f.gh.fail_with(Some(limited(Some(now + 60_000))));
    let e = s
        .sync
        .sync_project(&s.project, &ui(), Default::default(), &*s.f.gh, &s.pause)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    assert!(s.pause.is_paused(now));
    s.f.gh.fail_with(None);
    let r = s.status.refresh_due(&*s.f.gh, &s.pause).await.unwrap();
    assert_eq!((r.fetched, r.stopped.as_deref()), (0, Some("rate_limit")));
    let e = s
        .status
        .refresh_task(&s.task, None, &*s.f.gh, &s.pause)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    assert_eq!(s.f.gh.pr_get.load(Ordering::SeqCst), 0);
}

// Ported from github-rate-limit.test.ts "a status poller rate limit stops the key sync"
#[tokio::test]
async fn status_poller_rate_limit_stops_the_key_sync() {
    let s = shared().await;
    s.f.gh.fail_with(Some(limited(Some(T0 + 60_000))));
    let r = s.status.refresh_due(&*s.f.gh, &s.pause).await.unwrap();
    assert_eq!((r.fetched, r.stopped.as_deref()), (0, Some("rate_limit")));
    assert_eq!(s.f.gh.pr_get.load(Ordering::SeqCst), 1);
    s.f.gh.fail_with(None);
    let r = s
        .sync
        .sync_all(T0 + 1000, &*s.f.gh, &s.pause)
        .await
        .unwrap();
    assert_eq!((r.synced, r.stopped.as_deref()), (0, Some("rate_limit")));
    assert_eq!(s.f.gh.pr_list.load(Ordering::SeqCst), 0);
    s.pause.clear();
    let r = s
        .sync
        .sync_all(T0 + 1000, &*s.f.gh, &s.pause)
        .await
        .unwrap();
    assert_eq!(r.stopped, None);
    assert_eq!(s.f.gh.pr_list.load(Ordering::SeqCst), 1);
}

// Ported from github-rate-limit.test.ts "a rate limit escaping refreshTask starts the pause for both"
#[tokio::test]
async fn rate_limit_escaping_refresh_task_pauses_both() {
    let s = shared().await;
    s.f.gh.fail_with(Some(limited(Some(T0 + 60_000))));
    let e = s
        .status
        .refresh_task(&s.task, None, &*s.f.gh, &s.pause)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    assert_eq!(s.pause.until(), T0 + 60_000);
    assert_eq!(s.f.gh.pr_get.load(Ordering::SeqCst), 1);
    s.f.clock.store(T0 + 1000, Ordering::SeqCst);
    let e = s
        .status
        .refresh_task(&s.task, None, &*s.f.gh, &s.pause)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    assert_eq!(s.f.gh.pr_get.load(Ordering::SeqCst), 1);
    let r = s.status.refresh_due(&*s.f.gh, &s.pause).await.unwrap();
    assert_eq!(r.stopped.as_deref(), Some("rate_limit"));
    let r = s
        .sync
        .sync_all(T0 + 1000, &*s.f.gh, &s.pause)
        .await
        .unwrap();
    assert_eq!(r.stopped.as_deref(), Some("rate_limit"));
}

// Ported from github-rate-limit.test.ts "clear() resumes the refresh"
#[tokio::test]
async fn clear_resumes_the_refresh() {
    let s = shared().await;
    s.pause.pause(Some(T0 + 60_000), T0);
    let e = s
        .status
        .refresh_task(&s.task, None, &*s.f.gh, &s.pause)
        .await
        .unwrap_err();
    assert_eq!(e.status(), 502);
    s.pause.clear();
    let _ = s
        .status
        .refresh_task(&s.task, None, &*s.f.gh, &s.pause)
        .await;
    assert_eq!(s.f.gh.pr_get.load(Ordering::SeqCst), 1);
}
