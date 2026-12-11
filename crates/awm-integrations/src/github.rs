//! GitHub REST client (`packages/server/src/github/client.ts`, CONTRACT "GitHub integration"). No database access.
//! The token lives only in this struct: it is never written to the database, logs, activity, error messages or
//! responses. Errors are [`GhError`]s with a machine-readable `code`; the services turn them into 502 / 503
//! (`gh_to_awm`).
//!
//! Transport: GitHub is one fixed public host, so no SSRF guard (that is for webhook targets); the client is built as
//! the webhook one (no proxy, no redirects) with one deadline per request. Tests point `api_url` at a local server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use awm_core::services::branch_check::BranchSource;
use awm_core::services::commit_meta::{CommitSource, GhCommit, GhError, GhStatus};
use awm_core::services::github::{GhIssue, IssueSource, ListIssuesOptions};
use awm_core::services::pr_key_sync::{GhPullListItem, PrListSource, PullList};
use awm_core::services::pr_status::{GhPullRequest, PrSource, PullFetch};
use awm_db::BoxFut;
use awm_shared::model_a::{PrChecks, PrState};
use awm_shared::model_d::{GithubStatus, GithubTokenSource};
use chrono::{SecondsFormat, TimeZone, Utc};
use reqwest::header::HeaderMap;
use serde_json::Value;

pub const GITHUB_API_URL: &str = "https://api.github.com";
pub const GITHUB_TIMEOUT_MS: u64 = 10_000;
const GH_TOKEN_TIMEOUT_MS: u64 = 5_000;
const MESSAGE_MAX: usize = 200;

pub const DISABLED_REASON: &str = "GitHub integration is disabled because the server listens on a non-loopback host without authentication; use a token (no --no-auth) or set AWM_GITHUB_REMOTE=1 to enable it";
pub const NOT_CONFIGURED_REASON: &str = "GitHub is not configured: set AWM_GITHUB_TOKEN (or GH_TOKEN / GITHUB_TOKEN) or run `gh auth login`";

/// Env variables checked in order before falling back to `gh auth token`.
pub const GITHUB_TOKEN_ENV: [&str; 3] = ["AWM_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

type Env = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
type GhToken = Arc<dyn Fn() -> BoxFut<'static, Option<String>> + Send + Sync>;

#[derive(Clone)]
pub struct GithubClientOptions {
    /// Base URL (default [`GITHUB_API_URL`]); tests use a local server.
    pub api_url: String,
    /// Environment lookup (default: the process environment).
    pub env: Env,
    /// `gh auth token` (default: runs the gh CLI without a shell); `None` = no token.
    pub gh_token: GhToken,
    /// False = every call fails with 503 (non-loopback bind with auth off and without `AWM_GITHUB_REMOTE=1`).
    pub enabled: bool,
    pub disabled_reason: String,
    pub timeout_ms: u64,
}

impl Default for GithubClientOptions {
    fn default() -> Self {
        Self {
            api_url: GITHUB_API_URL.into(),
            env: Arc::new(|k| std::env::var(k).ok()),
            gh_token: Arc::new(|| Box::pin(gh_auth_token())),
            enabled: true,
            disabled_reason: DISABLED_REASON.into(),
            timeout_ms: GITHUB_TIMEOUT_MS,
        }
    }
}

impl GithubClientOptions {
    /// Environment from a fixed map (tests: never the real one).
    pub fn with_env(mut self, vars: &[(&str, &str)]) -> Self {
        let m: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        self.env = Arc::new(move |k| m.get(k).cloned());
        self
    }
}

/// Default `gh_token`: `gh auth token --hostname github.com` (no shell, 5 s timeout); `None` on any failure.
pub async fn gh_auth_token() -> Option<String> {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args(["auth", "token", "--hostname", "github.com"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_millis(GH_TOKEN_TIMEOUT_MS), cmd.output())
        .await
        .ok()?
        .ok()?;
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !token.is_empty()).then_some(token)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Resolved {
    token: String,
    source: GithubTokenSource,
}

pub struct GithubClient {
    http: reqwest::Client,
    opts: GithubClientOptions,
    /// Only a found token is cached (a later `gh auth login` is picked up without a restart).
    cached: Mutex<Option<Resolved>>,
}

fn err(message: impl Into<String>, code: &str) -> GhError {
    GhError {
        code: code.into(),
        message: message.into(),
        retry_at: None,
    }
}

fn invalid_response() -> GhError {
    err("GitHub returned an invalid response", "upstream")
}

/// Cut to 200 UTF-16 units with `…` as `clip`.
fn clip(s: &str) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() <= MESSAGE_MAX {
        return s.to_string();
    }
    format!("{}…", String::from_utf16_lossy(&units[..MESSAGE_MAX - 1]))
}

/// `encodeURIComponent`.
fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn repo_path(repo: &str) -> String {
    repo.split('/').map(enc).collect::<Vec<_>>().join("/")
}

/// `URLSearchParams.toString()`.
fn query(pairs: &[(&str, String)]) -> String {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        s.append_pair(k, v);
    }
    s.finish()
}

/// `owner/repo` from an issue / PR `html_url`, else None.
fn repo_of_html_url(url: Option<&Value>) -> Option<String> {
    let rest = url?.as_str()?.strip_prefix("https://github.com/")?;
    let mut seg = rest.split('/');
    let (owner, name, kind, num) = (seg.next()?, seg.next()?, seg.next()?, seg.next()?);
    let digits = num.bytes().take_while(u8::is_ascii_digit).count();
    (!owner.is_empty() && !name.is_empty() && (kind == "issues" || kind == "pull") && digits > 0)
        .then(|| format!("{owner}/{name}"))
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

fn int_of(v: &Value, key: &str) -> Option<i64> {
    let n = v.get(key)?;
    n.as_i64().or_else(|| {
        n.as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 9e15)
            .map(|f| f as i64)
    })
}

fn label_name(l: &Value) -> Option<String> {
    match l {
        Value::String(s) => Some(s.clone()).filter(|s| !s.is_empty()),
        Value::Object(_) => str_of(l, "name").filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn to_issue(raw: &Value, repo: &str) -> GhIssue {
    let number = int_of(raw, "number").unwrap_or(0);
    GhIssue {
        number,
        title: str_of(raw, "title").unwrap_or_default(),
        body: str_of(raw, "body"),
        state: if raw.get("state").and_then(Value::as_str) == Some("closed") {
            "closed".into()
        } else {
            "open".into()
        },
        labels: raw
            .get("labels")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(label_name).collect())
            .unwrap_or_default(),
        url: str_of(raw, "html_url")
            .unwrap_or_else(|| format!("https://github.com/{repo}/issues/{number}")),
        updated_at: str_of(raw, "updated_at").unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into()),
        repo: repo_of_html_url(raw.get("html_url")).unwrap_or_else(|| repo.to_string()),
    }
}

fn as_issue(data: &Value) -> Result<&Value, GhError> {
    if data.is_object() && int_of(data, "number").is_some() {
        Ok(data)
    } else {
        Err(invalid_response())
    }
}

fn is_pull_request(raw: &Value) -> bool {
    !raw.get("pull_request").is_none_or(Value::is_null)
}

fn to_pull_list_item(data: &Value) -> Result<GhPullListItem, GhError> {
    let number = int_of(data, "number").filter(|_| data.is_object());
    let Some(number) = number else {
        return Err(invalid_response());
    };
    let merged = data
        .get("merged_at")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    Ok(GhPullListItem {
        number,
        title: str_of(data, "title").unwrap_or_default(),
        url: str_of(data, "html_url").unwrap_or_default(),
        head_ref: data
            .get("head")
            .and_then(|h| str_of(h, "ref"))
            .unwrap_or_default(),
        state: if merged {
            "merged"
        } else if data.get("state").and_then(Value::as_str) == Some("closed") {
            "closed"
        } else {
            "open"
        }
        .into(),
        draft: data.get("draft") == Some(&Value::Bool(true)),
    })
}

/// PR state: merged beats closed, a draft only counts while open.
pub fn pr_state_of(raw: &Value) -> PrState {
    let merged_at = raw
        .get("merged_at")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if raw.get("merged") == Some(&Value::Bool(true)) || merged_at {
        PrState::Merged
    } else if raw.get("state").and_then(Value::as_str) == Some("closed") {
        PrState::Closed
    } else if raw.get("draft") == Some(&Value::Bool(true)) {
        PrState::Draft
    } else {
        PrState::Open
    }
}

fn rank(c: PrChecks) -> u8 {
    match c {
        PrChecks::None => 0,
        PrChecks::Success => 1,
        PrChecks::Pending => 2,
        PrChecks::Failure => 3,
    }
}

/// The worst of several CI results: failure > pending > success > none.
pub fn worst_checks(results: impl IntoIterator<Item = PrChecks>) -> PrChecks {
    results
        .into_iter()
        .fold(PrChecks::None, |w, c| if rank(c) > rank(w) { c } else { w })
}

/// Check runs (`status` / `conclusion`) to one result: any failed -> failure, any unfinished -> pending, else success.
pub fn checks_of_runs(runs: &[Value]) -> PrChecks {
    if runs.is_empty() {
        return PrChecks::None;
    }
    worst_checks(runs.iter().map(|r| {
        if r.get("status").and_then(Value::as_str) != Some("completed") {
            return PrChecks::Pending;
        }
        match r.get("conclusion").and_then(Value::as_str) {
            Some("failure" | "timed_out" | "cancelled" | "action_required" | "startup_failure") => {
                PrChecks::Failure
            }
            Some("success" | "neutral" | "skipped") => PrChecks::Success,
            // stale or unknown conclusions: GitHub shows them as not passing
            Some("stale") => PrChecks::Pending,
            _ => PrChecks::Failure,
        }
    }))
}

/// Combined commit status (`state`, `statuses`) to one result; no statuses at all = none.
pub fn checks_of_status(combined: &Value) -> PrChecks {
    if combined
        .get("statuses")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty)
    {
        return PrChecks::None;
    }
    match combined.get("state").and_then(Value::as_str) {
        Some("success") => PrChecks::Success,
        Some("failure" | "error") => PrChecks::Failure,
        _ => PrChecks::Pending,
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn header_num(h: &HeaderMap, name: &str) -> Option<f64> {
    h.get(name)?.to_str().ok()?.trim().parse::<f64>().ok()
}

struct Reply {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
    /// The token the call ended up using (for redaction in error messages).
    tok: String,
}

impl Reply {
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    fn json(&self) -> Result<Value, GhError> {
        serde_json::from_slice(&self.body).map_err(|_| invalid_response())
    }
    fn etag(&self) -> Option<String> {
        self.headers
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    }
}

impl GithubClient {
    pub fn new(opts: GithubClientOptions) -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("reqwest client");
        Self {
            http,
            opts,
            cached: Mutex::new(None),
        }
    }

    async fn resolve_token(&self) -> Option<Resolved> {
        for name in GITHUB_TOKEN_ENV {
            if let Some(v) = (self.opts.env)(name).map(|v| v.trim().to_string())
                && !v.is_empty()
            {
                return Some(Resolved {
                    token: v,
                    source: GithubTokenSource::Env,
                });
            }
        }
        (self.opts.gh_token)().await.map(|token| Resolved {
            token,
            source: GithubTokenSource::Gh,
        })
    }

    async fn token(&self) -> Option<Resolved> {
        if let Some(t) = self.cached.lock().expect("token lock").clone() {
            return Some(t);
        }
        let found = self.resolve_token().await;
        if found.is_some() {
            *self.cached.lock().expect("token lock") = found.clone();
        }
        found
    }

    /// Token source and availability; makes no GitHub request.
    pub async fn status(&self) -> GithubStatus {
        if !self.opts.enabled {
            return GithubStatus {
                enabled: false,
                configured: false,
                token_source: None,
                reason: Some(self.opts.disabled_reason.clone()),
            };
        }
        match self.token().await {
            Some(t) => GithubStatus {
                enabled: true,
                configured: true,
                token_source: Some(t.source),
                reason: None,
            },
            None => GithubStatus {
                enabled: true,
                configured: false,
                token_source: None,
                reason: Some(NOT_CONFIGURED_REASON.into()),
            },
        }
    }

    /// Never includes the token: messages are built from the status, headers and GitHub's own message.
    fn error_for(&self, res: &Reply, repo: &str) -> GhError {
        let upstream = serde_json::from_slice::<Value>(&res.body)
            .ok()
            .and_then(|b| str_of(&b, "message"))
            .map(|m| clip(&m.replace(&res.tok, "***")))
            .unwrap_or_default();
        let tail = if upstream.is_empty() {
            String::new()
        } else {
            format!(": {upstream}")
        };
        let remaining = res
            .headers
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok());
        if (res.status == 403 || res.status == 429)
            && (remaining == Some("0") || res.headers.contains_key("retry-after"))
        {
            let reset = header_num(&res.headers, "x-ratelimit-reset").filter(|r| *r > 0.0);
            let retry_after = header_num(&res.headers, "retry-after").filter(|r| *r > 0.0);
            let (retry_at, when) = match (remaining == Some("0"), reset, retry_after) {
                (true, Some(r), _) => {
                    let ms = (r * 1000.0) as i64;
                    (Some(ms), format!("resets at {}", iso(ms)))
                }
                (_, _, Some(a)) => (
                    Some(now_ms() + (a * 1000.0) as i64),
                    format!("retry after {a} s"),
                ),
                _ => (None, "try again later".into()),
            };
            return GhError {
                code: "rate_limit".into(),
                message: format!("GitHub rate limit, {when}"),
                retry_at,
            };
        }
        match res.status {
            401 => err("GitHub token rejected", "auth"),
            403 => err(format!("GitHub denied access to {repo}{tail}"), "forbidden"),
            404 => err(
                format!("Repository or issue not found (or token lacks access): {repo}"),
                "not_found",
            ),
            410 => err(format!("Issue deleted or issues disabled: {repo}"), "gone"),
            422 => err(format!("GitHub rejected the request{tail}"), "invalid"),
            s => err(format!("GitHub error {s}{tail}"), "upstream"),
        }
    }

    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        tok: &str,
        body: Option<&Value>,
        etag: Option<&str>,
    ) -> Result<Reply, GhError> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.opts.api_url))
            .timeout(Duration::from_millis(self.opts.timeout_ms))
            .bearer_auth(tok)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "awm");
        if let Some(b) = body {
            req = req.json(b);
        }
        if let Some(e) = etag {
            req = req.header("If-None-Match", e);
        }
        // The reqwest error text names the URL; the message here never does (nor the token).
        let unreachable = |e: reqwest::Error| {
            err(
                if e.is_timeout() {
                    "GitHub unreachable (timed out)"
                } else {
                    "GitHub unreachable"
                },
                "unreachable",
            )
        };
        let res = req.send().await.map_err(unreachable)?;
        let (status, headers) = (res.status().as_u16(), res.headers().clone());
        let body = res.bytes().await.map_err(unreachable)?.to_vec();
        Ok(Reply {
            status,
            headers,
            body,
            tok: tok.to_string(),
        })
    }

    /// One authenticated call; on 401 the token is resolved once more and, if it changed, the call retried.
    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        etag: Option<&str>,
    ) -> Result<Reply, GhError> {
        if !self.opts.enabled {
            return Err(err(self.opts.disabled_reason.clone(), "disabled"));
        }
        let Some(mut tok) = self.token().await else {
            return Err(err(NOT_CONFIGURED_REASON, "not_configured"));
        };
        let mut res = self
            .send(method.clone(), path, &tok.token, body, etag)
            .await?;
        if res.status == 401 {
            *self.cached.lock().expect("token lock") = None;
            if let Some(again) = self.token().await
                && again.token != tok.token
            {
                tok = again;
                res = self.send(method, path, &tok.token, body, etag).await?;
            }
        }
        Ok(res)
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        repo: &str,
        body: Option<&Value>,
    ) -> Result<Value, GhError> {
        let res = self.call(method, path, body, None).await?;
        if !res.ok() {
            return Err(self.error_for(&res, repo));
        }
        res.json()
    }

    async fn get(&self, path: &str, repo: &str) -> Result<Value, GhError> {
        self.request(reqwest::Method::GET, path, repo, None).await
    }

    pub async fn list_issues(
        &self,
        repo: &str,
        opts: &ListIssuesOptions,
    ) -> Result<Vec<GhIssue>, GhError> {
        let mut q = vec![
            ("state", opts.state.clone()),
            ("per_page", opts.limit.to_string()),
            ("sort", "updated".into()),
            ("direction", "desc".into()),
        ];
        if !opts.labels.is_empty() {
            q.push(("labels", opts.labels.join(",")));
        }
        let data = self
            .get(
                &format!("/repos/{}/issues?{}", repo_path(repo), query(&q)),
                repo,
            )
            .await?;
        let Some(items) = data.as_array() else {
            return Err(invalid_response());
        };
        let mut out = Vec::new();
        for raw in items {
            let raw = as_issue(raw)?;
            if !is_pull_request(raw) {
                out.push(to_issue(raw, repo));
            }
        }
        Ok(out)
    }

    pub async fn get_issue(&self, repo: &str, number: i64) -> Result<GhIssue, GhError> {
        let data = self
            .get(&format!("/repos/{}/issues/{number}", repo_path(repo)), repo)
            .await?;
        let raw = as_issue(&data)?;
        if is_pull_request(raw) {
            return Err(err(format!("#{number} is a pull request"), "pull_request"));
        }
        Ok(to_issue(raw, repo))
    }

    pub async fn create_issue(
        &self,
        repo: &str,
        title: &str,
        body: &str,
    ) -> Result<GhIssue, GhError> {
        let payload = serde_json::json!({ "title": title, "body": body });
        let data = self
            .request(
                reqwest::Method::POST,
                &format!("/repos/{}/issues", repo_path(repo)),
                repo,
                Some(&payload),
            )
            .await?;
        Ok(to_issue(as_issue(&data)?, repo))
    }

    /// Newest-updated PRs (all states). With `etag` a 304 answers `NotModified`.
    pub async fn list_pull_requests(
        &self,
        repo: &str,
        limit: u32,
        etag: Option<&str>,
    ) -> Result<PullList, GhError> {
        let per_page = limit.clamp(1, 100);
        let q = query(&[
            ("state", "all".into()),
            ("sort", "updated".into()),
            ("direction", "desc".into()),
            ("per_page", per_page.to_string()),
        ]);
        let res = self
            .call(
                reqwest::Method::GET,
                &format!("/repos/{}/pulls?{q}", repo_path(repo)),
                None,
                etag.filter(|e| !e.is_empty()),
            )
            .await?;
        if res.status == 304 {
            return Ok(PullList::NotModified);
        }
        if !res.ok() {
            return Err(self.error_for(&res, repo));
        }
        let data = res.json()?;
        let Some(items) = data.as_array() else {
            return Err(invalid_response());
        };
        Ok(PullList::List {
            etag: res.etag(),
            prs: items
                .iter()
                .map(to_pull_list_item)
                .collect::<Result<_, _>>()?,
        })
    }

    /// `GET /repos/{repo}/pulls/{number}`; with `etag` a 304 answer gives `NotModified`.
    pub async fn get_pull_request(
        &self,
        repo: &str,
        number: i64,
        etag: Option<&str>,
    ) -> Result<PullFetch, GhError> {
        let res = self
            .call(
                reqwest::Method::GET,
                &format!("/repos/{}/pulls/{number}", repo_path(repo)),
                None,
                etag.filter(|e| !e.is_empty()),
            )
            .await?;
        if res.status == 304 {
            return Ok(PullFetch::NotModified);
        }
        if res.status == 404 {
            return Err(err(
                format!("Pull request not found (or token lacks access): {repo}#{number}"),
                "not_found",
            ));
        }
        if !res.ok() {
            return Err(self.error_for(&res, repo));
        }
        let raw = res.json()?;
        let head_sha = raw.get("head").and_then(|h| str_of(h, "sha"));
        let (Some(n), Some(head_sha)) = (int_of(&raw, "number"), head_sha) else {
            return Err(invalid_response());
        };
        Ok(PullFetch::Pr(GhPullRequest {
            number: n,
            title: str_of(&raw, "title").unwrap_or_default(),
            state: pr_state_of(&raw),
            merged_at: str_of(&raw, "merged_at"),
            head_sha,
            etag: res.etag(),
            url: str_of(&raw, "html_url")
                .unwrap_or_else(|| format!("https://github.com/{repo}/pull/{number}")),
            repo: repo_of_html_url(raw.get("html_url")).unwrap_or_else(|| repo.to_string()),
        }))
    }

    /// CI result of a commit: its check runs and its combined commit status, worst wins.
    pub async fn get_checks(&self, repo: &str, sha: &str) -> Result<PrChecks, GhError> {
        let (rp, r) = (repo_path(repo), enc(sha));
        let runs = self
            .get(
                &format!("/repos/{rp}/commits/{r}/check-runs?per_page=100"),
                repo,
            )
            .await?;
        let combined = self
            .get(&format!("/repos/{rp}/commits/{r}/status"), repo)
            .await?;
        let (Some(runs), true) = (
            runs.get("check_runs").and_then(Value::as_array),
            combined.is_object(),
        ) else {
            return Err(invalid_response());
        };
        Ok(worst_checks([
            checks_of_runs(runs),
            checks_of_status(&combined),
        ]))
    }

    /// `GET /repos/{repo}/commits/{sha}` (a full SHA or a unique prefix): subject, author and date of the commit.
    pub async fn get_commit(&self, repo: &str, sha: &str) -> Result<GhCommit, GhError> {
        let res = self
            .call(
                reqwest::Method::GET,
                &format!("/repos/{}/commits/{}", repo_path(repo), enc(sha)),
                None,
                None,
            )
            .await?;
        if res.status == 404 {
            let short: String = sha.chars().take(12).collect();
            return Err(err(
                format!("Commit not found (or token lacks access): {repo}@{short}"),
                "not_found",
            ));
        }
        if !res.ok() {
            return Err(self.error_for(&res, repo));
        }
        let raw = res.json()?;
        let (Some(sha), Some(commit)) = (
            str_of(&raw, "sha"),
            raw.get("commit").filter(|c| c.is_object()),
        ) else {
            return Err(invalid_response());
        };
        let message = str_of(commit, "message").unwrap_or_default();
        let first = message
            .split(['\n'])
            .next()
            .unwrap_or("")
            .trim_end_matches('\r');
        let a = commit.get("author").filter(|a| a.is_object());
        let nonempty = |v: Option<String>| v.filter(|s| !s.is_empty());
        Ok(GhCommit {
            sha: sha.to_lowercase(),
            subject: Some(first.trim().chars().take(300).collect()),
            author: nonempty(a.and_then(|a| str_of(a, "name"))),
            author_login: nonempty(raw.get("author").and_then(|a| str_of(a, "login"))),
            committed_at: nonempty(a.and_then(|a| str_of(a, "date"))),
        })
    }

    /// `GET /repos/{repo}` -> `default_branch`.
    pub async fn get_default_branch(&self, repo: &str) -> Result<String, GhError> {
        let raw = self
            .get(&format!("/repos/{}", repo_path(repo)), repo)
            .await?;
        str_of(&raw, "default_branch")
            .filter(|b| !b.is_empty())
            .ok_or_else(invalid_response)
    }

    /// `GET /repos/{repo}/compare/{branch}...{sha}`: true when `sha` is reachable from `branch` (status `behind` /
    /// `identical`), false when it is not (`ahead` / `diverged`) or GitHub does not know the commit (404, unpushed).
    pub async fn is_commit_on_branch(
        &self,
        repo: &str,
        branch: &str,
        sha: &str,
    ) -> Result<bool, GhError> {
        let path = format!(
            "/repos/{}/compare/{}...{}",
            repo_path(repo),
            enc(branch),
            enc(sha)
        );
        let res = self.call(reqwest::Method::GET, &path, None, None).await?;
        // 404 / 422: GitHub has no such commit (never pushed), or it is not in this repository.
        if res.status == 404 || res.status == 422 {
            return Ok(false);
        }
        if !res.ok() {
            return Err(self.error_for(&res, repo));
        }
        match res.json()?.get("status").and_then(Value::as_str) {
            Some("behind" | "identical") => Ok(true),
            Some("ahead" | "diverged") => Ok(false),
            _ => Err(invalid_response()),
        }
    }
}

// --- the seams of the services (the client behind an `Arc` serves all of them)

fn gh_status(s: GithubStatus) -> GhStatus {
    GhStatus {
        enabled: s.enabled,
        configured: s.configured,
        reason: s.reason,
    }
}

impl CommitSource for GithubClient {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async move { gh_status(GithubClient::status(self).await) })
    }
    fn get_commit<'a>(
        &'a self,
        repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<GhCommit, GhError>> {
        Box::pin(GithubClient::get_commit(self, repo, sha))
    }
}

impl BranchSource for GithubClient {
    fn get_default_branch<'a>(&'a self, repo: &'a str) -> BoxFut<'a, Result<String, GhError>> {
        Box::pin(GithubClient::get_default_branch(self, repo))
    }
    fn is_commit_on_branch<'a>(
        &'a self,
        repo: &'a str,
        branch: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<bool, GhError>> {
        Box::pin(GithubClient::is_commit_on_branch(self, repo, branch, sha))
    }
}

impl PrSource for GithubClient {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async move { gh_status(GithubClient::status(self).await) })
    }
    fn get_pull_request<'a>(
        &'a self,
        repo: &'a str,
        number: i64,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullFetch, GhError>> {
        Box::pin(GithubClient::get_pull_request(self, repo, number, etag))
    }
    fn get_checks<'a>(
        &'a self,
        repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<PrChecks, GhError>> {
        Box::pin(GithubClient::get_checks(self, repo, sha))
    }
}

impl PrListSource for GithubClient {
    fn status(&self) -> BoxFut<'_, GhStatus> {
        Box::pin(async move { gh_status(GithubClient::status(self).await) })
    }
    fn list_pull_requests<'a>(
        &'a self,
        repo: &'a str,
        limit: u32,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullList, GhError>> {
        Box::pin(GithubClient::list_pull_requests(self, repo, limit, etag))
    }
}

impl IssueSource for GithubClient {
    fn github_status(&self) -> BoxFut<'_, GithubStatus> {
        Box::pin(GithubClient::status(self))
    }
    fn list_issues<'a>(
        &'a self,
        repo: &'a str,
        opts: ListIssuesOptions,
    ) -> BoxFut<'a, Result<Vec<GhIssue>, GhError>> {
        Box::pin(async move { GithubClient::list_issues(self, repo, &opts).await })
    }
    fn get_issue<'a>(&'a self, repo: &'a str, number: i64) -> BoxFut<'a, Result<GhIssue, GhError>> {
        Box::pin(GithubClient::get_issue(self, repo, number))
    }
    fn create_issue<'a>(
        &'a self,
        repo: &'a str,
        title: &'a str,
        body: &'a str,
    ) -> BoxFut<'a, Result<GhIssue, GhError>> {
        Box::pin(GithubClient::create_issue(self, repo, title, body))
    }
}
