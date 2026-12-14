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
use awm_core::services::review::ReviewService;
use awm_core::services::schedules::{RunDueResult, SchedulesService};
use awm_core::services::tips::TipsService;
use awm_core::util::iso;
use awm_integrations::github::GithubClient;
use awm_shared::helpers::cron::{canonical_time_zone, is_valid_time_zone, zoned_date, zoned_hour};
use awm_shared::model_b::DEFAULT_SCHEDULE_TIMEZONE;
use chrono::DateTime;
use serde_json::json;

pub const SCHEDULER_INTERVAL_MS: u64 = 60_000;
/// Poll interval of the PR key sync (CONTRACT "GitHub integration").
pub const PR_KEY_SYNC_INTERVAL_MS: u64 = 5 * 60_000;
/// Local hour from which the daily Features tips report is made (`TIPS_DAILY_HOUR`).
pub const TIPS_DAILY_HOUR: u32 = 6;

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

/// The board-review job (`projectReviewJob`): runs the review of every project whose review schedule is due.
pub async fn project_review_tick(svc: &Services, now_ms: i64) {
    let Some(at) = DateTime::from_timestamp_millis(now_ms) else {
        return;
    };
    let r = match svc.get::<ReviewService>().run_due(Some(at)).await {
        Ok(r) => r,
        Err(e) => return err("scheduler job project-review failed", e),
    };
    if !r.ran.is_empty() {
        log().info(&format!("ran {} board review(s)", r.ran.len()), json!({}));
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
            &format!("board review of {} failed{state}", f.project_id),
            &f.error,
        );
    }
}

/// The daily Features-tips job (`tipsJob`): once per local day (from `TIPS_DAILY_HOUR` on) every project with activity
/// in the last 24 h gets its report (in its digest timezone), plus the global report (in the default zone) when any
/// project was active. A report that exists for the local day is kept, so ticks and restarts are idempotent.
pub async fn tips_tick(svc: &Services, now_ms: i64) {
    let (Some(at), Some(since)) = (
        DateTime::from_timestamp_millis(now_ms),
        DateTime::from_timestamp_millis(now_ms - 86_400_000),
    ) else {
        return;
    };
    let tips = svc.get::<TipsService>();
    let active = match tips.active_project_ids(&iso(since), &iso(at)).await {
        Ok(a) => a,
        Err(e) => return err("scheduler job tips failed", e),
    };
    if active.is_empty() {
        return;
    }
    let digest = svc.get::<DigestService>();
    let mut targets: Vec<(Option<String>, String)> = vec![];
    for id in active {
        let tz = match digest.get_settings(&id).await {
            Ok(Some(s)) => canonical_time_zone(&s.timezone),
            _ => DEFAULT_SCHEDULE_TIMEZONE.to_string(),
        };
        let zone = if is_valid_time_zone(&tz) {
            tz
        } else {
            DEFAULT_SCHEDULE_TIMEZONE.to_string()
        };
        targets.push((Some(id), zone));
    }
    targets.push((None, DEFAULT_SCHEDULE_TIMEZONE.to_string()));
    let mut made = 0;
    for (id, zone) in targets {
        let (Some(hour), Some(day)) = (zoned_hour(now_ms, &zone), zoned_date(now_ms, &zone)) else {
            continue;
        };
        if hour < TIPS_DAILY_HOUR {
            continue;
        }
        let r = match tips.latest(id.as_deref()).await {
            Ok(Some(l)) if l.day == day => continue,
            Ok(_) => tips
                .generate(id.as_deref(), &day, Some(at))
                .await
                .map(|_| ()),
            Err(e) => Err(e),
        };
        match r {
            Ok(()) => made += 1,
            Err(e) => err(
                &format!(
                    "tips report of {} failed",
                    id.as_deref().unwrap_or("all projects")
                ),
                e,
            ),
        }
    }
    if made > 0 {
        log().info(&format!("generated {made} tips report(s)"), json!({}));
    }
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
