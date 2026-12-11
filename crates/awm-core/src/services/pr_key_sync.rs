//! PR linking by task key (`services/pr-key-sync.ts`, CONTRACT "Links", "GitHub integration"): reads the project's
//! recently updated PRs (one conditional request, ETag in `projects.pr_sync_etag`) and links each PR whose head
//! branch or title names a live task of the project. Network first, outside any transaction; then all writes in one
//! `ctx.mutate`. Never unlinks. The GitHub client is a different ticket (AWM-760): the service reaches it through the
//! small [`PrListSource`] seam and the shared rate-limit pause through commit_meta's [`RatePause`].

use super::agents::AgentsService;
use super::commit_meta::{GhError, GhStatus, RatePause, effective_github_repo};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::links::normalize_pr_url;
use super::pr_status::{gh_to_awm, pause_error};
use super::projects::ProjectsService;
use super::tasks::{AddLinksOptions, PrSourceInput, TasksService};
use crate::errors::AwmError;
use awm_db::BoxFut;
use awm_db::repo::pr_key_sync as repo;
use awm_shared::helpers::task_key::{find_task_keys, format_task_key};
use awm_shared::model_a::LINK_LIMITS;
use awm_shared::model_b::{PrLinkSource, PrMatchedIn};
use awm_shared::model_c::AddLinksInput;
use awm_shared::model_d::{SyncPrsLinked, SyncPrsResult};
use chrono::Utc;
use serde_json::json;
use std::collections::HashSet;
use std::sync::Arc;

/// PRs read per sync (newest updated first).
pub const PR_SYNC_LIMIT: u32 = 50;
/// Tasks one PR links to at most (keys beyond that are ignored).
pub const MAX_TASKS_PER_PR: usize = 5;

/// `GhPullListItem` of the GitHub client.
#[derive(Debug, Clone)]
pub struct GhPullListItem {
    pub number: i64,
    pub title: String,
    /// PR page (`html_url`).
    pub url: String,
    /// Head branch name (`head.ref`).
    pub head_ref: String,
    /// `open` | `closed` | `merged`.
    pub state: String,
    pub draft: bool,
}

/// `listPullRequests` result: nothing changed since the ETag, or the list with its new ETag.
#[derive(Debug, Clone)]
pub enum PullList {
    NotModified,
    List {
        etag: Option<String>,
        prs: Vec<GhPullListItem>,
    },
}

/// The GitHub calls of the PR key sync.
pub trait PrListSource: Send + Sync {
    fn status(&self) -> BoxFut<'_, GhStatus>;
    fn list_pull_requests<'a>(
        &'a self,
        repo: &'a str,
        limit: u32,
        etag: Option<&'a str>,
    ) -> BoxFut<'a, Result<PullList, GhError>>;
}

/// What `sync_all` did: totals over the synced projects, per-project failures, and why it stopped early.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SyncAllResult {
    /// Projects synced without an error.
    pub synced: usize,
    pub linked: usize,
    pub skipped: usize,
    /// `(projectId, message)`.
    pub failed: Vec<(String, String)>,
    /// `rate_limit`: paused (before or during the run); `unavailable`: GitHub disabled or no token; None = ran through.
    pub stopped: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct SyncProjectOptions {
    /// Send the stored ETag (`If-None-Match`; 304 = nothing to do). Default true; false re-reads the list.
    pub conditional: bool,
}

impl Default for SyncProjectOptions {
    fn default() -> Self {
        Self { conditional: true }
    }
}

/// One (key, place) found in a PR, in order: branch keys first, then title keys not in the branch.
pub fn pr_key_matches(head_ref: &str, title: &str) -> Vec<(String, PrMatchedIn)> {
    let mut out: Vec<(String, PrMatchedIn)> = Vec::new();
    for key in find_task_keys(head_ref) {
        out.push((key, PrMatchedIn::Branch));
    }
    for key in find_task_keys(title) {
        if !out.iter().any(|(k, _)| *k == key) {
            out.push((key, PrMatchedIn::Title));
        }
    }
    out
}

/// A failure of a sync: GitHub's (keeps its code), or the database's / the domain's.
enum SyncErr {
    Gh(GhError),
    Awm(AwmError),
}

impl From<AwmError> for SyncErr {
    fn from(e: AwmError) -> Self {
        Self::Awm(e)
    }
}
impl From<awm_db::sqlx::Error> for SyncErr {
    fn from(e: awm_db::sqlx::Error) -> Self {
        Self::Awm(e.into())
    }
}

#[derive(Clone)]
pub struct PrKeySyncService {
    ctx: ServiceContext,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    tasks: Arc<TasksService>,
}

impl Service for PrKeySyncService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            tasks: svc.get::<TasksService>(),
        }
    }
}

impl PrKeySyncService {
    /// Syncs one project (works with `prKeyMatch` off too: a manual sync). NotFound: unknown project; Conflict: no
    /// repository; 502 / 503: GitHub failed, is disabled, has no token, or the rate limit pause is on (which a rate
    /// limit error also starts).
    pub async fn sync_project(
        &self,
        project_id: &str,
        actor: &Actor,
        opts: SyncProjectOptions,
        source: &dyn PrListSource,
        pause: &dyn RatePause,
    ) -> Result<SyncPrsResult, AwmError> {
        self.sync_inner(project_id, actor, opts, source, pause)
            .await
            .map_err(|e| match e {
                SyncErr::Gh(g) => gh_to_awm(g),
                SyncErr::Awm(a) => a,
            })
    }

    async fn sync_inner(
        &self,
        project_id: &str,
        actor: &Actor,
        opts: SyncProjectOptions,
        source: &dyn PrListSource,
        pause: &dyn RatePause,
    ) -> Result<SyncPrsResult, SyncErr> {
        let project = self.projects.must_get(project_id).await?;
        let gh_repo =
            effective_github_repo(project.github_repo.as_deref(), project.repo_url.as_deref())
                .ok_or_else(|| {
                    AwmError::Conflict(
                "Project has no githubRepo (set it to owner/repo, or set a github.com repoUrl)"
                    .into(),
            )
                })?;
        let now_ms = Utc::now().timestamp_millis();
        if pause.is_paused(now_ms) {
            return Err(SyncErr::Gh(pause_error(pause)));
        }
        let etag = if opts.conditional {
            let mut conn = self.ctx.db.pool().acquire().await?;
            repo::etag_of(&mut conn, project_id).await?
        } else {
            None
        };
        let list = match source
            .list_pull_requests(&gh_repo, PR_SYNC_LIMIT, etag.as_deref())
            .await
        {
            Ok(l) => l,
            Err(err) => {
                if err.code == "rate_limit" {
                    pause.pause(err.retry_at, now_ms);
                }
                return Err(SyncErr::Gh(err));
            }
        };
        let PullList::List {
            etag: next_etag,
            prs,
        } = list
        else {
            return Ok(result(0, Vec::new(), 0));
        };

        let (pid, actor_c) = (project_id.to_string(), actor.clone());
        let tasks = self.tasks.clone();
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = awm_db::repo::projects::get(tx.conn(), &pid)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Project", &pid, None))?;
                    let mut linked: Vec<SyncPrsLinked> = Vec::new();
                    let mut skipped = 0u32;
                    for pr in &prs {
                        let url = normalize_pr_url(&pr.url);
                        let mut seen: HashSet<String> = HashSet::new();
                        for (key, matched_in) in pr_key_matches(&pr.head_ref, &pr.title) {
                            if seen.len() >= MAX_TASKS_PER_PR {
                                break;
                            }
                            let Some(task) = TasksService::find_ref_on(tx.conn(), &key).await?
                            else {
                                continue;
                            };
                            if task.project_id != pid || seen.contains(&task.id) {
                                continue;
                            }
                            seen.insert(task.id.clone());
                            let linked_prs: Vec<String> = serde_json::from_str(&task.prs)
                                .map_err(|e| AwmError::Internal(e.to_string()))?;
                            if linked_prs.contains(&url) {
                                continue;
                            }
                            if repo::was_unlinked(tx.conn(), &task.id, &url).await?
                                || linked_prs.len() >= LINK_LIMITS.prs_per_entity
                            {
                                skipped += 1;
                                continue;
                            }
                            let matched_key = match (&cur.key, task.number) {
                                (Some(k), Some(n)) if n > 0 => format_task_key(k, n as u64),
                                _ => key.clone(),
                            };
                            let input: AddLinksInput =
                                serde_json::from_value(json!({"prs": [url]}))
                                    .map_err(|e| AwmError::Internal(e.to_string()))?;
                            let opts = AddLinksOptions {
                                pr_source: Some(PrSourceInput {
                                    source: PrLinkSource::KeyMatch,
                                    matched_key: matched_key.clone(),
                                    matched_in,
                                    title: Some(pr.title.clone()),
                                    repo: gh_repo.clone(),
                                    number: pr.number as u64,
                                }),
                                ..Default::default()
                            };
                            tasks
                                .add_links_tx(tx, &task.id, &input, &actor_c, &opts, None)
                                .await?;
                            linked.push(SyncPrsLinked {
                                task_id: task.id.clone(),
                                key: matched_key,
                                url: url.clone(),
                                matched_in,
                            });
                        }
                    }
                    // The validator of this list: the next sync asks GitHub whether anything changed since.
                    repo::set_etag(tx.conn(), &pid, next_etag.as_deref()).await?;
                    Ok::<_, AwmError>(result(prs.len() as u32, linked, skipped))
                })
            })
            .await?;
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(out)
    }

    /// The poller's run (leader only): syncs, one after another, every project with a repository and `prKeyMatch` on.
    /// Returns at once while the rate limit pause is on (the shared pause is on at `now_ms`) or when GitHub is disabled
    /// / has no token. One project's error does not stop the others; a rate limit or unavailable GitHub stops the
    /// run. Shortcut: no abort signal (the scheduler port can drop the future instead).
    pub async fn sync_all(
        &self,
        now_ms: i64,
        source: &dyn PrListSource,
        pause: &dyn RatePause,
    ) -> Result<SyncAllResult, AwmError> {
        let mut out = SyncAllResult::default();
        if pause.is_paused(now_ms) {
            out.stopped = Some("rate_limit".into());
            return Ok(out);
        }
        let status = source.status().await;
        if !status.enabled || !status.configured {
            out.stopped = Some("unavailable".into());
            return Ok(out);
        }
        let mut conn = self.ctx.db.pool().acquire().await?;
        let candidates: Vec<String> = repo::key_match_projects(&mut conn)
            .await?
            .into_iter()
            .filter(|(_, g, u)| effective_github_repo(g.as_deref(), u.as_deref()).is_some())
            .map(|(id, ..)| id)
            .collect();
        drop(conn);
        for id in candidates {
            match self
                .sync_inner(
                    &id,
                    &Actor::default(),
                    SyncProjectOptions::default(),
                    source,
                    pause,
                )
                .await
            {
                Ok(r) => {
                    out.synced += 1;
                    out.linked += r.linked.len();
                    out.skipped += r.skipped as usize;
                }
                Err(SyncErr::Gh(e)) if e.code == "rate_limit" => {
                    out.stopped = Some("rate_limit".into());
                    return Ok(out);
                }
                Err(SyncErr::Gh(e)) if e.code == "disabled" || e.code == "not_configured" => {
                    out.stopped = Some("unavailable".into());
                    return Ok(out);
                }
                Err(SyncErr::Gh(e)) => out.failed.push((id, e.message)),
                Err(SyncErr::Awm(e)) => out.failed.push((id, e.message().to_string())),
            }
        }
        Ok(out)
    }
}

fn result(checked: u32, linked: Vec<SyncPrsLinked>, skipped: u32) -> SyncPrsResult {
    SyncPrsResult {
        checked,
        linked,
        skipped,
        disabled: None,
    }
}

#[cfg(test)]
mod tests;
