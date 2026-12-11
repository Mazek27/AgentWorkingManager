//! Ported cases of `github/client.test.ts`. A throwaway axum server on a free local port plays GitHub's answers
//! (recorded shapes, rate-limit headers, ETags); tokens are fake strings, the real environment and `gh` are never read.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use awm_core::services::commit_meta::GhError;
use awm_core::services::github::ListIssuesOptions;
use awm_core::services::pr_key_sync::PullList;
use awm_core::services::pr_status::{PullFetch, gh_to_awm};
use awm_integrations::github::*;
use awm_shared::model_a::{PrChecks, PrState};
use awm_shared::model_d::GithubTokenSource;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{Value, json};

const TOKEN: &str = "ghp_test_token_value_123";

#[derive(Clone)]
struct Resp {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: String,
    delay_ms: u64,
}

fn res(body: Value, status: u16) -> Resp {
    Resp {
        status,
        headers: vec![("content-type", "application/json".into())],
        body: body.to_string(),
        delay_ms: 0,
    }
}
fn ok(body: Value) -> Resp {
    res(body, 200)
}
fn with(mut r: Resp, h: &[(&'static str, &str)]) -> Resp {
    r.headers.extend(h.iter().map(|(k, v)| (*k, v.to_string())));
    r
}
fn raw(body: &str, status: u16) -> Resp {
    Resp {
        status,
        headers: vec![],
        body: body.into(),
        delay_ms: 0,
    }
}

#[derive(Clone, Debug)]
struct Call {
    method: String,
    uri: String,
    headers: HeaderMap,
    body: String,
}

impl Call {
    fn h(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

struct Srv {
    url: String,
    calls: Arc<Mutex<Vec<Call>>>,
}

impl Srv {
    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
}

type SrvState = (Arc<Mutex<VecDeque<Resp>>>, Arc<Mutex<Vec<Call>>>);

/// Answers the requests in order; the last answer repeats.
async fn serve(script: Vec<Resp>) -> Srv {
    let state: SrvState = (
        Arc::new(Mutex::new(script.into())),
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = state.1.clone();
    async fn handler(State((script, calls)): State<SrvState>, req: Request) -> Response {
        let (parts, body) = req.into_parts();
        let bytes = to_bytes(body, 1 << 20).await.unwrap();
        calls.lock().unwrap().push(Call {
            method: parts.method.to_string(),
            uri: parts.uri.to_string(),
            headers: parts.headers,
            body: String::from_utf8_lossy(&bytes).into(),
        });
        let r = {
            let mut s = script.lock().unwrap();
            if s.len() > 1 {
                s.pop_front()
            } else {
                s.front().cloned()
            }
        }
        .expect("script");
        if r.delay_ms > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(r.delay_ms)).await;
        }
        let mut b = Response::builder().status(StatusCode::from_u16(r.status).unwrap());
        for (k, v) in &r.headers {
            b = b.header(*k, v);
        }
        b.body(Body::from(r.body)).unwrap()
    }
    let app = Router::new().fallback(handler).with_state(state);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    Srv { url, calls }
}

/// Options with a fake token in a fixed environment and no `gh` (never the real one).
fn no_gh() -> GithubClientOptions {
    let mut o = GithubClientOptions::default().with_env(&[("AWM_GITHUB_TOKEN", TOKEN)]);
    o.gh_token = Arc::new(|| Box::pin(async { None }));
    o
}

fn client(srv: &Srv) -> GithubClient {
    GithubClient::new(GithubClientOptions {
        api_url: srv.url.clone(),
        ..no_gh()
    })
}

fn merged(mut base: Value, over: Value) -> Value {
    for (k, x) in over.as_object().into_iter().flatten() {
        base[k] = x.clone();
    }
    base
}

fn issue(n: i64, over: Value) -> Value {
    merged(
        json!({
            "number": n, "title": format!("Issue {n}"), "body": format!("Body {n}"), "state": "open",
            "labels": [{"name": "bug"}, "raw-label"],
            "html_url": format!("https://github.com/Octo/Demo/issues/{n}"), "updated_at": "2026-10-01T00:00:00Z",
        }),
        over,
    )
}

fn pull(n: i64, over: Value) -> Value {
    merged(
        json!({
            "number": n, "title": format!("PR {n}"), "state": "open", "draft": false, "merged": false, "merged_at": null,
            "html_url": format!("https://github.com/Octo/Demo/pull/{n}"), "head": {"sha": "abc123"},
        }),
        over,
    )
}

fn pr(n: i64, over: Value) -> Value {
    merged(
        json!({
            "number": n, "title": format!("PR {n}"), "html_url": format!("https://github.com/Octo/Demo/pull/{n}"),
            "head": {"ref": format!("feat/branch-{n}")}, "state": "open", "merged_at": null, "draft": false,
        }),
        over,
    )
}

fn opts(state: &str, limit: u32, labels: &[&str]) -> ListIssuesOptions {
    ListIssuesOptions {
        state: state.into(),
        labels: labels.iter().map(|s| s.to_string()).collect(),
        limit,
    }
}

fn q(uri: &str, key: &str) -> Option<String> {
    url::Url::parse(&format!("http://x{uri}"))
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into())
}

fn rate_limited(message: String) -> Resp {
    with(
        res(json!({ "message": message }), 403),
        &[
            ("x-ratelimit-remaining", "0"),
            ("x-ratelimit-reset", "1800000000"),
        ],
    )
}

// Ported from client.test.ts "sends bearer + api-version headers to api.github.com and maps issues"
#[tokio::test]
async fn sends_headers_and_maps_issues() {
    let srv = serve(vec![ok(json!([issue(1, json!({}))]))]).await;
    let issues = client(&srv)
        .list_issues("octo/demo", &opts("open", 30, &["bug", "p1"]))
        .await
        .unwrap();
    let c = &srv.calls()[0];
    assert!(c.uri.starts_with("/repos/octo/demo/issues?"));
    assert_eq!(q(&c.uri, "state").as_deref(), Some("open"));
    assert_eq!(q(&c.uri, "per_page").as_deref(), Some("30"));
    assert_eq!(q(&c.uri, "labels").as_deref(), Some("bug,p1"));
    assert_eq!(
        c.h("authorization"),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    assert_eq!(c.h("x-github-api-version"), Some("2022-11-28"));
    assert_eq!(c.h("accept"), Some("application/vnd.github+json"));
    assert_eq!(c.h("user-agent"), Some("awm"));
    assert_eq!(issues.len(), 1);
    let i = &issues[0];
    assert_eq!(
        (i.number, i.title.as_str(), i.body.as_deref()),
        (1, "Issue 1", Some("Body 1"))
    );
    assert_eq!(i.state, "open");
    assert_eq!(i.labels, ["bug", "raw-label"]);
    assert_eq!(i.url, "https://github.com/Octo/Demo/issues/1");
    assert_eq!(i.updated_at, "2026-10-01T00:00:00Z");
    assert_eq!(i.repo, "Octo/Demo");
}

// Ported from client.test.ts "listIssues drops pull requests; getIssue rejects one"
#[tokio::test]
async fn list_issues_drops_prs_and_get_issue_rejects_one() {
    let srv = serve(vec![
        ok(json!([
            issue(1, json!({})),
            issue(2, json!({"pull_request": {"url": "x"}})),
            issue(3, json!({}))
        ])),
        ok(issue(2, json!({"pull_request": {}}))),
    ])
    .await;
    let c = client(&srv);
    let all = c
        .list_issues("octo/demo", &opts("all", 50, &[]))
        .await
        .unwrap();
    assert_eq!(all.iter().map(|i| i.number).collect::<Vec<_>>(), [1, 3]);
    let e = c.get_issue("octo/demo", 2).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("pull_request", "#2 is a pull request")
    );
}

// Ported from client.test.ts "createIssue posts title and body"
#[tokio::test]
async fn create_issue_posts_title_and_body() {
    let srv = serve(vec![res(issue(9, json!({"title": "New"})), 201)]).await;
    let created = client(&srv)
        .create_issue("octo/demo", "New", "Text")
        .await
        .unwrap();
    assert_eq!(created.number, 9);
    let c = &srv.calls()[0];
    assert_eq!(
        (c.method.as_str(), c.uri.as_str()),
        ("POST", "/repos/octo/demo/issues")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&c.body).unwrap(),
        json!({"title": "New", "body": "Text"})
    );
}

// Ported from client.test.ts "token resolution order: AWM_GITHUB_TOKEN > GH_TOKEN > GITHUB_TOKEN > gh"
#[tokio::test]
async fn token_resolution_order() {
    async fn used(
        env: &[(&str, &str)],
        gh: Option<&str>,
    ) -> (Option<String>, Option<GithubTokenSource>) {
        let srv = serve(vec![ok(issue(1, json!({})))]).await;
        let gh = gh.map(str::to_string);
        let mut o = GithubClientOptions::default().with_env(env);
        o.api_url = srv.url.clone();
        o.gh_token = Arc::new(move || {
            let g = gh.clone();
            Box::pin(async move { g })
        });
        let c = GithubClient::new(o);
        c.get_issue("o/r", 1).await.unwrap();
        let auth = srv.calls()[0].h("authorization").map(str::to_string);
        (auth, c.status().await.token_source)
    }
    let b = |t: &str| Some(format!("Bearer {t}"));
    assert_eq!(
        used(
            &[
                ("AWM_GITHUB_TOKEN", "a"),
                ("GH_TOKEN", "b"),
                ("GITHUB_TOKEN", "c")
            ],
            Some("d")
        )
        .await
        .0,
        b("a")
    );
    assert_eq!(
        used(&[("GH_TOKEN", "b"), ("GITHUB_TOKEN", "c")], Some("d"))
            .await
            .0,
        b("b")
    );
    assert_eq!(
        used(
            &[("GITHUB_TOKEN", "c"), ("AWM_GITHUB_TOKEN", "  ")],
            Some("d")
        )
        .await
        .0,
        b("c")
    );
    assert_eq!(
        used(&[], Some("d")).await,
        (b("d"), Some(GithubTokenSource::Gh))
    );
    assert_eq!(
        used(&[("GH_TOKEN", "b")], None).await.1,
        Some(GithubTokenSource::Env)
    );
}

// Ported from client.test.ts "gh failure yields configured:false and 503 without calling fetch; a later gh login is picked up"
#[tokio::test]
async fn gh_failure_is_not_configured_and_a_later_login_is_picked_up() {
    let srv = serve(vec![ok(issue(1, json!({})))]).await;
    let gh: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let g2 = gh.clone();
    let mut o = GithubClientOptions::default().with_env(&[]);
    o.api_url = srv.url.clone();
    o.gh_token = Arc::new(move || {
        let v = g2.lock().unwrap().clone();
        Box::pin(async move { v })
    });
    let c = GithubClient::new(o);
    let s = c.status().await;
    assert_eq!(
        (s.enabled, s.configured, s.token_source),
        (true, false, None)
    );
    assert_eq!(s.reason.as_deref(), Some(NOT_CONFIGURED_REASON));
    let e = c.get_issue("o/r", 1).await.unwrap_err();
    assert_eq!(e.code, "not_configured");
    assert_eq!(gh_to_awm(e).status(), 503);
    assert!(srv.calls().is_empty());
    *gh.lock().unwrap() = Some("later".into());
    c.get_issue("o/r", 1).await.unwrap();
    assert_eq!(srv.calls()[0].h("authorization"), Some("Bearer later"));
}

// Ported from client.test.ts "re-resolves the token once after a 401 and retries with the new one"
#[tokio::test]
async fn reresolves_the_token_once_after_a_401() {
    let srv = serve(vec![
        res(json!({"message": "Bad credentials"}), 401),
        ok(issue(1, json!({}))),
    ])
    .await;
    let n = Arc::new(Mutex::new(0usize));
    let mut o = GithubClientOptions::default().with_env(&[]);
    o.api_url = srv.url.clone();
    o.gh_token = Arc::new(move || {
        let mut n = n.lock().unwrap();
        let t = ["old-token", "new-token"][(*n).min(1)];
        *n += 1;
        Box::pin(async move { Some(t.to_string()) })
    });
    assert_eq!(
        GithubClient::new(o)
            .get_issue("o/r", 1)
            .await
            .unwrap()
            .number,
        1
    );
    let auth: Vec<_> = srv
        .calls()
        .iter()
        .map(|c| c.h("authorization").unwrap().to_string())
        .collect();
    assert_eq!(auth, ["Bearer old-token", "Bearer new-token"]);
}

// Ported from client.test.ts "a 401 with an unchanged token is "GitHub token rejected" (502), retried at most once"
#[tokio::test]
async fn a_401_with_an_unchanged_token_is_rejected() {
    let srv = serve(vec![res(
        json!({"message": format!("Bad credentials {TOKEN}")}),
        401,
    )])
    .await;
    let e = client(&srv).get_issue("o/r", 1).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("auth", "GitHub token rejected")
    );
    assert_eq!(gh_to_awm(e).status(), 502);
    assert_eq!(srv.calls().len(), 1);
}

// Ported from client.test.ts "maps 404 / 403 / rate limit / 422 / 5xx / network / timeout to UpstreamError without leaking the token"
#[tokio::test]
async fn maps_errors_without_leaking_the_token() {
    let limited = with(
        res(json!({"message": "API rate limit exceeded"}), 403),
        &[
            ("x-ratelimit-remaining", "0"),
            ("x-ratelimit-reset", "1790000000"),
        ],
    );
    let cases: Vec<(Resp, &str, &str)> = vec![
        (
            res(json!({"message": "Not Found"}), 404),
            "Repository or issue not found (or token lacks access): octo/demo",
            "not_found",
        ),
        (
            limited,
            "GitHub rate limit, resets at 2026-09-21T",
            "rate_limit",
        ),
        (
            with(
                res(json!({"message": "slow down"}), 429),
                &[("retry-after", "60")],
            ),
            "GitHub rate limit, retry after 60 s",
            "rate_limit",
        ),
        (
            res(
                json!({"message": format!("Resource not accessible by {TOKEN}")}),
                403,
            ),
            "GitHub denied access to octo/demo: Resource not accessible by ***",
            "forbidden",
        ),
        (
            res(json!({"message": "Validation Failed"}), 422),
            "GitHub rejected the request: Validation Failed",
            "invalid",
        ),
        (raw("oops", 500), "GitHub error 500", "upstream"),
        (
            res(json!({"message": "Issues are disabled"}), 410),
            "Issue deleted or issues disabled: octo/demo",
            "gone",
        ),
        (
            raw("not json", 200),
            "GitHub returned an invalid response",
            "upstream",
        ),
    ];
    for (resp, message, code) in cases {
        let srv = serve(vec![resp]).await;
        let e = client(&srv).get_issue("octo/demo", 1).await.unwrap_err();
        assert_eq!(e.code, code);
        assert!(e.message.starts_with(message), "{} vs {message}", e.message);
        assert!(!e.message.contains(TOKEN));
        assert_eq!(gh_to_awm(e).status(), 502);
    }
    // network: nothing listens on the port
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    drop(l);
    let e = GithubClient::new(GithubClientOptions {
        api_url: url,
        ..no_gh()
    })
    .get_issue("octo/demo", 1)
    .await
    .unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("unreachable", "GitHub unreachable")
    );
    // timeout
    let mut slow = ok(issue(1, json!({})));
    slow.delay_ms = 400;
    let srv = serve(vec![slow]).await;
    let c = GithubClient::new(GithubClientOptions {
        api_url: srv.url.clone(),
        timeout_ms: 50,
        ..no_gh()
    });
    let e = c.get_issue("octo/demo", 1).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("unreachable", "GitHub unreachable (timed out)")
    );
}

// Ported from client.test.ts "a disabled client returns 503 without resolving a token or calling fetch"
#[tokio::test]
async fn a_disabled_client_makes_no_request() {
    let srv = serve(vec![ok(issue(1, json!({})))]).await;
    let called = Arc::new(Mutex::new(false));
    let c2 = called.clone();
    let mut o = GithubClientOptions {
        api_url: srv.url.clone(),
        enabled: false,
        ..GithubClientOptions::default().with_env(&[])
    };
    o.gh_token = Arc::new(move || {
        *c2.lock().unwrap() = true;
        Box::pin(async { Some("x".to_string()) })
    });
    let c = GithubClient::new(o);
    let s = c.status().await;
    assert_eq!(
        (s.enabled, s.configured, s.token_source, s.reason.as_deref()),
        (false, false, None, Some(DISABLED_REASON))
    );
    let e = c
        .list_issues("o/r", &opts("open", 5, &[]))
        .await
        .unwrap_err();
    assert_eq!(e.code, "disabled");
    assert_eq!(gh_to_awm(e).status(), 503);
    assert!(srv.calls().is_empty());
    assert!(!*called.lock().unwrap());
}

// Ported from client.test.ts "listPullRequests maps open, draft, closed and merged PRs and returns the ETag"
#[tokio::test]
async fn list_pull_requests_maps_states_and_etag() {
    let body = json!([
        pr(1, json!({})),
        pr(2, json!({"draft": true})),
        pr(3, json!({"state": "closed"})),
        pr(
            4,
            json!({"state": "closed", "merged_at": "2026-10-01T00:00:00Z"})
        ),
    ]);
    let srv = serve(vec![with(ok(body), &[("etag", "W/\"abc\"")])]).await;
    let PullList::List { etag, prs } = client(&srv)
        .list_pull_requests("octo/demo", 500, None)
        .await
        .unwrap()
    else {
        panic!("not a list")
    };
    let c = &srv.calls()[0];
    assert!(c.uri.starts_with("/repos/octo/demo/pulls?"));
    assert_eq!(q(&c.uri, "state").as_deref(), Some("all"));
    assert_eq!(q(&c.uri, "sort").as_deref(), Some("updated"));
    assert_eq!(q(&c.uri, "direction").as_deref(), Some("desc"));
    assert_eq!(q(&c.uri, "per_page").as_deref(), Some("100"));
    assert!(c.h("if-none-match").is_none());
    assert_eq!(etag.as_deref(), Some("W/\"abc\""));
    let got: Vec<_> = prs
        .iter()
        .map(|p| {
            (
                p.number,
                p.title.clone(),
                p.url.clone(),
                p.head_ref.clone(),
                p.state.clone(),
                p.draft,
            )
        })
        .collect();
    let want = |n: i64, s: &str, d: bool| {
        (
            n,
            format!("PR {n}"),
            format!("https://github.com/Octo/Demo/pull/{n}"),
            format!("feat/branch-{n}"),
            s.to_string(),
            d,
        )
    };
    assert_eq!(
        got,
        [
            want(1, "open", false),
            want(2, "open", true),
            want(3, "closed", false),
            want(4, "merged", false)
        ]
    );
}

// Ported from client.test.ts "listPullRequests sends If-None-Match and returns notModified on 304"
#[tokio::test]
async fn list_pull_requests_sends_if_none_match() {
    let srv = serve(vec![raw("", 304)]).await;
    let r = client(&srv)
        .list_pull_requests("octo/demo", 0, Some("W/\"abc\""))
        .await
        .unwrap();
    assert!(matches!(r, PullList::NotModified));
    let c = &srv.calls()[0];
    assert_eq!(c.h("if-none-match"), Some("W/\"abc\""));
    assert_eq!(q(&c.uri, "per_page").as_deref(), Some("1"));
}

// Ported from client.test.ts "listPullRequests maps rate limit and 404 without leaking the token"
#[tokio::test]
async fn list_pull_requests_maps_rate_limit_and_404() {
    let srv = serve(vec![rate_limited(format!("rate {TOKEN}"))]).await;
    let e = client(&srv)
        .list_pull_requests("octo/demo", 10, None)
        .await
        .unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.retry_at),
        ("rate_limit", Some(1_800_000_000_000))
    );
    assert!(!e.message.contains(TOKEN));
    let srv = serve(vec![with(
        res(json!({"message": "slow down"}), 429),
        &[("retry-after", "60")],
    )])
    .await;
    let before = chrono::Utc::now().timestamp_millis();
    let e = client(&srv)
        .list_pull_requests("octo/demo", 10, None)
        .await
        .unwrap_err();
    assert!(e.retry_at.unwrap() >= before + 60_000);
    let srv = serve(vec![res(json!({"message": "Not Found"}), 404)]).await;
    let e = client(&srv)
        .list_pull_requests("octo/demo", 10, None)
        .await
        .unwrap_err();
    assert_eq!(e.code, "not_found");
    assert!(!e.message.contains(TOKEN));
}

// Ported from client.test.ts "maps PR state: merged > closed, draft only while open"
#[test]
fn pr_state_mapping() {
    assert_eq!(pr_state_of(&json!({"state": "open"})), PrState::Open);
    assert_eq!(
        pr_state_of(&json!({"state": "open", "draft": true})),
        PrState::Draft
    );
    assert_eq!(
        pr_state_of(&json!({"state": "closed", "draft": true})),
        PrState::Closed
    );
    assert_eq!(
        pr_state_of(&json!({"state": "closed", "merged": true})),
        PrState::Merged
    );
    assert_eq!(
        pr_state_of(&json!({"state": "closed", "merged_at": "2026-10-01T00:00:00Z"})),
        PrState::Merged
    );
}

// Ported from client.test.ts "aggregates check runs and commit statuses, worst wins"
#[test]
fn checks_aggregation() {
    let run = |s: &str, c: Value| json!({"status": s, "conclusion": c});
    assert_eq!(checks_of_runs(&[]), PrChecks::None);
    assert_eq!(
        checks_of_runs(&[
            run("completed", json!("success")),
            run("completed", json!("skipped"))
        ]),
        PrChecks::Success
    );
    assert_eq!(
        checks_of_runs(&[
            run("completed", json!("neutral")),
            run("queued", Value::Null)
        ]),
        PrChecks::Pending
    );
    assert_eq!(
        checks_of_runs(&[
            json!({"status": "in_progress"}),
            run("completed", json!("timed_out"))
        ]),
        PrChecks::Failure
    );
    for c in ["failure", "cancelled", "action_required"] {
        assert_eq!(
            checks_of_runs(&[run("completed", json!(c))]),
            PrChecks::Failure
        );
    }
    assert_eq!(
        checks_of_status(&json!({"state": "pending", "statuses": []})),
        PrChecks::None
    );
    assert_eq!(
        checks_of_status(&json!({"state": "pending", "statuses": [{}]})),
        PrChecks::Pending
    );
    assert_eq!(
        checks_of_status(&json!({"state": "error", "statuses": [{}]})),
        PrChecks::Failure
    );
    assert_eq!(
        checks_of_status(&json!({"state": "success", "statuses": [{}]})),
        PrChecks::Success
    );
    assert_eq!(worst_checks([]), PrChecks::None);
    assert_eq!(
        worst_checks([PrChecks::Success, PrChecks::None, PrChecks::Pending]),
        PrChecks::Pending
    );
    assert_eq!(
        worst_checks([PrChecks::Pending, PrChecks::Failure, PrChecks::Success]),
        PrChecks::Failure
    );
}

// Ported from client.test.ts "getPullRequest maps the PR and keeps the ETag; a matching If-None-Match gives notModified"
#[tokio::test]
async fn get_pull_request_maps_and_keeps_etag() {
    let srv = serve(vec![
        with(ok(pull(7, json!({"draft": true}))), &[("etag", "W/\"e1\"")]),
        raw("", 304),
    ])
    .await;
    let c = client(&srv);
    let PullFetch::Pr(p) = c.get_pull_request("octo/demo", 7, None).await.unwrap() else {
        panic!("not a PR")
    };
    assert_eq!(
        (p.number, p.title.as_str(), p.state),
        (7, "PR 7", PrState::Draft)
    );
    assert_eq!(
        (p.merged_at.as_deref(), p.head_sha.as_str()),
        (None, "abc123")
    );
    assert_eq!(
        (p.etag.as_deref(), p.url.as_str(), p.repo.as_str()),
        (
            Some("W/\"e1\""),
            "https://github.com/Octo/Demo/pull/7",
            "Octo/Demo"
        )
    );
    assert_eq!(srv.calls()[0].uri, "/repos/octo/demo/pulls/7");
    assert!(srv.calls()[0].h("if-none-match").is_none());
    assert!(matches!(
        c.get_pull_request("octo/demo", 7, Some("W/\"e1\""))
            .await
            .unwrap(),
        PullFetch::NotModified
    ));
    assert_eq!(srv.calls()[1].h("if-none-match"), Some("W/\"e1\""));
}

// Ported from client.test.ts "getPullRequest: 404 names the PR, rate limit keeps its code, token never leaks"
#[tokio::test]
async fn get_pull_request_errors() {
    let srv = serve(vec![
        res(json!({"message": "Not Found"}), 404),
        rate_limited(format!("bad {TOKEN}")),
        res(json!({"message": format!("oops {TOKEN}")}), 500),
    ])
    .await;
    let c = client(&srv);
    let e = c.get_pull_request("octo/demo", 9, None).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        (
            "not_found",
            "Pull request not found (or token lacks access): octo/demo#9"
        )
    );
    let e = c.get_pull_request("octo/demo", 9, None).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.retry_at),
        ("rate_limit", Some(1_800_000_000_000))
    );
    let e: GhError = c.get_pull_request("octo/demo", 9, None).await.unwrap_err();
    assert!(!e.message.contains(TOKEN));
}

// Ported from client.test.ts "getChecks combines check-runs and the combined status of the head commit"
#[tokio::test]
async fn get_checks_combines_runs_and_status() {
    let srv = serve(vec![
        ok(json!({"check_runs": [{"status": "completed", "conclusion": "success"}]})),
        ok(json!({"state": "pending", "statuses": [{"state": "pending"}]})),
        ok(json!({"check_runs": []})),
        ok(json!({"state": "pending", "statuses": []})),
    ])
    .await;
    let c = client(&srv);
    assert_eq!(
        c.get_checks("octo/demo", "abc123").await.unwrap(),
        PrChecks::Pending
    );
    assert_eq!(
        srv.calls()[0].uri,
        "/repos/octo/demo/commits/abc123/check-runs?per_page=100"
    );
    assert_eq!(srv.calls()[1].uri, "/repos/octo/demo/commits/abc123/status");
    assert_eq!(
        c.get_checks("octo/demo", "abc123").await.unwrap(),
        PrChecks::None
    );
}

// Ported from client.test.ts "getCommit maps subject (first line, max 300), author, login and date; 404 names the commit"
#[tokio::test]
async fn get_commit_maps_fields() {
    let srv = serve(vec![
        ok(json!({"sha": "ABCDEF1234567890abcdef1234567890abcdef12",
            "commit": {"message": format!("{}\n\nbody", "x".repeat(400)), "author": {"name": "Ann", "date": "2026-10-01T10:00:00Z"}},
            "author": {"login": "ann"}})),
        ok(json!({"sha": "a".repeat(40), "commit": {"message": "m", "author": {"name": "Bob", "date": "2026-10-02T10:00:00Z"}}, "author": null})),
        res(json!({"message": "No commit found"}), 404),
        res(json!({"message": "No commit found for SHA"}), 422),
    ])
    .await;
    let c = client(&srv);
    let a = c.get_commit("octo/demo", "abcdef1").await.unwrap();
    assert_eq!(srv.calls()[0].uri, "/repos/octo/demo/commits/abcdef1");
    assert_eq!(a.sha, "abcdef1234567890abcdef1234567890abcdef12");
    assert_eq!(a.subject, Some("x".repeat(300)));
    assert_eq!(
        (
            a.author.as_deref(),
            a.author_login.as_deref(),
            a.committed_at.as_deref()
        ),
        (Some("Ann"), Some("ann"), Some("2026-10-01T10:00:00Z"))
    );
    let b = c.get_commit("octo/demo", "aaaa").await.unwrap();
    assert_eq!((b.subject.as_deref(), b.author_login), (Some("m"), None));
    assert_eq!(
        c.get_commit("octo/demo", "bbbb").await.unwrap_err().code,
        "not_found"
    );
    assert_eq!(
        c.get_commit("octo/demo", "cccc").await.unwrap_err().code,
        "invalid"
    );
}

// Ported from client.test.ts "getPullRequest without a token is a 503 and makes no request"
#[tokio::test]
async fn get_pull_request_without_a_token_makes_no_request() {
    let srv = serve(vec![ok(pull(1, json!({})))]).await;
    let mut o = GithubClientOptions {
        api_url: srv.url.clone(),
        ..GithubClientOptions::default().with_env(&[])
    };
    o.gh_token = Arc::new(|| Box::pin(async { None }));
    let e = GithubClient::new(o)
        .get_pull_request("octo/demo", 1, None)
        .await
        .unwrap_err();
    assert_eq!(e.code, "not_configured");
    assert_eq!(gh_to_awm(e).status(), 503);
    assert!(srv.calls().is_empty());
}

// Node covers `getDefaultBranch` / `isCommitOnBranch` only through the branch-check service with a fake client;
// here the real calls against recorded answers.
#[tokio::test]
async fn branch_calls() {
    let srv = serve(vec![
        ok(json!({"default_branch": "main"})),
        ok(json!({"status": "behind"})),
        ok(json!({"status": "identical"})),
        ok(json!({"status": "ahead"})),
        ok(json!({"status": "diverged"})),
        res(json!({"message": "Not Found"}), 404),
        res(json!({"message": "x"}), 422),
        ok(json!({"status": "weird"})),
    ])
    .await;
    let c = client(&srv);
    assert_eq!(c.get_default_branch("octo/demo").await.unwrap(), "main");
    let mut got = Vec::new();
    for _ in 0..6 {
        got.push(
            c.is_commit_on_branch("octo/demo", "feat/x y", "abc")
                .await
                .unwrap(),
        );
    }
    assert_eq!(got, [true, true, false, false, false, false]);
    assert_eq!(
        srv.calls()[1].uri,
        "/repos/octo/demo/compare/feat%2Fx%20y...abc"
    );
    assert_eq!(
        c.is_commit_on_branch("octo/demo", "main", "abc")
            .await
            .unwrap_err()
            .code,
        "upstream"
    );
}
