//! The jobs of `scheduler.ts` (CONTRACT "Recurring tasks"): cyclic tasks from schedules, due notifications, orphan
//! auto-resume and the GitHub pollers. Node runs them in one 60 s loop; here every job is its own loop (`Jobs::start`),
//! which never overlaps itself. Tips and board-review jobs wait for their services (empty in `awm-core`).

use awm_core::log::{Logger, logger};
use awm_core::services::Services;
use awm_core::services::auto_resume::AutoResumeService;
use awm_core::services::commit_meta::{CommitMetaService, RatePause};
use awm_core::services::digest::{DigestRunResult, DigestService};
use awm_core::services::due_notifications::DueNotificationsService;
use awm_core::services::pr_key_sync::PrKeySyncService;
use awm_core::services::pr_status::PrStatusService;
use awm_core::services::schedules::{RunDueResult, SchedulesService};
use awm_integrations::github::GithubClient;
use chrono::DateTime;
use serde_json::json;

pub const SCHEDULER_INTERVAL_MS: u64 = 60_000;
/// Poll interval of the PR key sync (CONTRACT "GitHub integration").
pub const PR_KEY_SYNC_INTERVAL_MS: u64 = 5 * 60_000;

fn log() -> Logger {
    logger("scheduler")
}

fn err(msg: &str, e: impl std::fmt::Display) {
    log().error(msg, json!({"err": e.to_string()}));
}

/// Creates the tasks of every due schedule (`schedules.run_due`) and reports the schedules that failed.
pub async fn recurring_tasks_tick(svc: &Services, now_ms: i64) -> Option<RunDueResult> {
    let at = DateTime::from_timestamp_millis(now_ms)?;
    match svc.get::<SchedulesService>().run_due(Some(at)).await {
        Ok(r) => {
            if !r.created.is_empty() {
                log().info(
                    &format!("created {} recurring task(s)", r.created.len()),
                    json!({}),
                );
            }
            for f in &r.failed {
                let state = if f.disabled {
                    format!("; disabled after {} failures in a row", f.failures)
                } else if f.failures > 0 {
                    format!(
                        " (failure {} in a row; retried after a backoff)",
                        f.failures
                    )
                } else {
                    String::new()
                };
                err(
                    &format!(
                        "schedule \"{}\" ({}) failed to run{state}",
                        f.name, f.schedule_id
                    ),
                    &f.error,
                );
            }
            Some(r)
        }
        Err(e) => {
            err("scheduler job recurring-tasks failed", e);
            None
        }
    }
}

/// Records `task.due_soon` / `task.overdue` for tasks that newly entered either window.
pub async fn due_notifications_tick(svc: &Services, now_ms: i64) {
    match svc.get::<DueNotificationsService>().fire_due(now_ms).await {
        Ok(r) if !r.soon.is_empty() || !r.overdue.is_empty() => log().info(
            &format!(
                "due notifications: {} due soon, {} overdue",
                r.soon.len(),
                r.overdue.len()
            ),
            json!({}),
        ),
        Ok(_) => {}
        Err(e) => err("scheduler job due-notifications failed", e),
    }
}

/// Hands due orphaned tasks to the workers of projects with `autoResume.enabled`, or gives up.
pub async fn orphan_resume_tick(svc: &Services, now_ms: i64) {
    let Some(at) = DateTime::from_timestamp_millis(now_ms) else {
        return;
    };
    match svc.get::<AutoResumeService>().run_due(at).await {
        Ok(r) => {
            if !r.resumed.is_empty() {
                log().info(
                    &format!("auto-resumed {} orphaned task(s)", r.resumed.len()),
                    json!({}),
                );
            }
            if !r.gave_up.is_empty() {
                log().info(
                    &format!(
                        "auto-resume gave up on {} orphaned task(s)",
                        r.gave_up.len()
                    ),
                    json!({}),
                );
            }
        }
        Err(e) => err("scheduler job orphan-resume failed", e),
    }
}

/// Queues the digest of every project whose schedule is due, as a webhook delivery and as mails to the users who opted
/// in (`digest.run_due`, `projectDigestJob`). A digest that failed is reported and retried after a backoff.
pub async fn project_digest_tick(svc: &Services, now_ms: i64) -> Option<DigestRunResult> {
    let at = DateTime::from_timestamp_millis(now_ms)?;
    let r = match svc.get::<DigestService>().run_due(Some(at)).await {
        Ok(r) => r,
        Err(e) => {
            err("scheduler job project-digest failed", e);
            return None;
        }
    };
    if !r.sent.is_empty() {
        log().info(
            &format!("queued {} project digest(s)", r.sent.len()),
            json!({}),
        );
    }
    let mails: usize = r.mailed.iter().map(|m| m.delivery_ids.len()).sum();
    if mails > 0 {
        log().info(&format!("queued {mails} project digest mail(s)"), json!({}));
    }
    for s in &r.skipped {
        log().info(
            &format!("project digest of {} skipped: {}", s.project_id, s.reason),
            json!({}),
        );
    }
    for f in &r.failed {
        let state = if f.disabled {
            format!("; turned off after {} failures in a row", f.failures)
        } else if f.failures > 0 {
            format!(
                " (failure {} in a row; retried after a backoff)",
                f.failures
            )
        } else {
            String::new()
        };
        err(
            &format!("project digest of {} failed{state}", f.project_id),
            &f.error,
        );
    }
    Some(r)
}

/// Links PRs by task key for every project with `prKeyMatch` on.
pub async fn pr_key_sync_tick(
    svc: &Services,
    github: &GithubClient,
    pause: &dyn RatePause,
    now_ms: i64,
) {
    match svc
        .get::<PrKeySyncService>()
        .sync_all(now_ms, github, pause)
        .await
    {
        Ok(r) => {
            if r.linked > 0 {
                log().info(
                    &format!("linked {} pull request(s) to tasks by key", r.linked),
                    json!({}),
                );
            }
            for (id, message) in &r.failed {
                err(
                    &format!("PR key sync of project {id} failed: {message}"),
                    message,
                );
            }
        }
        Err(e) => err("PR key sync failed", e),
    }
}

/// One linked-PR status poll round (CONTRACT "PR status").
pub async fn pr_status_tick(svc: &Services, github: &GithubClient, pause: &dyn RatePause) {
    match svc
        .get::<PrStatusService>()
        .refresh_due(github, pause)
        .await
    {
        Ok(r) if r.fetched > 0 => log().info(
            &format!("refreshed {} linked PR status(es)", r.fetched),
            json!({}),
        ),
        Ok(_) => {}
        Err(e) => err("PR status poll failed", e),
    }
}

/// The commit-metadata fallback round (CONTRACT "Commit metadata").
pub async fn commit_meta_tick(svc: &Services, github: &GithubClient, pause: &dyn RatePause) {
    match svc
        .get::<CommitMetaService>()
        .refresh_due(github, pause)
        .await
    {
        Ok(r) if r.fetched > 0 => log().info(
            &format!("fetched metadata of {} linked commit(s)", r.fetched),
            json!({}),
        ),
        Ok(_) => {}
        Err(e) => err("commit metadata fetch failed", e),
    }
}

#[cfg(test)]
mod tests;
