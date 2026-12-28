//! One tick of each sweeper (`stale-sweeper.ts`, `archive-sweeper.ts`, `message-retention-sweeper.ts`,
//! `notification-sweeper.ts`, the device-code sweep of `server.ts`). A tick takes the time as
//! an argument and never panics on a failing service: it logs (`sweeper` logger, like Node) and the next tick retries.

use awm_core::log::{Logger, logger};
use awm_core::metrics::{AppMetrics, SweepReport};
use awm_core::services::Services;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::devices::DevicesService;
use awm_core::services::leases::LeasesService;
use awm_core::services::messages::MessagesService;
use awm_core::services::notifications::NotificationsService;
use awm_core::services::server_settings::ServerSettingsService;
use awm_core::services::tasks::ArchiveDoneOptions;
use awm_core::services::tasks::TasksService;
use serde_json::json;

pub const STALE_SWEEP_INTERVAL_MS: u64 = 60_000;
pub const ARCHIVE_SWEEP_INTERVAL_MS: u64 = 3_600_000;
pub const MESSAGE_RETENTION_SWEEP_INTERVAL_MS: u64 = 3_600_000;
pub const NOTIFICATION_SWEEP_INTERVAL_MS: u64 = 3_600_000;
pub const DEVICE_CODE_SWEEP_MS: u64 = 3_600_000;
pub const DEFAULT_MESSAGE_RETENTION_DAYS: f64 = 14.0;

fn log(sweeper: &str) -> (Logger, serde_json::Value) {
    (logger("sweeper"), json!({"sweeper": sweeper}))
}

fn fail(sweeper: &str, msg: &str, err: impl std::fmt::Display) {
    logger("sweeper").error(msg, json!({"sweeper": sweeper, "err": err.to_string()}));
}

/// Agent staleness, agent cleanup, todo tasks of long gone agents and expired project leases; one report to the metrics. The stale threshold is the
/// stored setting (read each tick); `<= 0` skips the stale sweep, the others still run.
pub async fn stale_tick(svc: &Services, metrics: &AppMetrics, now_ms: i64) -> SweepReport {
    let mut report = SweepReport::default();
    let agents = svc.get::<AgentsService>();
    let threshold = match svc.get::<ServerSettingsService>().stale_after_ms().await {
        Ok(ms) => ms as i64,
        Err(e) => {
            report.failed = true;
            fail("stale", "agent sweep failed", e);
            0
        }
    };
    if threshold > 0 {
        match agents.sweep_stale(Some(threshold), Some(now_ms)).await {
            Ok(r) => {
                report.agents_marked_stale = r.agent_ids.len() as u64;
                report.tasks_orphaned = r.task_ids.len() as u64;
            }
            Err(e) => {
                report.failed = true;
                fail("stale", "agent sweep failed", e);
            }
        }
    }
    match agents.sweep_removed(Some(now_ms)).await {
        Ok(r) => report.agents_removed = r.agent_ids.len() as u64,
        Err(e) => {
            report.failed = true;
            fail("stale", "agent sweep failed", e);
        }
    }
    if let Err(e) = svc
        .get::<TasksService>()
        .release_abandoned_todos(now_ms)
        .await
    {
        report.failed = true;
        fail("stale", "unassigning abandoned todo tasks failed", e);
    }
    if let Err(e) = svc.get::<LeasesService>().sweep_expired(Some(now_ms)).await {
        report.failed = true;
        fail("stale", "agent sweep failed", e);
    }
    metrics.record_sweep(report);
    report
}

/// `tasks.archive_done({older_than_days, auto: true})` with the stored `archiveAfterDays` (`<= 0` = off). Returns the
/// number archived.
pub async fn archive_tick(svc: &Services) -> usize {
    let days = match svc
        .get::<ServerSettingsService>()
        .archive_after_days()
        .await
    {
        Ok(d) => d,
        Err(e) => {
            fail("archive", "archive sweep failed", e);
            return 0;
        }
    };
    if days == 0 {
        return 0;
    }
    let opts = ArchiveDoneOptions {
        project_id: None,
        older_than_days: f64::from(days),
        auto: true,
    };
    match svc
        .get::<TasksService>()
        .archive_done(&opts, &Actor::default())
        .await
    {
        Ok(n) => {
            if n > 0 {
                let (l, f) = log("archive");
                l.info(
                    &format!("auto-archived {n} task(s) done for more than {days} day(s)"),
                    f,
                );
            }
            n
        }
        Err(e) => {
            fail("archive", "archive sweep failed", e);
            0
        }
    }
}

/// `AWM_MESSAGE_RETENTION_DAYS`: unset / empty -> 14, `off` or `0` -> 0 (disabled), a number >= 0 -> it, anything else
/// a warning and 14.
pub fn message_retention_days(value: Option<&str>) -> f64 {
    let v = value.map(|v| v.trim().to_lowercase()).unwrap_or_default();
    if v.is_empty() {
        return DEFAULT_MESSAGE_RETENTION_DAYS;
    }
    if v == "off" {
        return 0.0;
    }
    match v.parse::<f64>() {
        Ok(n) if n.is_finite() && n >= 0.0 => n,
        _ => {
            let (l, f) = log("message-retention");
            l.warn(
                &format!(
                    "invalid AWM_MESSAGE_RETENTION_DAYS \"{}\", using {DEFAULT_MESSAGE_RETENTION_DAYS}",
                    value.unwrap_or_default()
                ),
                f,
            );
            DEFAULT_MESSAGE_RETENTION_DAYS
        }
    }
}

/// Deletes agent broadcasts older than `days` (`<= 0` = off). Returns the number deleted.
pub async fn message_retention_tick(svc: &Services, days: f64, now_ms: i64) -> u64 {
    if days.is_nan() || days <= 0.0 {
        return 0;
    }
    match svc
        .get::<MessagesService>()
        .prune_agent_broadcasts(days, Some(now_ms))
        .await
    {
        Ok(r) => {
            if r.deleted > 0 {
                let (l, f) = log("message-retention");
                l.info(
                    &format!(
                        "deleted {} agent broadcast message(s) older than {days} day(s)",
                        r.deleted
                    ),
                    f,
                );
            }
            r.deleted
        }
        Err(e) => {
            fail("message-retention", "message retention sweep failed", e);
            0
        }
    }
}

/// Feed retention (CONTRACT "Watchers and notifications").
pub async fn notification_tick(svc: &Services, now_ms: i64) -> u64 {
    match svc.get::<NotificationsService>().prune(now_ms).await {
        Ok(n) => n,
        Err(e) => {
            fail("notification", "notification sweep failed", e);
            0
        }
    }
}

/// Device callback codes older than a day (nothing depends on it).
pub async fn device_code_tick(svc: &Services) -> u64 {
    match svc.get::<DevicesService>().sweep_codes().await {
        Ok(n) => n,
        Err(e) => {
            fail("device-codes", "device code sweep failed", e);
            0
        }
    }
}

#[cfg(test)]
mod tests;
