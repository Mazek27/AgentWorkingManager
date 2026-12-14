//! Background loops of the server (ADR-4): the sweepers, the cyclic-task scheduler, the backup scheduler and the webhook
//! dispatcher. They run only in the process that holds the leader lease (CONTRACT "Leader lease"): boot calls
//! [`Jobs::start`] when the lease is acquired and [`Jobs::stop`] when it is lost or the process drains.
//!
//! Every loop is a [`spawn_periodic`] task: ticks of one job never overlap, a failing or panicking tick is logged and the
//! next one runs, and the time a tick works with comes from one injectable [`Clock`], so the tick functions
//! (`sweepers`, `scheduler`, `backup`) are tested with a fixed time and the runner with tokio's paused clock.

pub mod backup;
pub mod scheduler;
pub mod sweepers;
#[cfg(test)]
mod testutil;

use awm_core::log::logger;
use awm_core::metrics::AppMetrics;
use awm_core::services::Services;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_db::Db;
use awm_db::backup_copy::{BackupCopyOptions, create_backup_copy};
use awm_integrations::dispatcher::WebhookDispatcher;
use awm_integrations::github::GithubClient;
use awm_shared::model_d::ServerEvent;
use backup::{BackupConfig, BackupScheduler, apply_retention};
use serde_json::json;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::AbortHandle;

/// Epoch ms.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(|| chrono::Utc::now().timestamp_millis())
}

type Tick = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Aborts the task when dropped, so abandoning a tick (the loop is aborted) stops its work too.
struct AbortOnDrop(AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Runs `tick` every `period`: first at once (`at_start`) or after one period. A tick still running delays the next one
/// (no overlap, no burst after a long tick); a panic is logged and the loop goes on. Abort the handle to stop.
pub fn spawn_periodic(
    name: &'static str,
    period: Duration,
    at_start: bool,
    tick: impl Fn() -> Tick + Send + 'static,
) -> AbortHandle {
    let task = tokio::spawn(async move {
        let first = tokio::time::Instant::now() + if at_start { Duration::ZERO } else { period };
        let mut every = tokio::time::interval_at(first, period);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            every.tick().await;
            let run = tokio::spawn(tick());
            let _guard = AbortOnDrop(run.abort_handle());
            if let Err(e) = run.await
                && e.is_panic()
            {
                logger("sweeper").error("job panicked", json!({"job": name}));
            }
        }
    });
    task.abort_handle()
}

/// Settings of the loops (`startServer` options and environment of Node).
pub struct JobsConfig {
    pub db_path: PathBuf,
    /// Holder id written with each claimed due time (`process_holder_id()`).
    pub holder: String,
    pub clock: Clock,
    /// `AWM_MESSAGE_RETENTION_DAYS` already parsed (`<= 0` = off).
    pub message_retention_days: f64,
    /// `AWM_MAINTENANCE_HOURS` in ms (`<= 0` = off).
    pub maintenance_every_ms: i64,
    pub backup: BackupConfig,
    pub env: Arc<backup::EnvFn>,
}

/// What the loops work on.
pub struct JobsDeps {
    pub services: Arc<Services>,
    pub db: Db<ServerEvent>,
    pub metrics: Arc<AppMetrics>,
    pub github: Arc<GithubClient>,
    /// One pause shared by every GitHub poller (a rate limit in one stops all).
    pub rate_pause: Arc<MemoryRatePause>,
    /// Started and stopped with the loops (`None` = webhooks off).
    pub dispatcher: Option<WebhookDispatcher>,
}

pub struct Jobs {
    deps: JobsDeps,
    cfg: JobsConfig,
    running: Mutex<Vec<AbortHandle>>,
}

macro_rules! job {
    ($jobs:ident, $name:expr, $ms:expr, $start:expr, [$($v:ident),*], $body:expr) => {{
        $(let $v = $v.clone();)*
        let h = spawn_periodic($name, Duration::from_millis($ms), $start, move || {
            $(let $v = $v.clone();)*
            Box::pin(async move { $body })
        });
        $jobs.push(h);
    }};
}

impl Jobs {
    pub fn new(deps: JobsDeps, cfg: JobsConfig) -> Self {
        Self {
            deps,
            cfg,
            running: Mutex::new(vec![]),
        }
    }

    pub fn is_running(&self) -> bool {
        !self
            .running
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
    }

    /// Starts every loop (once: a second call while running does nothing). Call from a tokio runtime.
    pub fn start(&self) {
        let mut running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        if !running.is_empty() {
            return;
        }
        let mut jobs: Vec<AbortHandle> = vec![];
        let (svc, metrics, clock) = (
            self.deps.services.clone(),
            self.deps.metrics.clone(),
            self.cfg.clock.clone(),
        );
        job!(
            jobs,
            "stale",
            sweepers::STALE_SWEEP_INTERVAL_MS,
            false,
            [svc, metrics, clock],
            {
                sweepers::stale_tick(&svc, &metrics, clock()).await;
            }
        );
        job!(
            jobs,
            "archive",
            sweepers::ARCHIVE_SWEEP_INTERVAL_MS,
            true,
            [svc],
            {
                sweepers::archive_tick(&svc).await;
            }
        );
        let days = self.cfg.message_retention_days;
        if days > 0.0 {
            job!(
                jobs,
                "message-retention",
                sweepers::MESSAGE_RETENTION_SWEEP_INTERVAL_MS,
                true,
                [svc, clock],
                {
                    sweepers::message_retention_tick(&svc, days, clock()).await;
                }
            );
        }
        job!(
            jobs,
            "notification",
            sweepers::NOTIFICATION_SWEEP_INTERVAL_MS,
            true,
            [svc, clock],
            {
                sweepers::notification_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "device-codes",
            sweepers::DEVICE_CODE_SWEEP_MS,
            false,
            [svc],
            {
                sweepers::device_code_tick(&svc).await;
            }
        );

        let every = self.cfg.maintenance_every_ms;
        if every > 0 {
            let (db, holder) = (self.deps.db.clone(), self.cfg.holder.clone());
            let check = (every as u64).min(sweepers::MAINTENANCE_CHECK_MS);
            let seed = {
                let (db, holder, clock) = (db.clone(), holder.clone(), clock.clone());
                tokio::spawn(async move {
                    sweepers::maintenance_seed(&db, &holder, every, clock()).await;
                })
            };
            jobs.push(seed.abort_handle());
            job!(jobs, "maintenance", check, false, [db, holder, clock], {
                sweepers::maintenance_tick(&db, &holder, every, clock()).await;
            });
        }

        if self.cfg.backup.enabled {
            let copy_cfg = self.cfg.backup.clone();
            let clock_for_prune = clock.clone();
            let copy = create_backup_copy(
                &*self.cfg.env,
                BackupCopyOptions {
                    prune: Some(Box::new(move |dir| {
                        apply_retention(
                            dir,
                            copy_cfg.keep,
                            copy_cfg.max_age_days,
                            clock_for_prune(),
                        )
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                    })),
                    warn: Some(Box::new(|m| {
                        logger("sweeper").warn(m, json!({"sweeper": "backup"}));
                    })),
                },
            );
            let scheduler = Arc::new(BackupScheduler {
                db: self.deps.db.clone(),
                services: self.deps.services.clone(),
                db_path: self.cfg.db_path.clone(),
                cfg: self.cfg.backup.clone(),
                holder: self.cfg.holder.clone(),
                env: self.cfg.env.clone(),
                copy: copy.map(Arc::new),
                running: AtomicBool::new(false),
            });
            let seed = {
                let (s, clock) = (scheduler.clone(), clock.clone());
                tokio::spawn(async move { s.seed(clock()).await })
            };
            jobs.push(seed.abort_handle());
            job!(
                jobs,
                "backup",
                backup::BACKUP_CHECK_MS,
                false,
                [scheduler, clock],
                {
                    let now = clock.clone();
                    scheduler.tick(&*now).await;
                }
            );
        }

        let (github, pause) = (self.deps.github.clone(), self.deps.rate_pause.clone());
        job!(
            jobs,
            "recurring-tasks",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::recurring_tasks_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "due-notifications",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::due_notifications_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "project-digest",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::project_digest_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "project-review",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::project_review_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "tips",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::tips_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "orphan-resume",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, clock],
            {
                scheduler::orphan_resume_tick(&svc, clock()).await;
            }
        );
        job!(
            jobs,
            "pr-key-sync",
            scheduler::PR_KEY_SYNC_INTERVAL_MS,
            true,
            [svc, clock, github, pause],
            {
                scheduler::pr_key_sync_tick(&svc, &github, &*pause, clock()).await;
            }
        );
        job!(
            jobs,
            "pr-status",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, github, pause],
            {
                scheduler::pr_status_tick(&svc, &github, &*pause).await;
            }
        );
        job!(
            jobs,
            "commit-meta",
            scheduler::SCHEDULER_INTERVAL_MS,
            true,
            [svc, github, pause],
            {
                scheduler::commit_meta_tick(&svc, &github, &*pause).await;
            }
        );

        if let Some(d) = &self.deps.dispatcher {
            d.start();
        }
        *running = jobs;
    }

    fn abort_loops(&self) {
        for h in self
            .running
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drain(..)
        {
            h.abort();
        }
    }

    /// Stops the loops; the webhook dispatcher stops in the background (its in-flight deliveries are aborted, their
    /// leases expire). Use [`Jobs::shutdown`] when the caller can wait.
    pub fn stop(&self) {
        self.abort_loops();
        if let Some(d) = self.deps.dispatcher.clone() {
            tokio::spawn(async move { d.stop().await });
        }
    }

    /// `stop`, waiting for the dispatcher (the drain).
    pub async fn shutdown(&self) {
        self.abort_loops();
        if let Some(d) = &self.deps.dispatcher {
            d.stop().await;
        }
    }
}

#[cfg(test)]
mod tests;
