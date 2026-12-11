//! Status of linked pull requests (`services/pr-status.ts`, CONTRACT "PR status"): a cache table keyed by the PR URL,
//! filled by a leader-only poller ([`PrStatusService::refresh_due`]) and on demand
//! ([`PrStatusService::refresh_task`]). GitHub is called first, outside any transaction; the results are written in one
//! `ctx.mutate` afterwards. The GitHub client is a different ticket (AWM-760): the service reaches it through the
//! small [`PrSource`] seam and the shared rate-limit pause through commit_meta's [`RatePause`].
//!
//! Also home of the helpers the GitHub-facing services share: [`gh_to_awm`], [`pause_error`], [`iso_ms`] and
//! [`parse_pr_url`] (shared `parsePrUrl`).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::commit_meta::{GhError, GhStatus, RatePause};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::links::normalize_pr_url;
use super::task_events::emit_task_changed;
use super::tasks::{GetTaskOptions, TasksService};
use crate::errors::AwmError;
use awm_db::repo::pr_status as repo;
use awm_db::{BoxFut, Tx};
use awm_shared::model_a::{
    ActivityType, PrChecks, PrMergeAction, PrState, PrStatus, Status, validate_github_repo,
};
use awm_shared::model_b::{PrSource as PrLinkSourceEntry, TaskDetail};
use awm_shared::model_c::UpdateTaskInput;
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// An open / draft PR is polled again once its last fetch is this old.
pub const PR_POLL_INTERVAL_MS: i64 = 5 * 60_000;
/// A closed PR is checked once more (it may be reopened) when its last fetch is this old.
pub const PR_CLOSED_RECHECK_MS: i64 = 60 * 60_000;
/// PRs fetched per poll tick at most (about 3 GitHub calls each).
pub const PR_POLL_BUDGET: usize = 20;
/// A manual refresh of a PR fetched less than this ago returns the stored row.
pub const PR_REFRESH_COOLDOWN_MS: i64 = 10_000;
/// Rows no live task links any more are deleted at most this often.
pub const PR_GC_INTERVAL_MS: i64 = 60 * 60_000;
/// A PR seen for the first time already merged counts as "just merged" when it merged less than this ago.
pub const PR_MERGE_FRESH_MS: i64 = 60 * 60_000;

/// Errors that end a poll tick without being stored on a row (not about one PR: no token, GitHub down, rate limit).
const FATAL_CODES: [&str; 6] = [
    "disabled",
    "not_configured",
    "auth",
    "unreachable",
    "rate_limit",
    "upstream",
];

// --- shared helpers of the GitHub-facing services

/// `new Date(ms).toISOString()`.
pub fn iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// A `GitHubError` as the REST / MCP error: 503 for `disabled` / `not_configured`, else 502; the message is kept.
pub fn gh_to_awm(e: GhError) -> AwmError {
    if e.code == "disabled" || e.code == "not_configured" {
        AwmError::unavailable(e.message)
    } else {
        AwmError::upstream(e.message)
    }
}

/// `pause.error()`: the 502 `rate_limit` error to throw while paused. [`RatePause`] has no accessor for the end of
/// the pause; extending it by 0 returns it unchanged.
pub fn pause_error(pause: &dyn RatePause) -> GhError {
    let until = pause.pause(Some(0), 0);
    GhError {
        code: "rate_limit".into(),
        message: format!("GitHub rate limit, paused until {}", iso_ms(until)),
        retry_at: Some(until),
    }
}

/// Shared `parsePrUrl`: `(owner/repo, number)` of a github.com pull request URL. Shortcut: a URL with userinfo or a
/// port is refused like Node, but exotic host spellings the WHATWG parser normalises are not handled.
pub fn parse_pr_url(url: &str) -> Option<(String, u64)> {
    let rest = url.trim().strip_prefix("https://")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if !["github.com", "www.github.com"].contains(&host.to_lowercase().as_str()) {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut seg = path.split('/').filter(|s| !s.is_empty());
    let (owner, name, kind, num) = (seg.next()?, seg.next()?, seg.next()?, seg.next()?);
    if kind != "pull"
        || num.len() > 10
        || num.starts_with('0')
        || !num.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let repo = format!("{owner}/{name}");
    validate_github_repo(&repo).ok()?;
    Some((repo, num.parse().ok()?))
}

fn state_str(v: PrState) -> String {
    json!(v).as_str().unwrap_or_default().to_string()
}

fn checks_str(v: PrChecks) -> String {
    json!(v).as_str().unwrap_or_default().to_string()
}

fn parse_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// The project's merge action as it applies: `done` under the review gate becomes `in_review` (a merge never
/// bypasses review), `in_review` without the gate does nothing.
pub fn effective_merge_action(action: PrMergeAction, review_required: bool) -> Option<Status> {
    if action == PrMergeAction::None {
        return None;
    }
    if review_required {
        return Some(Status::InReview);
    }
    (action == PrMergeAction::Done).then_some(Status::Done)
}

// --- readers of the task detail (`prStatusesOf`, `prSourcesOf` of task-queries.ts)

/// A stored enum text as its type (inferred from the use).
macro_rules! enum_of {
    ($v:expr) => {
        serde_json::from_value(json!($v)).map_err(|e| AwmError::Internal(e.to_string()))?
    };
}

/// Cached status of each URL in `prs` that has a `pr_statuses` row, in `prs` order (`TaskDetail.prStatuses`).
pub(crate) async fn pr_statuses_of(
    conn: &mut awm_db::sqlx::SqliteConnection,
    prs: &[String],
) -> Result<Vec<PrStatus>, AwmError> {
    repo::find_in_order(conn, prs)
        .await?
        .into_iter()
        .map(|r| {
            Ok(PrStatus {
                url: r.url,
                repo: r.repo,
                number: r.number,
                title: r.title,
                state: enum_of!(&r.state),
                checks: enum_of!(&r.checks),
                merged_at: r.merged_at,
                fetched_at: r.fetched_at,
                checked_at: r.checked_at,
                error: r.error,
            })
        })
        .collect()
}

/// Link sources of the PRs still linked to the task, in `prs` order; a PR without a row is `manual` and has no entry
/// (`TaskDetail.prSources`).
pub(crate) async fn pr_sources_of(
    conn: &mut awm_db::sqlx::SqliteConnection,
    task_id: &str,
    prs: &[String],
) -> Result<Vec<PrLinkSourceEntry>, AwmError> {
    if prs.is_empty() {
        return Ok(Vec::new());
    }
    let rows = repo::sources_of(conn, task_id).await?;
    let mut out = Vec::new();
    for url in prs {
        if let Some((_, source, matched_key, matched_in, linked_at)) =
            rows.iter().find(|r| &r.0 == url)
        {
            out.push(PrLinkSourceEntry {
                url: url.clone(),
                source: enum_of!(source),
                matched_key: matched_key.clone(),
                matched_in: match matched_in {
                    Some(m) => Some(enum_of!(m)),
                    None => None,
                },
                linked_at: linked_at.clone(),
            });
        }
    }
    Ok(out)
}

// --- GitHub seam

/// `GhPullRequest` of the GitHub client.
#[derive(Debug, Clone)]
pub struct GhPullRequest {
    pub number: i64,
    pub title: String,
    pub state: PrState,
    pub merged_at: Option<String>,
    /// Head commit; its check runs and statuses give the CI result.
    pub head_sha: String,
    /// `ETag` of the response, sent back as `If-None-Match` on the next poll.
    pub etag: Option<String>,
    pub url: String,
    /// `owner/repo` as GitHub spells it.
    pub repo: String,
}

/// `getPullRequest` result: the PR, or "nothing changed since that ETag".
#[derive(Debug, Clone)]
pub enum PullFetch {
    Pr(GhPullRequest),
    NotModified,
}

/// The GitHub calls of the PR status service.
pub trait PrSource: Send + Sync {
    fn status(&self) -> BoxFut<'_, GhStatus>;
    fn get_pull_request<'a>(
        &'a self,
        repo: &'a str,
        number: i64,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullFetch, GhError>>;
    fn get_checks<'a>(
        &'a self,
        repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<PrChecks, GhError>>;
}

// --- service

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrPollResult {
    /// PRs fetched in this tick.
    pub fetched: usize,
    /// Why nothing (more) was fetched: no token, paused after a rate limit, or a fatal error code.
    pub stopped: Option<String>,
}

type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// Settings (inject with `Services::with_config`): clock (epoch ms) and info sink, for tests.
#[derive(Clone, Default)]
pub struct PrStatusConfig {
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub log: Option<Log>,
}

enum Fetched {
    Pr {
        url: String,
        pr: GhPullRequest,
        checks: PrChecks,
    },
    NotModified {
        url: String,
        checks: Option<PrChecks>,
    },
    Error {
        url: String,
        repo: String,
        number: i64,
        error: String,
    },
}

impl Fetched {
    fn url(&self) -> &str {
        match self {
            Self::Pr { url, .. } | Self::NotModified { url, .. } | Self::Error { url, .. } => url,
        }
    }
}

/// A failure of one fetch: GitHub's, or the database's.
enum PollErr {
    Gh(GhError),
    Awm(AwmError),
}

impl From<GhError> for PollErr {
    fn from(e: GhError) -> Self {
        Self::Gh(e)
    }
}
impl From<AwmError> for PollErr {
    fn from(e: AwmError) -> Self {
        Self::Awm(e)
    }
}
impl From<awm_db::sqlx::Error> for PollErr {
    fn from(e: awm_db::sqlx::Error) -> Self {
        Self::Awm(e.into())
    }
}

struct Candidate {
    url: String,
    state: Option<String>,
    etag: Option<String>,
}

#[derive(Default)]
struct State {
    /// Last manual fetch per URL (cooldown).
    last_manual: HashMap<String, i64>,
    /// Closed PRs already re-checked once (in memory: a restart allows one more check).
    rechecked: HashSet<String>,
    last_gc: i64,
    last_skip_reason: Option<String>,
}

#[derive(Clone)]
pub struct PrStatusService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    tasks: Arc<TasksService>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    log: Log,
    state: Arc<Mutex<State>>,
}

impl Service for PrStatusService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<PrStatusConfig>();
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            tasks: svc.get::<TasksService>(),
            clock: cfg
                .now
                .clone()
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
            log: cfg.log.clone().unwrap_or_else(|| {
                Arc::new(|m: &str| {
                    crate::log::Logger::root()
                        .subsystem("github")
                        .info(m, json!({}))
                })
            }),
            state: Arc::new(Mutex::new(State::default())),
        }
    }
}

impl PrStatusService {
    fn st(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("pr status state")
    }

    fn skip(&self, reason: Option<&str>) {
        let mut st = self.st();
        if st.last_skip_reason.as_deref() != reason {
            match (reason, st.last_skip_reason.is_some()) {
                (Some(r), _) => (self.log)(&format!("PR status polling paused: {r}")),
                (None, true) => (self.log)("PR status polling resumed"),
                _ => {}
            }
        }
        st.last_skip_reason = reason.map(str::to_string);
    }

    /// One PR: the PR itself (conditional on the stored ETag), then its checks while open / draft.
    async fn fetch_one(
        &self,
        source: &dyn PrSource,
        url: &str,
        etag: Option<&str>,
    ) -> Result<Fetched, PollErr> {
        let (repo_name, number) = parse_pr_url(url)
            .ok_or_else(|| AwmError::Internal(format!("not a pull request URL: {url}")))?;
        let number = number as i64;
        let inner: Result<Fetched, PollErr> = async {
            match source.get_pull_request(&repo_name, number, etag).await? {
                PullFetch::NotModified => {
                    let mut conn = self.ctx.db.pool().acquire().await?;
                    let row = repo::find(&mut conn, url).await?;
                    drop(conn);
                    let live = row
                        .as_ref()
                        .filter(|r| r.state == "open" || r.state == "draft")
                        .and_then(|r| r.head_sha.clone());
                    let checks = match live {
                        Some(sha) => Some(source.get_checks(&repo_name, &sha).await?),
                        None => None,
                    };
                    Ok(Fetched::NotModified {
                        url: url.to_string(),
                        checks,
                    })
                }
                PullFetch::Pr(pr) => {
                    let checks = if matches!(pr.state, PrState::Open | PrState::Draft) {
                        source.get_checks(&repo_name, &pr.head_sha).await?
                    } else {
                        PrChecks::None
                    };
                    Ok(Fetched::Pr {
                        url: url.to_string(),
                        pr,
                        checks,
                    })
                }
            }
        }
        .await;
        match inner {
            Err(PollErr::Gh(e)) if !FATAL_CODES.contains(&e.code.as_str()) => Ok(Fetched::Error {
                url: url.to_string(),
                repo: repo_name,
                number,
                error: e.message,
            }),
            other => other,
        }
    }

    /// Writes the results in one transaction: upserts, `pr.merged` + merge action on a transition, `task.changed`.
    async fn apply(&self, results: Vec<Fetched>) -> Result<(), AwmError> {
        if results.is_empty() {
            return Ok(());
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| Box::pin(async move { this.apply_tx(tx, results).await }))
            .await
    }

    async fn apply_tx(
        &self,
        tx: &mut Tx<ServerEvent>,
        results: Vec<Fetched>,
    ) -> Result<(), AwmError> {
        let now_ms = (self.clock)();
        let at = iso_ms(now_ms);
        // (url, repo, number, mergedAt)
        let mut merged: Vec<(String, String, i64, Option<String>)> = Vec::new();
        for r in &results {
            let url = r.url();
            let prev = repo::find(tx.conn(), url).await?;
            let mut changed = prev.is_none();
            match r {
                Fetched::Error {
                    repo: rp,
                    number,
                    error,
                    ..
                } => {
                    changed = changed
                        || prev
                            .as_ref()
                            .is_some_and(|p| p.error.as_deref() != Some(error));
                    if prev.is_some() {
                        repo::update_error(tx.conn(), url, error, &at).await?;
                    } else {
                        repo::insert_error(tx.conn(), url, rp, *number, error, &at).await?;
                    }
                }
                Fetched::NotModified { checks, .. } => {
                    let Some(prev) = &prev else { continue };
                    let checks = checks.map(checks_str);
                    changed =
                        prev.error.is_some() || checks.as_ref().is_some_and(|c| *c != prev.checks);
                    repo::touch_not_modified(tx.conn(), url, checks.as_deref(), &at).await?;
                }
                Fetched::Pr { pr, checks, .. } => {
                    let (state, checks_s) = (state_str(pr.state), checks_str(*checks));
                    changed = changed
                        || prev.as_ref().is_some_and(|p| {
                            p.error.is_some()
                                || p.state != state
                                || p.checks != checks_s
                                || p.title.as_deref() != Some(pr.title.as_str())
                                || p.merged_at != pr.merged_at
                        });
                    repo::upsert(
                        tx.conn(),
                        &repo::PrValues {
                            url,
                            repo: &pr.repo,
                            number: pr.number,
                            title: &pr.title,
                            state: &state,
                            checks: &checks_s,
                            head_sha: &pr.head_sha,
                            merged_at: pr.merged_at.as_deref(),
                            etag: pr.etag.as_deref(),
                            at: &at,
                        },
                    )
                    .await?;
                    if pr.state != PrState::Closed {
                        self.st().rechecked.remove(url);
                    }
                    let known = prev.as_ref().is_some_and(|p| p.checked_at.is_some());
                    let transition = if known {
                        prev.as_ref().is_some_and(|p| p.state != "merged")
                            && pr.state == PrState::Merged
                    } else {
                        pr.state == PrState::Merged
                            && pr
                                .merged_at
                                .as_deref()
                                .and_then(parse_ms)
                                .is_some_and(|m| now_ms - m < PR_MERGE_FRESH_MS)
                    };
                    if transition {
                        merged.push((
                            url.to_string(),
                            pr.repo.clone(),
                            pr.number,
                            pr.merged_at.clone(),
                        ));
                    }
                }
            }
            if changed {
                for t in repo::tasks_linking(tx.conn(), url).await? {
                    emit_task_changed(
                        tx,
                        &t.1,
                        &t.0,
                        serde_json::from_value(json!(t.2)).ok(),
                        None,
                    )
                    .await?;
                }
            }
        }
        for (url, rp, number, merged_at) in merged {
            for (id, project_id, status, archived_at, prs) in
                repo::tasks_linking(tx.conn(), &url).await?
            {
                let project = awm_db::repo::projects::get(tx.conn(), &project_id)
                    .await?
                    .ok_or_else(|| AwmError::not_found("Project", &project_id, None))?;
                let action: PrMergeAction = serde_json::from_value(json!(project.pr_merge_action))
                    .map_err(|e| AwmError::Internal(e.to_string()))?;
                let target = effective_merge_action(action, project.review_required);
                let cur: Option<Status> = serde_json::from_value(json!(status)).ok();
                let movable = matches!(
                    cur,
                    Some(Status::Todo | Status::InProgress | Status::Blocked)
                );
                let moved_to = match target {
                    Some(t)
                        if archived_at.is_none()
                            && movable
                            && !repo::has_open_pr(tx.conn(), &prs).await? =>
                    {
                        Some(t)
                    }
                    _ => None,
                };
                let mut payload = Map::new();
                payload.insert("url".into(), json!(url));
                payload.insert("repo".into(), json!(rp));
                payload.insert("number".into(), json!(number));
                payload.insert("mergedAt".into(), json!(merged_at));
                if let Some(m) = moved_to {
                    payload.insert("movedTo".into(), json!(m));
                }
                let mut input =
                    RecordActivityInput::new(project_id.clone(), ActivityType::PrMerged, payload);
                input.task_id = Some(id.clone());
                self.activity
                    .record(tx, input, RecordActivityOptions::default())
                    .await?;
                // System move (no agent): the usual status rules apply (DoD snapshot, dependents, open questions). It
                // runs in a savepoint, so a rejected move is logged and leaves the other writes of the batch in place.
                if let Some(to) = moved_to {
                    let input: UpdateTaskInput = serde_json::from_value(json!({"status": to}))
                        .map_err(|e| AwmError::Internal(e.to_string()))?;
                    let (tasks, tid) = (self.tasks.clone(), id.clone());
                    let moved: Result<bool, AwmError> = tx
                        .nested(|tx| {
                            Box::pin(async move {
                                tasks
                                    .apply_update(tx, &tid, input, &Actor::default(), Map::new())
                                    .await
                            })
                        })
                        .await;
                    if let Err(e) = moved {
                        (self.log)(&format!(
                            "PR merge action on task {id} failed: {}",
                            e.message()
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// Deletes rows no live task links any more (at most once per [`PR_GC_INTERVAL_MS`]).
    async fn gc(&self, now_ms: i64) -> Result<(), AwmError> {
        {
            let mut st = self.st();
            if now_ms - st.last_gc < PR_GC_INTERVAL_MS {
                return Ok(());
            }
            st.last_gc = now_ms;
        }
        self.ctx
            .mutate(|tx| Box::pin(async move { Ok(repo::gc(tx.conn()).await?) }))
            .await
    }

    /// PRs of live, non-archived, not-done tasks that are due, oldest fetch first (never fetched first).
    async fn due_candidates(&self, now_ms: i64) -> Result<Vec<Candidate>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let rows = repo::due_rows(&mut conn).await?;
        drop(conn);
        let age = |fetched: &Option<String>| -> f64 {
            match fetched {
                None => f64::INFINITY,
                Some(f) => parse_ms(f).map_or(f64::NAN, |m| (now_ms - m) as f64),
            }
        };
        let st = self.st();
        let mut due: Vec<(f64, Candidate)> = rows
            .into_iter()
            .filter(|(url, ..)| parse_pr_url(url).is_some())
            .filter(|(url, state, fetched, _)| match state.as_deref() {
                None => true,
                Some("open" | "draft") => age(fetched) >= PR_POLL_INTERVAL_MS as f64,
                Some("closed") => {
                    !st.rechecked.contains(url) && age(fetched) >= PR_CLOSED_RECHECK_MS as f64
                }
                _ => false, // merged is final
            })
            .map(|(url, state, fetched, etag)| (age(&fetched), Candidate { url, state, etag }))
            .collect();
        drop(st);
        due.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        due.truncate(PR_POLL_BUDGET);
        Ok(due.into_iter().map(|(_, c)| c).collect())
    }

    /// One poll round (leader only, from the scheduler): fetches up to [`PR_POLL_BUDGET`] due PRs one after another,
    /// then writes them in one transaction. Without a token or while paused after a rate limit it does nothing.
    /// Shortcut: no abort signal (the scheduler port can drop the future instead).
    pub async fn refresh_due(
        &self,
        source: &dyn PrSource,
        pause: &dyn RatePause,
    ) -> Result<PrPollResult, AwmError> {
        let now_ms = (self.clock)();
        if pause.is_paused(now_ms) {
            return Ok(PrPollResult {
                fetched: 0,
                stopped: Some("rate_limit".into()),
            });
        }
        let status = source.status().await;
        if !status.enabled || !status.configured {
            self.skip(Some(
                status
                    .reason
                    .as_deref()
                    .unwrap_or("GitHub is not available"),
            ));
            return Ok(PrPollResult {
                fetched: 0,
                stopped: Some(
                    if status.enabled {
                        "not_configured"
                    } else {
                        "disabled"
                    }
                    .into(),
                ),
            });
        }
        self.skip(None);
        self.gc(now_ms).await?;
        let mut results: Vec<Fetched> = Vec::new();
        let mut stopped: Option<String> = None;
        for c in self.due_candidates(now_ms).await? {
            match self.fetch_one(source, &c.url, c.etag.as_deref()).await {
                Ok(r) => {
                    results.push(r);
                    if c.state.as_deref() == Some("closed") {
                        self.st().rechecked.insert(c.url.clone());
                    }
                }
                Err(PollErr::Gh(err)) => {
                    if err.code == "rate_limit" {
                        let until = pause.pause(err.retry_at, now_ms);
                        (self.log)(&format!(
                            "PR status polling paused until {}: {}",
                            iso_ms(until),
                            err.message
                        ));
                    }
                    stopped = Some(err.code);
                    break;
                }
                Err(PollErr::Awm(err)) => {
                    self.apply(results).await?;
                    return Err(err);
                }
            }
        }
        let fetched = results.len();
        self.apply(results).await?;
        Ok(PrPollResult { fetched, stopped })
    }

    /// Fetches the task's linked GitHub PRs (or the one `url`) now, past the poll interval but not the rate limit; a
    /// PR fetched by a refresh less than [`PR_REFRESH_COOLDOWN_MS`] ago keeps its stored row. 400 for a URL the task
    /// does not link, 409 when it links no github.com PR, 503 / 502 when GitHub is unavailable.
    pub async fn refresh_task(
        &self,
        task_id: &str,
        url: Option<&str>,
        source: &dyn PrSource,
        pause: &dyn RatePause,
    ) -> Result<TaskDetail, AwmError> {
        let task = self
            .tasks
            .must_get(task_id, GetTaskOptions::default())
            .await?;
        let mut urls = task.prs.clone();
        if let Some(u) = url {
            let u = normalize_pr_url(u);
            if !task.prs.contains(&u) {
                return Err(AwmError::InvalidInput(format!(
                    "Task does not link the pull request {u}"
                )));
            }
            urls = vec![u];
        }
        let github: Vec<String> = urls
            .into_iter()
            .filter(|u| parse_pr_url(u).is_some())
            .collect();
        if github.is_empty() {
            return Err(AwmError::Conflict(
                "Task links no github.com pull request".into(),
            ));
        }
        let now_ms = (self.clock)();
        if pause.is_paused(now_ms) {
            return Err(gh_to_awm(pause_error(pause)));
        }
        let mut rows: HashMap<String, Option<String>> = HashMap::new();
        {
            let mut conn = self.ctx.db.pool().acquire().await?;
            for u in &github {
                if let Some(r) = repo::find(&mut conn, u).await? {
                    rows.insert(u.clone(), r.etag);
                }
            }
        }
        let mut results: Vec<Fetched> = Vec::new();
        let mut failure: Option<AwmError> = None;
        for u in &github {
            let cooling = rows.contains_key(u)
                && self
                    .st()
                    .last_manual
                    .get(u)
                    .is_some_and(|m| now_ms - m < PR_REFRESH_COOLDOWN_MS);
            if cooling {
                continue;
            }
            let etag = rows.get(u).and_then(|e| e.as_deref());
            match self.fetch_one(source, u, etag).await {
                Ok(r) => {
                    results.push(r);
                    self.st().last_manual.insert(u.clone(), now_ms);
                }
                Err(PollErr::Gh(err)) => {
                    if err.code == "rate_limit" {
                        let until = pause.pause(err.retry_at, now_ms);
                        (self.log)(&format!(
                            "PR status polling paused until {}: {}",
                            iso_ms(until),
                            err.message
                        ));
                    }
                    failure = Some(gh_to_awm(err));
                    break;
                }
                Err(PollErr::Awm(err)) => {
                    failure = Some(err);
                    break;
                }
            }
        }
        let applied = self.apply(results).await;
        if let Some(err) = failure {
            return Err(err);
        }
        applied?;
        self.tasks
            .must_get(task_id, GetTaskOptions::default())
            .await
    }

    /// Test hook: forget the cooldowns, re-check marks and GC time.
    #[cfg(test)]
    pub fn reset_for_tests(&self) {
        *self.st() = State::default();
    }
}

#[cfg(test)]
mod tests;
