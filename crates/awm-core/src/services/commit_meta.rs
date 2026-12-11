//! Commit metadata (`services/commit-meta.ts` plus `upsertCommitMeta` / `commitMetaOf` of `task-queries.ts`,
//! CONTRACT "Commit metadata").
//!
//! The store functions ([`upsert_commit_meta`], [`commit_meta_of`]) are free functions over a connection so tasks and
//! subtasks call them inside their own transaction. The GitHub fallback job ([`CommitMetaService::refresh_due`])
//! fills the rows the plugin did not send. The GitHub client and the shared rate-limit pause are not ported yet
//! (AWM-725 follow-ups), so the job talks to them through the small [`CommitSource`] / [`RatePause`] seams.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use awm_db::repo::commit_meta as repo;
use awm_db::rows::CommitMetaRow;
use awm_db::{BoxFut, Tx};
use awm_shared::helpers::commit_meta::sha_matches;
use awm_shared::model_a::{CommitMeta, CommitMetaSource, validate_github_repo};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// Commits fetched per tick at most (one GitHub call each).
pub const COMMIT_META_BUDGET: usize = 20;
/// A `github` row with an error is fetched again once its last attempt is this old.
pub const COMMIT_META_RETRY_MS: i64 = 60 * 60_000;
/// Pause after a rate limit error that did not say when the limit resets.
pub const DEFAULT_RATE_LIMIT_PAUSE_MS: i64 = 15 * 60_000;

/// Errors that end a round without being stored on a row (not about one commit: no token, GitHub down, rate limit).
const FATAL_CODES: [&str; 6] = [
    "disabled",
    "not_configured",
    "auth",
    "unreachable",
    "rate_limit",
    "upstream",
];

// --- store (task-queries.ts)

/// A commit-metadata row to store: `sha` is the stored (lowercase) SHA, missing fields become null.
#[derive(Debug, Clone, Default)]
pub struct CommitMetaIn {
    pub sha: String,
    pub subject: Option<String>,
    pub author: Option<String>,
    pub author_login: Option<String>,
    pub committed_at: Option<String>,
    pub error: Option<String>,
}

fn rank(source: &str) -> u8 {
    match source {
        "manual" => 1,
        "github" => 2,
        _ => 3,
    }
}

fn source_str(s: CommitMetaSource) -> String {
    serde_json::to_value(s)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// `new Date(x).toISOString()` for an RFC 3339 input; an unparseable input is kept as given (Node would throw).
fn to_iso(x: &str) -> String {
    DateTime::parse_from_rfc3339(x.trim())
        .map(|d| {
            d.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        })
        .unwrap_or_else(|_| x.to_string())
}

/// Upserts `commit_meta` rows; run inside a write transaction. Precedence plugin > github > manual: a row is written
/// when none exists, or when `source` is not `manual` and ranks at least as high as the stored one. A row identical to
/// the stored one is left alone. Returns the SHAs whose row was inserted or changed.
pub async fn upsert_commit_meta(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: &str,
    rows: &[CommitMetaIn],
    source: CommitMetaSource,
    now: &str,
) -> Result<Vec<String>, AwmError> {
    let source = source_str(source);
    let mut changed = Vec::new();
    for r in rows {
        let sha = r.sha.trim().to_lowercase();
        let next = CommitMetaRow {
            project_id: project_id.to_string(),
            sha: sha.clone(),
            subject: r.subject.clone(),
            author: r.author.clone(),
            author_login: r.author_login.clone(),
            committed_at: r
                .committed_at
                .as_deref()
                .filter(|c| !c.is_empty())
                .map(to_iso),
            source: source.clone(),
            fetched_at: now.to_string(),
            error: r.error.clone(),
        };
        match repo::find(conn, project_id, &sha).await? {
            Some(old) => {
                if source == "manual" || rank(&source) < rank(&old.source) {
                    continue;
                }
                let same = CommitMetaRow {
                    fetched_at: old.fetched_at.clone(),
                    ..next.clone()
                };
                if old == same {
                    continue;
                }
                repo::update(conn, &next).await?;
            }
            None => repo::insert(conn, &next).await?,
        }
        changed.push(sha);
    }
    Ok(changed)
}

/// Stored metadata of the given linked SHAs (`TaskDetail.commitMeta`): rows of the project whose SHA equals a linked
/// one or is a prefix of it / has it as prefix. One query on the first 7 chars, matched with `sha_matches`; order of
/// `shas`.
pub async fn commit_meta_of(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: &str,
    shas: &[String],
) -> Result<Vec<CommitMeta>, AwmError> {
    if shas.is_empty() {
        return Ok(Vec::new());
    }
    let mut heads: Vec<String> = Vec::new();
    for s in shas {
        let h: String = s.chars().take(7).collect::<String>().to_lowercase();
        if !heads.contains(&h) {
            heads.push(h);
        }
    }
    let rows = repo::by_heads(conn, project_id, &json!(heads).to_string()).await?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for linked in shas {
        for r in &rows {
            if seen.contains(&r.sha) || !sha_matches(&r.sha, linked) {
                continue;
            }
            seen.insert(r.sha.clone());
            out.push(CommitMeta {
                sha: r.sha.clone(),
                subject: r.subject.clone(),
                author: r.author.clone(),
                author_login: r.author_login.clone(),
                committed_at: r.committed_at.clone(),
                source: serde_json::from_value(json!(r.source))
                    .map_err(|e| AwmError::Internal(e.to_string()))?,
                fetched_at: r.fetched_at.clone(),
                error: r.error.clone(),
            });
        }
    }
    Ok(out)
}

// --- GitHub seams

/// `GhCommit` of the GitHub client.
#[derive(Debug, Clone)]
pub struct GhCommit {
    pub sha: String,
    pub subject: Option<String>,
    pub author: Option<String>,
    pub author_login: Option<String>,
    pub committed_at: Option<String>,
}

/// `GitHubError`: `code` is `not_found`, `rate_limit`, `auth`, ...; `retry_at` an epoch-ms hint of a rate limit.
#[derive(Debug, Clone)]
pub struct GhError {
    pub code: String,
    pub message: String,
    pub retry_at: Option<i64>,
}

/// `GitHubClient.status()` (the parts the job reads).
#[derive(Debug, Clone)]
pub struct GhStatus {
    pub enabled: bool,
    pub configured: bool,
    pub reason: Option<String>,
}

/// The GitHub calls of the job.
pub trait CommitSource: Send + Sync {
    fn status(&self) -> BoxFut<'_, GhStatus>;
    fn get_commit<'a>(
        &'a self,
        repo: &'a str,
        sha: &'a str,
    ) -> BoxFut<'a, Result<GhCommit, GhError>>;
}

/// `RateLimitPause`: the shared in-memory pause after a GitHub rate limit.
pub trait RatePause: Send + Sync {
    fn is_paused(&self, now_ms: i64) -> bool;
    /// Starts or extends the pause (until `retry_at`, else the default from now); returns the new end.
    fn pause(&self, retry_at: Option<i64>, now_ms: i64) -> i64;
}

/// In-memory [`RatePause`] (`createRateLimitPause`).
#[derive(Debug, Default)]
pub struct MemoryRatePause(Mutex<i64>);

impl MemoryRatePause {
    /// Epoch ms until which GitHub is not called (0 = no pause).
    pub fn until(&self) -> i64 {
        *self.0.lock().expect("pause lock")
    }
    pub fn clear(&self) {
        *self.0.lock().expect("pause lock") = 0;
    }
}

impl RatePause for MemoryRatePause {
    fn is_paused(&self, now_ms: i64) -> bool {
        now_ms < *self.0.lock().expect("pause lock")
    }
    fn pause(&self, retry_at: Option<i64>, now_ms: i64) -> i64 {
        let mut until = self.0.lock().expect("pause lock");
        *until = (*until).max(retry_at.unwrap_or(now_ms + DEFAULT_RATE_LIMIT_PAUSE_MS));
        *until
    }
}

/// `githubRepoFromUrl`: `owner/name` of an http(s) github.com URL. Shortcut: no percent-decoding or IDNA of the
/// WHATWG parser, which only matters for exotic spellings of github.com.
pub fn github_repo_from_url(url: Option<&str>) -> Option<String> {
    let u = url?.trim();
    let (scheme, rest) = u.split_once("://")?;
    if !["http", "https"].contains(&scheme.to_lowercase().as_str()) {
        return None;
    }
    let end = rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len());
    let host = rest[..end]
        .rsplit('@')
        .next()?
        .split(':')
        .next()?
        .to_lowercase();
    if !["github.com", "www.github.com"].contains(&host.as_str()) {
        return None;
    }
    let path = rest[end..].split(['?', '#']).next().unwrap_or("");
    let mut seg = path.split(['/', '\\']).filter(|s| !s.is_empty());
    let (owner, raw) = (seg.next()?, seg.next()?);
    let n = raw.len();
    let name = if n >= 4 && raw.is_char_boundary(n - 4) && raw[n - 4..].eq_ignore_ascii_case(".git")
    {
        &raw[..n - 4]
    } else {
        raw
    };
    let repo = format!("{owner}/{name}");
    validate_github_repo(&repo).ok().map(|_| repo)
}

/// `effectiveGithubRepo`: `githubRepo`, else derived from a github.com `repoUrl`.
pub fn effective_github_repo(github_repo: Option<&str>, repo_url: Option<&str>) -> Option<String> {
    github_repo
        .map(str::to_string)
        .or_else(|| github_repo_from_url(repo_url))
}

// --- the job

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitMetaPollResult {
    /// Commits fetched in this tick (errors stored on a row included).
    pub fetched: usize,
    /// Why the round ended early: no token, paused after a rate limit, or a fatal error code.
    pub stopped: Option<String>,
}

type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// Settings of the job (inject with `Services::with_config`): clock (epoch ms) and info sink, for tests.
#[derive(Clone, Default)]
pub struct CommitMetaConfig {
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub log: Option<Log>,
}

#[derive(Clone)]
struct Candidate {
    project_id: String,
    repo: String,
    sha: String,
    /// Last attempt (ISO) of the stored error row, None = no row.
    fetched_at: Option<String>,
    task_ids: Vec<String>,
}

struct Fetched {
    project_id: String,
    /// The SHA as linked.
    linked: String,
    row: CommitMetaIn,
}

#[derive(Clone)]
pub struct CommitMetaService {
    ctx: ServiceContext,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    log: Log,
    last_skip_reason: Arc<Mutex<Option<String>>>,
}

impl Service for CommitMetaService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<CommitMetaConfig>();
        Self {
            ctx: svc.ctx().clone(),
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
            last_skip_reason: Arc::new(Mutex::new(None)),
        }
    }
}

fn iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

impl CommitMetaService {
    fn skip(&self, reason: Option<&str>) {
        let mut last = self.last_skip_reason.lock().expect("skip lock");
        if last.as_deref() != reason {
            match (reason, last.is_some()) {
                (Some(r), _) => (self.log)(&format!("commit metadata fetching paused: {r}")),
                (None, true) => (self.log)("commit metadata fetching resumed"),
                _ => {}
            }
        }
        *last = reason.map(str::to_string);
    }

    /// SHAs of live, non-archived, not-done tasks (and their live subtasks) of github.com projects that need a fetch.
    async fn due_candidates(&self, now_ms: i64) -> Result<Vec<Candidate>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let rows = repo::linked_shas(&mut conn).await?;
        let mut order: Vec<Candidate> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        for (project_id, task_id, sha, kind, github_repo, repo_url) in rows {
            let t = sha.trim();
            let valid = kind == "text"
                && (4..=64).contains(&t.len())
                && t.bytes().all(|b| b.is_ascii_hexdigit());
            if !valid {
                continue;
            }
            let Some(repo_name) =
                effective_github_repo(github_repo.as_deref(), repo_url.as_deref())
            else {
                continue;
            };
            let sha = t.to_lowercase();
            let key = format!("{project_id}:{sha}");
            match index.get(&key) {
                Some(&i) => {
                    if !order[i].task_ids.contains(&task_id) {
                        order[i].task_ids.push(task_id);
                    }
                }
                None => {
                    index.insert(key, order.len());
                    order.push(Candidate {
                        project_id,
                        repo: repo_name,
                        sha,
                        fetched_at: None,
                        task_ids: vec![task_id],
                    });
                }
            }
        }
        let mut project_order: Vec<String> = Vec::new();
        for c in &order {
            if !project_order.contains(&c.project_id) {
                project_order.push(c.project_id.clone());
            }
        }
        let mut due: Vec<Candidate> = Vec::new();
        for pid in project_order {
            let list: Vec<&Candidate> = order.iter().filter(|c| c.project_id == pid).collect();
            // prefix-aware: any stored row matching the linked SHA (either way) counts, so a filled prefix is not fetched again
            let shas: Vec<String> = list.iter().map(|c| c.sha.clone()).collect();
            let stored = commit_meta_of(&mut conn, &pid, &shas).await?;
            for c in list {
                let matching: Vec<&CommitMeta> = stored
                    .iter()
                    .filter(|m| sha_matches(&m.sha, &c.sha))
                    .collect();
                if matching.is_empty() {
                    due.push(c.clone());
                    continue;
                }
                let all_errors = matching
                    .iter()
                    .all(|m| m.source == CommitMetaSource::Github && m.error.is_some());
                if !all_errors {
                    continue;
                }
                let last = matching
                    .iter()
                    .filter_map(|m| DateTime::parse_from_rfc3339(&m.fetched_at).ok())
                    .map(|d| d.timestamp_millis())
                    .max();
                if let Some(last) = last
                    && now_ms - last >= COMMIT_META_RETRY_MS
                {
                    let mut d = c.clone();
                    d.fetched_at = Some(iso_ms(last));
                    due.push(d);
                }
            }
        }
        // never attempted first, then the oldest attempt
        due.sort_by(|a, b| {
            a.fetched_at
                .is_some()
                .cmp(&b.fetched_at.is_some())
                .then_with(|| a.fetched_at.cmp(&b.fetched_at))
        });
        due.truncate(COMMIT_META_BUDGET);
        Ok(due)
    }

    async fn apply(
        &self,
        results: Vec<Fetched>,
        candidates: &HashMap<String, Candidate>,
    ) -> Result<(), AwmError> {
        if results.is_empty() {
            return Ok(());
        }
        let at = iso_ms((self.clock)());
        let results: Vec<(Fetched, Vec<String>)> = results
            .into_iter()
            .map(|r| {
                let ids = candidates
                    .get(&format!("{}:{}", r.project_id, r.linked))
                    .map(|c| c.task_ids.clone())
                    .unwrap_or_default();
                (r, ids)
            })
            .collect();
        self.ctx
            .mutate(|tx: &mut Tx<ServerEvent>| {
                Box::pin(async move {
                    let mut changed_tasks: Vec<(String, String)> = Vec::new();
                    for (r, task_ids) in &results {
                        let changed = upsert_commit_meta(
                            tx.conn(),
                            &r.project_id,
                            std::slice::from_ref(&r.row),
                            CommitMetaSource::Github,
                            &at,
                        )
                        .await?;
                        if changed.is_empty() {
                            // identical error again: the attempt time still moves, so the next retry is an hour away
                            repo::touch_github_fetched_at(
                                tx.conn(),
                                &r.project_id,
                                &r.row.sha.to_lowercase(),
                                &at,
                            )
                            .await?;
                        } else {
                            for id in task_ids {
                                // a Map: a repeated task keeps its first position
                                match changed_tasks.iter_mut().find(|(t, _)| t == id) {
                                    Some(e) => e.1 = r.project_id.clone(),
                                    None => changed_tasks.push((id.clone(), r.project_id.clone())),
                                }
                            }
                        }
                    }
                    for (task_id, project_id) in changed_tasks {
                        emit_task_changed(tx, &project_id, &task_id, None, None).await?;
                    }
                    Ok(())
                })
            })
            .await
    }

    /// One round (leader only, from the scheduler): fetches up to [`COMMIT_META_BUDGET`] missing commits one after
    /// another, then writes them in one transaction. Without a token or while paused after a rate limit it does
    /// nothing. Shortcut: no abort signal (the scheduler port can drop the future instead).
    pub async fn refresh_due(
        &self,
        source: &dyn CommitSource,
        pause: &dyn RatePause,
    ) -> Result<CommitMetaPollResult, AwmError> {
        let now_ms = (self.clock)();
        if pause.is_paused(now_ms) {
            return Ok(CommitMetaPollResult {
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
            return Ok(CommitMetaPollResult {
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
        let due = self.due_candidates(now_ms).await?;
        let candidates: HashMap<String, Candidate> = due
            .iter()
            .map(|c| (format!("{}:{}", c.project_id, c.sha), c.clone()))
            .collect();
        let mut results: Vec<Fetched> = Vec::new();
        let mut stopped: Option<String> = None;
        for c in &due {
            match source.get_commit(&c.repo, &c.sha).await {
                Ok(g) => results.push(Fetched {
                    project_id: c.project_id.clone(),
                    linked: c.sha.clone(),
                    row: CommitMetaIn {
                        sha: g.sha,
                        subject: g.subject,
                        author: g.author,
                        author_login: g.author_login,
                        committed_at: g.committed_at,
                        error: None,
                    },
                }),
                Err(err) if !FATAL_CODES.contains(&err.code.as_str()) => results.push(Fetched {
                    project_id: c.project_id.clone(),
                    linked: c.sha.clone(),
                    row: CommitMetaIn {
                        sha: c.sha.clone(),
                        error: Some(err.message),
                        ..Default::default()
                    },
                }),
                Err(err) => {
                    if err.code == "rate_limit" {
                        let until = pause.pause(err.retry_at, now_ms);
                        (self.log)(&format!(
                            "commit metadata fetching paused until {}: {}",
                            iso_ms(until),
                            err.message
                        ));
                    }
                    stopped = Some(err.code);
                    break;
                }
            }
        }
        let fetched = results.len();
        self.apply(results, &candidates).await?;
        Ok(CommitMetaPollResult { fetched, stopped })
    }
}

#[cfg(test)]
mod tests;
