//! Port of `services/digest.ts`: the periodic project digest (CONTRACT "Project digest"). `build` reads the report (no
//! writes), `get_settings` / `set_settings` / `clear_settings` keep the project's schedule, `send_now` and `run_due`
//! queue it as a `project.digest` delivery in the webhook outbox (and as mails to the users who opted in). `run_due`
//! follows the recurring-tasks pattern: claim the due row, advance `next_run_at` in the same IMMEDIATE transaction,
//! one catch-up digest after downtime, events published after commit. SQL lives in `awm_db::repo::digest`; the
//! Markdown is `digest_markdown`.
//!
//! API for the callers: [`DigestService::build`] / [`DigestService::build_on`] (the report, also on a caller's
//! connection), [`digest_delivery_data`] (the webhook payload with the rendered Markdown), the recipient data in
//! [`ProjectDigestSettings::recipients`], and [`DigestRunResult`] for the scheduler. Sending itself belongs to the
//! services that already exist: webhooks (`enqueue_digest_in`), mail (`enqueue_digest_in`) and the notification router
//! (`resolve` for the `projectDigest` pseudo-kind). The model prices default to the built-in table
//! ([`DigestConfig::prices`]); the settings-table override of Node's `getModelPrices()` is not ported yet.

use super::activity::{ActivityService, RecordActivityInput};
use super::agent_cost::locale_compare;
use super::changelog::{ChangelogOptions, ChangelogService, note_summary, truncate_summary};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::cron_due::{iso_ms, latest_run_up_to, next_cron_run_iso, parse_ms};
use super::digest_markdown::render_digest_markdown;
use super::mail::{MailService, MailServiceConfig};
use super::notifications::{NotificationActor, NotificationEvent, NotificationsService, Recipient};
use super::orphaned::orphaned_tasks;
use super::review::{ReviewService, ThresholdOverrides};
use super::schedules::{error_text, schedule_retry_delay_ms};
use super::sprints::{SprintsService, days_left_utc};
use super::task_queries::parse_summary;
use super::tips_markdown::flat;
use super::webhooks::WebhooksService;
use crate::errors::AwmError;
use crate::util::now;
use crate::webhooks::envelope::{DigestCounts, DigestDeliveryData};
use awm_db::Tx;
use awm_db::repo::digest as repo;
use awm_db::repo::projects as projects_repo;
use awm_db::repo::webhooks as webhooks_repo;
use awm_db::rows::ProjectDigestsRow;
use awm_db::sqlx::{Connection, SqliteConnection};
use awm_shared::helpers::cron::canonical_time_zone;
use awm_shared::helpers::model_prices::{
    DEFAULT_MODEL_PRICES, EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::helpers::notify::{NotificationChannel, NotifyKind, notify_path};
use awm_shared::model_a::{ActivityType, Effort, Status};
use awm_shared::model_b::{DEFAULT_SCHEDULE_TIMEZONE, SCHEDULE_AUTO_DISABLE_AFTER, SprintState};
use awm_shared::model_d::{
    ChangeMetric, DigestActiveSprint, DigestAgent, DigestBlocked, DigestClosed,
    DigestCompletedSprint, DigestInReview, DigestNotice, DigestNoticeReason, DigestOpened,
    DigestOrphaned, DigestOverdue, DigestQuestion, DigestRecipient, DigestSection, IdName,
    ProjectChanges, ProjectDigest, ProjectDigestSettings, SendDigestInput, ServerEvent,
    ServerEventType, SetProjectDigestInput, WebhookDelivery, changes_limits, digest_limits,
};
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const DAY_MS: i64 = 86_400_000;
const LIST_MAX: usize = digest_limits::LIST_MAX;
const TEXT_MAX: usize = digest_limits::TEXT_MAX;

type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct DigestConfig {
    /// Clock (default now); injectable for tests.
    pub clock: Option<Clock>,
    /// Whether SMTP is configured (CONTRACT "Email"); `None` / false = the digest queues no mails. A configured
    /// `MailServiceConfig::enabled` counts as true.
    pub mail_enabled: Option<bool>,
    /// The price table of the cost line (default `DEFAULT_MODEL_PRICES`).
    pub prices: Option<ModelPrices>,
}

/// `{ since?, until? }` of `build`: date-only bounds are whole UTC days (a date-only `until` is the start of the
/// next day); defaults: until = now, since = until - 7 days.
#[derive(Debug, Clone, Default)]
pub struct DigestWindow {
    pub since: Option<String>,
    pub until: Option<String>,
}

/// Queued to the project's digest webhook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DigestSent {
    pub project_id: String,
    pub webhook_id: String,
    pub delivery_id: String,
}

/// Queued as mails to the users who opted in (`projectDigest` on the `email` channel); one entry per project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DigestMailed {
    pub project_id: String,
    pub delivery_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DigestSkipped {
    pub project_id: String,
    pub reason: String,
}

/// A digest that could not be produced (retried after a backoff, or switched off).
#[derive(Debug, Clone, PartialEq)]
pub struct DigestFailed {
    pub project_id: String,
    pub error: AwmError,
    pub failures: i64,
    pub disabled: bool,
}

/// What one scheduler tick did (`DigestRunResult`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DigestRunResult {
    pub sent: Vec<DigestSent>,
    pub mailed: Vec<DigestMailed>,
    pub skipped: Vec<DigestSkipped>,
    pub failed: Vec<DigestFailed>,
}

#[derive(Clone)]
pub struct DigestService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    changelog: Arc<ChangelogService>,
    webhooks: Arc<WebhooksService>,
    review: Arc<ReviewService>,
    notifications: Arc<NotificationsService>,
    mail: Arc<MailService>,
    clock: Clock,
    mail_enabled: bool,
    prices: ModelPrices,
}

impl Service for DigestService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<DigestConfig>();
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            changelog: svc.get::<ChangelogService>(),
            webhooks: svc.get::<WebhooksService>(),
            review: svc.get::<ReviewService>(),
            notifications: svc.get::<NotificationsService>(),
            mail: svc.get::<MailService>(),
            clock: cfg.clock.clone().unwrap_or_else(|| Arc::new(Utc::now)),
            mail_enabled: cfg.mail_enabled.unwrap_or(false)
                || svc.config::<MailServiceConfig>().enabled,
            prices: cfg
                .prices
                .clone()
                .unwrap_or_else(|| DEFAULT_MODEL_PRICES.clone()),
        }
    }
}

// --- helpers

/// `clip`: whitespace collapsed, truncated to `DIGEST_LIMITS.textMax`; None when empty.
fn clip(text: Option<&str>) -> Option<String> {
    let t = flat(text?);
    (!t.is_empty()).then(|| truncate_summary(&t, TEXT_MAX))
}

/// JS `Date.parse` of the forms the API takes: RFC 3339 or a date-only `YYYY-MM-DD` (UTC midnight).
fn parse_js_date(s: &str) -> Option<i64> {
    parse_ms(s).or_else(|| {
        NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .ok()
            .and_then(|d| d.and_hms_opt(0, 0, 0))
            .map(|d| d.and_utc().timestamp_millis())
    })
}

/// Exclusive upper bound of the window: a date-only `until` is the start of the next UTC day, else the instant.
fn exclusive_until(until: &str) -> Result<String, AwmError> {
    let date_only = until.len() == 10
        && until.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    let ms = if date_only {
        parse_js_date(until).map(|ms| ms + DAY_MS)
    } else {
        parse_ms(until)
    };
    ms.map(iso_ms)
        .ok_or_else(|| AwmError::InvalidInput(format!("Invalid date: {until}")))
}

/// Whole calendar days from `from` to `to` (`YYYY-MM-DD`).
fn days_between(from: &str, to: &str) -> i64 {
    let day = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap_or_default();
    (day(to) - day(from)).num_days()
}

fn round4(n: f64) -> f64 {
    ((n * 10_000.0) + 0.5).floor() / 10_000.0
}

fn status_of(s: &str) -> Result<Status, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|e| AwmError::Internal(format!("bad task status {s:?}: {e}")))
}

fn section<T>(total: i64, items: Vec<T>) -> DigestSection<T> {
    DigestSection {
        total: total as u32,
        items,
    }
}

/// The structured digest's delivery payload: window, headline counts and the Markdown text.
pub fn digest_delivery_data(d: &ProjectDigest) -> DigestDeliveryData {
    let review_total = d
        .review
        .as_ref()
        .and_then(Option::as_ref)
        .map_or(0, |r| i64::from(r.total));
    DigestDeliveryData {
        since: d.since.clone(),
        until: d.until.clone(),
        counts: DigestCounts {
            closed: d.closed.total.into(),
            opened: d.opened.total.into(),
            blocked: d.blocked.total.into(),
            open_questions: d.questions.total.into(),
            orphaned: d.orphaned.total.into(),
            in_review: d.in_review.total.into(),
            overdue: d.overdue.total.into(),
            review_findings: review_total,
        },
        markdown: render_digest_markdown(d),
    }
}

/// A failing digest waits for its backoff (same delays as recurring schedules).
fn backing_off(failures: i64, last_failed_at: Option<&str>, at_ms: i64) -> bool {
    failures > 0
        && last_failed_at.is_some_and(|t| {
            parse_ms(t).map_or(f64::NAN, |t| t as f64) + schedule_retry_delay_ms(failures) as f64
                > at_ms as f64
        })
}

struct Picked {
    task_id: String,
    subtask_id: Option<String>,
    title: String,
    task_title: String,
    agent_name: Option<String>,
    notes: Option<String>,
}

/// What one due project's transaction did (reported after it committed).
#[derive(Default)]
struct Outcome {
    sent: Option<(String, String)>,
    mailed: Option<Vec<String>>,
    skipped: bool,
}

impl DigestService {
    // --- build

    /// The report for the half-open window `[since, until)` (date-only bounds are whole UTC days: a date-only `until`
    /// is the start of the next day; defaults: until = now, since = until - 7 days), so consecutive scheduled windows
    /// never share an instant. Window sections (closed, opened, agents) come from the activity-based history; blocked,
    /// questions, orphaned and overdue are the board's state at `now_ms` (default: the clock). Read-only, one
    /// transaction.
    pub async fn build(
        &self,
        project_id: &str,
        q: &DigestWindow,
        now_ms: Option<i64>,
    ) -> Result<ProjectDigest, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| (self.clock)().timestamp_millis());
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut tx = conn.begin().await?;
        let digest = self.build_on(&mut tx, project_id, q, now_ms).await?;
        tx.commit().await?;
        Ok(digest)
    }

    /// [`DigestService::build`] on the caller's connection (inside its transaction).
    pub async fn build_on(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        q: &DigestWindow,
        now_ms: i64,
    ) -> Result<ProjectDigest, AwmError> {
        let project = projects_repo::get(conn, project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let (range_since, _) = super::changelog::resolve_changelog_range(q.since.as_deref(), None)?;
        let until = match q.until.as_deref().filter(|u| !u.is_empty()) {
            Some(u) => exclusive_until(u)?,
            None => iso_ms(now_ms),
        };
        let since = match range_since {
            Some(s) => s,
            None => iso_ms(
                parse_ms(&until).unwrap_or(now_ms)
                    - i64::from(digest_limits::DEFAULT_DAYS) * DAY_MS,
            ),
        };
        if since > until {
            return Err(AwmError::InvalidInput(
                "since must not be after until".into(),
            ));
        }

        // changelog.build keeps both ends; the digest window excludes `until`.
        let opts = ChangelogOptions {
            since: Some(since.clone()),
            until: Some(until.clone()),
            include_subtasks: false,
            include_archived: Some(true),
        };
        let closed_all: Vec<_> = self
            .changelog
            .build_changelog_on(conn, project_id, &opts, now_ms)
            .await?
            .entries
            .into_iter()
            .filter(|e| e.completed_at < until)
            .collect();
        let closed = DigestSection {
            total: closed_all.len() as u32,
            items: closed_all
                .iter()
                .take(LIST_MAX)
                .map(|e| DigestClosed {
                    task_id: e.task_id.clone(),
                    title: e.title.clone(),
                    completed_at: e.completed_at.clone(),
                    completed_by: e.completed_by.clone(),
                    summary: clip(e.summary.as_deref()),
                    remaining: clip(Some(&e.remaining)).unwrap_or_default(),
                    commits: e.commits.len() as u32,
                })
                .collect(),
        };

        let opened = DigestSection {
            total: repo::opened_total(conn, project_id, &since, &until).await? as u32,
            items: repo::opened_items(conn, project_id, &since, &until, LIST_MAX as i64)
                .await?
                .into_iter()
                .map(|(task_id, title, status, created_at)| {
                    Ok(DigestOpened {
                        task_id,
                        title,
                        status: status_of(&status)?,
                        created_at,
                    })
                })
                .collect::<Result<_, AwmError>>()?,
        };

        let mut status_counts: BTreeMap<Status, u32> = [
            Status::Todo,
            Status::InProgress,
            Status::InReview,
            Status::Done,
            Status::Blocked,
        ]
        .into_iter()
        .map(|s| (s, 0))
        .collect();
        for (status, n) in repo::status_counts(conn, project_id).await? {
            status_counts.insert(status_of(&status)?, n as u32);
        }

        let cost_usd = self.cost_section(conn, project_id, &since, &until).await?;
        let blocked = self.blocked_section(conn, project_id).await?;
        let questions = self.questions_section(conn, project_id).await?;
        let in_review = self.in_review_section(conn, project_id).await?;
        let orphaned = orphaned_section(conn, project_id).await?;
        let overdue = overdue_section(conn, project_id, now_ms).await?;
        let (active_sprint, completed_sprints) =
            sprint_sections(conn, project_id, &since, &until, now_ms).await?;
        let agents = agents_section(conn, project_id, &since, &until, &closed_all).await?;
        // The live board review, only for projects that configured one (CONTRACT "Board review").
        let review = if self.review.has_settings_on(conn, project_id).await? {
            Some(
                self.review
                    .build_on(
                        conn,
                        project_id,
                        ThresholdOverrides::default(),
                        Some(now_ms),
                    )
                    .await?,
            )
        } else {
            None
        };

        Ok(ProjectDigest {
            project: IdName {
                id: project.id,
                name: project.name,
            },
            since,
            until,
            generated_at: iso_ms(now_ms),
            cost_usd: Some(cost_usd),
            status_counts,
            closed,
            opened,
            blocked,
            questions,
            in_review,
            orphaned,
            overdue,
            active_sprint,
            completed_sprints,
            agents,
            review: Some(review),
        })
    }

    /// USD of the live subtask effort measured in `[since, until)` (4 decimals); None when none is priced.
    async fn cost_section(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        since: &str,
        until: &str,
    ) -> Result<Option<f64>, AwmError> {
        let (mut total, mut priced) = (0.0, 0);
        for raw in repo::effort_rows(conn, project_id).await? {
            let Ok(effort) = serde_json::from_str::<Effort>(&raw) else {
                continue;
            };
            if effort.measured_at.as_str() < since || effort.measured_at.as_str() >= until {
                continue;
            }
            let i = &effort.input;
            let Some((_, price)) = price_for_model(&self.prices, i.model.as_deref()) else {
                continue;
            };
            let tokens = |n: Option<i64>| n.map(|n| n.max(0) as u64);
            total += effort_cost_usd(
                EffortTokens {
                    input_tokens: tokens(i.input_tokens),
                    output_tokens: tokens(i.output_tokens),
                    cache_read_tokens: tokens(i.cache_read_tokens),
                },
                &price,
            );
            priced += 1;
        }
        Ok((priced > 0).then(|| round4(total)))
    }

    async fn blocked_section(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<DigestSection<DigestBlocked>, AwmError> {
        let total = repo::blocked_tasks_total(conn, project_id).await?
            + repo::blocked_steps_total(conn, project_id).await?;
        // At most listMax of each kind are read; blocked tasks come first, then steps.
        let mut picked: Vec<Picked> = repo::blocked_tasks(conn, project_id, LIST_MAX as i64)
            .await?
            .into_iter()
            .map(|(id, title, notes, agent_name)| Picked {
                task_id: id,
                subtask_id: None,
                task_title: title.clone(),
                title,
                agent_name,
                notes,
            })
            .collect();
        picked.extend(
            repo::blocked_steps(conn, project_id, LIST_MAX as i64)
                .await?
                .into_iter()
                .map(
                    |(id, task_id, title, notes, task_title, agent_name)| Picked {
                        task_id,
                        subtask_id: Some(id),
                        title,
                        task_title,
                        agent_name,
                        notes,
                    },
                ),
        );
        picked.truncate(LIST_MAX);
        let mut items = Vec::with_capacity(picked.len());
        for p in picked {
            // Reason = the newest note on the blocked target (note entries, else the legacy notes scratchpad).
            let newest = match &p.subtask_id {
                Some(s) => repo::newest_step_note(conn, s).await?,
                None => repo::newest_task_note(conn, &p.task_id).await?,
            };
            items.push(DigestBlocked {
                task_id: p.task_id,
                subtask_id: p.subtask_id,
                title: p.title,
                task_title: p.task_title,
                reason: clip(note_summary(newest.as_deref(), p.notes.as_deref()).as_deref()),
                agent_name: p.agent_name,
            });
        }
        Ok(section(total, items))
    }

    async fn questions_section(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<DigestSection<DigestQuestion>, AwmError> {
        let total = repo::open_questions_total(conn, project_id).await?;
        let items = repo::open_questions(conn, project_id, LIST_MAX as i64)
            .await?
            .into_iter()
            .map(
                |(question_id, task_id, task_title, question, asked_by, asked_at)| DigestQuestion {
                    question_id,
                    task_id,
                    task_title,
                    question: clip(Some(&question)).unwrap_or_default(),
                    asked_by,
                    asked_at,
                },
            )
            .collect();
        Ok(section(total, items))
    }

    /// Tasks in review now (CONTRACT "Review gate"), longest waiting first.
    async fn in_review_section(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<DigestSection<DigestInReview>, AwmError> {
        let total = repo::in_review_total(conn, project_id).await?;
        let items = repo::in_review(conn, project_id, LIST_MAX as i64)
            .await?
            .into_iter()
            .map(
                |(task_id, title, agent_name, summary, updated_at, waiting_since)| DigestInReview {
                    task_id,
                    title,
                    agent_name,
                    summary: clip(
                        parse_summary(summary.as_deref())
                            .as_ref()
                            .map(|s| s.changed.as_str()),
                    ),
                    updated_at,
                    waiting_since,
                },
            )
            .collect();
        Ok(section(total, items))
    }

    // --- settings

    /// The schedule as the API shows it: the webhook's name and who receives the digest (the webhook, then the users
    /// the mailer would reach: no address / deactivated users are left out, like `mail.enqueueDigest` does).
    async fn to_settings(
        &self,
        conn: &mut SqliteConnection,
        row: ProjectDigestsRow,
    ) -> Result<ProjectDigestSettings, AwmError> {
        let webhook_name = repo::webhook_info(conn, &row.webhook_id)
            .await?
            .map_or_else(|| row.webhook_id.clone(), |(name, _)| name);
        let mailed = self.mail_recipients(conn, &row.project_id).await?;
        let reachable: HashSet<String> = if mailed.is_empty() {
            HashSet::new()
        } else {
            let ids = Value::from(mailed.iter().map(|r| r.user_id.clone()).collect::<Vec<_>>());
            repo::reachable_users(conn, &ids.to_string())
                .await?
                .into_iter()
                .collect()
        };
        let mut recipients = vec![DigestRecipient::Webhook {
            id: row.webhook_id.clone(),
            name: webhook_name.clone(),
        }];
        recipients.extend(
            mailed
                .into_iter()
                .filter(|r| reachable.contains(&r.user_id))
                .map(|r| DigestRecipient::User {
                    id: r.user_id,
                    name: r.user_name,
                }),
        );
        Ok(ProjectDigestSettings {
            project_id: row.project_id,
            cron: row.cron,
            timezone: row.timezone,
            webhook_id: row.webhook_id,
            webhook_name,
            last_run_at: row.last_run_at,
            next_run_at: row.next_run_at,
            consecutive_failures: row.consecutive_failures as u32,
            last_error: row.last_error,
            last_failed_at: row.last_failed_at,
            recipients: Some(recipients),
            created_at: row.created_at,
            updated_at: row.updated_at,
        })
    }

    async fn must_have_project(
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<IdName, AwmError> {
        projects_repo::get(conn, project_id)
            .await?
            .map(|p| IdName {
                id: p.id,
                name: p.name,
            })
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))
    }

    /// The webhook, which must belong to `project_id` (NotFound / InvalidInput otherwise).
    async fn must_own_webhook(
        conn: &mut SqliteConnection,
        project_id: &str,
        webhook_id: &str,
    ) -> Result<(), AwmError> {
        let hook = webhooks_repo::get(conn, webhook_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook", webhook_id, None))?;
        if hook.project_id != project_id {
            return Err(AwmError::InvalidInput(
                "The webhook belongs to another project".into(),
            ));
        }
        Ok(())
    }

    /// NotFound for an unknown project; None = no digest schedule (disabled).
    pub async fn get_settings(
        &self,
        project_id: &str,
    ) -> Result<Option<ProjectDigestSettings>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Self::must_have_project(&mut conn, project_id).await?;
        match repo::get_row(&mut conn, project_id).await? {
            Some(row) => Ok(Some(self.to_settings(&mut conn, row).await?)),
            None => Ok(None),
        }
    }

    /// The "turned off because its webhook was deleted" notice, until dismissed or the schedule is saved; None = none.
    pub async fn get_notice(&self, project_id: &str) -> Result<Option<DigestNotice>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Self::must_have_project(&mut conn, project_id).await?;
        Ok(repo::get_notice(&mut conn, project_id)
            .await?
            .map(|r| DigestNotice {
                reason: DigestNoticeReason::WebhookDeleted,
                webhook_name: r.webhook_name,
                created_at: r.created_at,
            }))
    }

    /// Dismisses the notice (none = no-op).
    pub async fn dismiss_notice(&self, project_id: &str) -> Result<(), AwmError> {
        let project_id = project_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx.conn(), &project_id).await?;
                    if repo::delete_notice(tx.conn(), &project_id).await? > 0 {
                        emit_project(tx, &project_id);
                    }
                    Ok(())
                })
            })
            .await
    }

    async fn record_digest_updated(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let mut payload = Map::new();
        payload.insert("changed".into(), json!(["digest"]));
        let mut rec = RecordActivityInput::new(project_id, ActivityType::ProjectUpdated, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        Ok(())
    }

    /// Creates or replaces the schedule. The webhook must belong to the project (InvalidInput). A new schedule starts
    /// its first window now (`last_run_at`); changing an existing one keeps the window. An identical call is a no-op;
    /// a change records `project.updated {changed: ['digest']}`.
    pub async fn set_settings(
        &self,
        project_id: &str,
        input: &SetProjectDigestInput,
        actor: &Actor,
    ) -> Result<ProjectDigestSettings, AwmError> {
        let (this, project_id, input, actor) = (
            self.clone(),
            project_id.to_string(),
            input.clone(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx.conn(), &project_id).await?;
                    Self::must_own_webhook(tx.conn(), &project_id, &input.webhook_id).await?;
                    repo::delete_notice(tx.conn(), &project_id).await?;
                    let cur = repo::get_row(tx.conn(), &project_id).await?;
                    let timezone = canonical_time_zone(
                        input
                            .timezone
                            .as_deref()
                            .or(cur.as_ref().map(|c| c.timezone.as_str()))
                            .unwrap_or(DEFAULT_SCHEDULE_TIMEZONE),
                    );
                    let at = (this.clock)();
                    let stuck = cur
                        .as_ref()
                        .is_some_and(|c| c.consecutive_failures > 0 || c.next_run_at.is_none());
                    if let Some(c) = &cur
                        && !stuck
                        && c.cron == input.cron
                        && c.timezone == timezone
                        && c.webhook_id == input.webhook_id
                    {
                        return this.to_settings(tx.conn(), c.clone()).await;
                    }
                    let ts = now();
                    let next_run_at =
                        next_cron_run_iso(&input.cron, at.timestamp_millis(), &timezone)?;
                    let row = repo::upsert(
                        tx.conn(),
                        &project_id,
                        &input.cron,
                        &timezone,
                        &input.webhook_id,
                        &iso_ms(at.timestamp_millis()),
                        next_run_at.as_deref(),
                        &ts,
                    )
                    .await?;
                    this.record_digest_updated(tx, &project_id, &actor).await?;
                    emit_project(tx, &project_id);
                    this.to_settings(tx.conn(), row).await
                })
            })
            .await
    }

    /// Disables the digest (no row = no-op).
    pub async fn clear_settings(&self, project_id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, project_id, actor) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx.conn(), &project_id).await?;
                    if repo::delete_row(tx.conn(), &project_id).await? == 0 {
                        return Ok(());
                    }
                    this.record_digest_updated(tx, &project_id, &actor).await?;
                    emit_project(tx, &project_id);
                    Ok(())
                })
            })
            .await
    }

    // --- delivery

    /// Users who get the digest by email: the router's recipients of the `projectDigest` pseudo-kind (their settings,
    /// project overrides, mute and project access) with `email` among their channels. None while SMTP is off.
    pub async fn mail_recipients(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<Recipient>, AwmError> {
        if !self.mail_enabled {
            return Ok(Vec::new());
        }
        let project = Self::must_have_project(conn, project_id).await?;
        let event = NotificationEvent {
            kind: NotifyKind::ProjectDigest,
            project_id: project_id.to_string(),
            task_id: None,
            subtask_id: None,
            activity_id: None,
            actor: NotificationActor::default(),
            direct_user_ids: Vec::new(),
            title: format!("Project digest: {}", project.name),
            body: String::new(),
            url: notify_path(project_id, None),
            tag: format!("awm-digest-{project_id}"),
            status: None,
        };
        Ok(self
            .notifications
            .resolve(conn, &event)
            .await?
            .into_iter()
            .filter(|r| r.channels.contains(&NotificationChannel::Email))
            .collect())
    }

    /// Queues the built digest for each user (inside the caller's transaction); the ids of the rows written.
    async fn enqueue_mails(
        &self,
        tx: &mut Tx<ServerEvent>,
        user_ids: &[String],
        project_id: &str,
        digest: &ProjectDigest,
    ) -> Result<Vec<String>, AwmError> {
        let mut ids = Vec::new();
        for user_id in user_ids {
            if let Some(row) = self
                .mail
                .enqueue_digest_in(tx, user_id, project_id, digest)
                .await?
            {
                ids.push(row.id);
            }
        }
        Ok(ids)
    }

    /// "Send now": builds the report for the window and queues a `project.digest` delivery to the webhook (default:
    /// the configured one; Conflict when there is none or the webhook is disabled). Unless `email: false`, the same
    /// report is also mailed to the users who opted in (`projectDigest` on `email`; only with SMTP on). Does not touch
    /// the schedule.
    pub async fn send_now(
        &self,
        project_id: &str,
        input: &SendDigestInput,
    ) -> Result<WebhookDelivery, AwmError> {
        let (this, project_id, input) = (self.clone(), project_id.to_string(), input.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx.conn(), &project_id).await?;
                    let webhook_id = match input.webhook_id.clone() {
                        Some(w) => Some(w),
                        None => repo::get_row(tx.conn(), &project_id)
                            .await?
                            .map(|r| r.webhook_id),
                    }
                    .filter(|w| !w.is_empty())
                    .ok_or_else(|| {
                        AwmError::Conflict(
                            "No digest webhook configured; pass webhookId or set the digest schedule first"
                                .into(),
                        )
                    })?;
                    Self::must_own_webhook(tx.conn(), &project_id, &webhook_id).await?;
                    let window = DigestWindow {
                        since: input.since.clone(),
                        until: input.until.clone(),
                    };
                    let now_ms = (this.clock)().timestamp_millis();
                    let digest = this.build_on(tx.conn(), &project_id, &window, now_ms).await?;
                    let delivery = this
                        .webhooks
                        .enqueue_digest_in(tx, &webhook_id, &digest_delivery_data(&digest))
                        .await?;
                    if input.email != Some(false) {
                        let to: Vec<String> = this
                            .mail_recipients(tx.conn(), &project_id)
                            .await?
                            .into_iter()
                            .map(|r| r.user_id)
                            .collect();
                        this.enqueue_mails(tx, &to, &project_id, &digest).await?;
                    }
                    Ok(delivery)
                })
            })
            .await
    }

    /// Bookkeeping of a failed scheduled digest (its own transaction, after the run's was rolled back): counts the
    /// failure and, at `SCHEDULE_AUTO_DISABLE_AFTER` in a row, switches the schedule off (`next_run_at` None; the
    /// settings stay, saving them again re-enables) with activity `digest.disabled {failures, error}`. Never fails.
    async fn record_failure(
        &self,
        project_id: &str,
        at: DateTime<Utc>,
        error: &AwmError,
    ) -> (i64, bool) {
        let (this, project_id, last_error) =
            (self.clone(), project_id.to_string(), error_text(error));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(cur) = repo::get_row(tx.conn(), &project_id).await? else {
                        return Ok((0, false));
                    };
                    let failures = cur.consecutive_failures + 1;
                    let disabled =
                        cur.next_run_at.is_some() && failures >= SCHEDULE_AUTO_DISABLE_AFTER;
                    repo::record_failure(
                        tx.conn(),
                        &project_id,
                        failures,
                        &last_error,
                        &iso_ms(at.timestamp_millis()),
                        disabled,
                        &now(),
                    )
                    .await?;
                    if disabled {
                        let mut payload = Map::new();
                        payload.insert("failures".into(), json!(failures));
                        payload.insert("error".into(), json!(last_error));
                        let rec = RecordActivityInput::new(
                            project_id.clone(),
                            ActivityType::DigestDisabled,
                            payload,
                        );
                        this.activity.record(tx, rec, Default::default()).await?;
                    }
                    emit_project(tx, &project_id);
                    Ok::<_, AwmError>((failures, disabled))
                })
            })
            .await
            .unwrap_or((0, false))
    }

    /// Scheduler job: for every project whose `next_run_at` has passed, queues one digest (after downtime one
    /// catch-up, not one per missed run) covering `last_run_at` to the due run, then moves `next_run_at` past `at` in
    /// the same transaction. The same report is mailed to the users who opted in (`projectDigest` on `email`, SMTP
    /// on). A disabled webhook gets nothing; the run counts as skipped only when no mail went out either (the schedule
    /// still advances). A failure is reported, rolled back and retried after a backoff (1 min doubling to 1 h; the
    /// 10th in a row switches the digest off); the other projects still run. `at` defaults to the clock.
    pub async fn run_due(&self, at: Option<DateTime<Utc>>) -> Result<DigestRunResult, AwmError> {
        let at = at.unwrap_or_else(|| (self.clock)());
        let at_ms = at.timestamp_millis();
        let iso_at = iso_ms(at_ms);
        let due: Vec<String> = {
            let mut conn = self.ctx.db.pool().acquire().await?;
            repo::due(&mut conn, &iso_at)
                .await?
                .into_iter()
                .filter(|(_, failures, failed_at)| {
                    !backing_off(*failures, failed_at.as_deref(), at_ms)
                })
                .map(|(id, ..)| id)
                .collect()
        };
        let mut result = DigestRunResult::default();
        for project_id in due {
            let (this, pid, iso_now) = (self.clone(), project_id.clone(), iso_at.clone());
            let done = self
                .ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        // Re-read in the write transaction: another process may have run or removed it meanwhile.
                        let Some(cur) = repo::get_row(tx.conn(), &pid).await? else {
                            return Ok(None);
                        };
                        let Some(next_run_at) = cur.next_run_at.clone() else {
                            return Ok(None);
                        };
                        if next_run_at.as_str() > iso_now.as_str()
                            || backing_off(
                                cur.consecutive_failures,
                                cur.last_failed_at.as_deref(),
                                at_ms,
                            )
                        {
                            return Ok(None);
                        }
                        let date_ms =
                            latest_run_up_to(&cur.cron, &cur.timezone, &next_run_at, at_ms);
                        let date_iso = iso_ms(date_ms);
                        let Some((_, hook_enabled)) =
                            repo::webhook_info(tx.conn(), &cur.webhook_id).await?
                        else {
                            return Err(AwmError::not_found("Webhook", &cur.webhook_id, None));
                        };
                        let mail_to: Vec<String> = this
                            .mail_recipients(tx.conn(), &pid)
                            .await?
                            .into_iter()
                            .map(|r| r.user_id)
                            .collect();
                        let mut out = Outcome::default();
                        if hook_enabled || !mail_to.is_empty() {
                            let since = if cur.last_run_at < date_iso {
                                cur.last_run_at.clone()
                            } else {
                                iso_ms(date_ms - i64::from(digest_limits::DEFAULT_DAYS) * DAY_MS)
                            };
                            // One build for both deliveries.
                            let window = DigestWindow {
                                since: Some(since),
                                until: Some(date_iso.clone()),
                            };
                            let digest = this.build_on(tx.conn(), &pid, &window, at_ms).await?;
                            if hook_enabled {
                                let delivery = this
                                    .webhooks
                                    .enqueue_digest_in(
                                        tx,
                                        &cur.webhook_id,
                                        &digest_delivery_data(&digest),
                                    )
                                    .await?;
                                out.sent = Some((cur.webhook_id.clone(), delivery.id));
                            }
                            let ids = this.enqueue_mails(tx, &mail_to, &pid, &digest).await?;
                            if !ids.is_empty() {
                                out.mailed = Some(ids);
                            } else if !hook_enabled {
                                out.skipped = true;
                            }
                        } else {
                            out.skipped = true;
                        }
                        let next = next_cron_run_iso(&cur.cron, at_ms, &cur.timezone)?;
                        repo::advance(tx.conn(), &pid, &date_iso, next.as_deref(), &now()).await?;
                        emit_project(tx, &pid);
                        Ok::<_, AwmError>(Some(out))
                    })
                })
                .await;
            match done {
                Ok(Some(out)) => {
                    if let Some((webhook_id, delivery_id)) = out.sent {
                        result.sent.push(DigestSent {
                            project_id: project_id.clone(),
                            webhook_id,
                            delivery_id,
                        });
                    }
                    if let Some(delivery_ids) = out.mailed {
                        result.mailed.push(DigestMailed {
                            project_id: project_id.clone(),
                            delivery_ids,
                        });
                    }
                    if out.skipped {
                        result.skipped.push(DigestSkipped {
                            project_id,
                            reason: "webhook disabled".into(),
                        });
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    // The transaction rolled back: nothing of this attempt was reported.
                    let (failures, disabled) = self.record_failure(&project_id, at, &error).await;
                    result.failed.push(DigestFailed {
                        project_id,
                        error,
                        failures,
                        disabled,
                    });
                }
            }
        }
        Ok(result)
    }

    // --- changes

    /// What changed since `since` (default 24 h ago; InvalidInput when in the future or over
    /// `CHANGES_LIMITS.maxDays` back), from the same digest `build` for `[since, now)` and for the previous window of
    /// the same length. Done tasks and cost are windowed (previous = the older window); blocked, in review and
    /// orphaned are the board's state now, so their `previous` is None.
    pub async fn changes(
        &self,
        project_id: &str,
        since: Option<&str>,
        now_ms: Option<i64>,
    ) -> Result<ProjectChanges, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| (self.clock)().timestamp_millis());
        let until = iso_ms(now_ms);
        let since_ms = match since.filter(|s| !s.is_empty()) {
            Some(s) => parse_js_date(s)
                .ok_or_else(|| AwmError::InvalidInput("since is not a valid date".into()))?,
            None => now_ms - i64::from(changes_limits::DEFAULT_HOURS) * 3_600_000,
        };
        if since_ms > now_ms {
            return Err(AwmError::InvalidInput(
                "since must not be in the future".into(),
            ));
        }
        if since_ms < now_ms - i64::from(changes_limits::MAX_DAYS) * DAY_MS {
            return Err(AwmError::InvalidInput(format!(
                "since must be at most {} days back",
                changes_limits::MAX_DAYS
            )));
        }
        let since = iso_ms(since_ms);
        let previous_since = iso_ms(since_ms - (now_ms - since_ms));
        let window = |s: &str, u: &str| DigestWindow {
            since: Some(s.to_string()),
            until: Some(u.to_string()),
        };
        let current = self
            .build(project_id, &window(&since, &until), Some(now_ms))
            .await?;
        let previous = self
            .build(project_id, &window(&previous_since, &since), Some(now_ms))
            .await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let asked_now = repo::questions_asked_in(&mut conn, project_id, &since, &until).await?;
        let asked_before =
            repo::questions_asked_in(&mut conn, project_id, &previous_since, &since).await?;
        let metric = |current: u32, previous: Option<u32>| ChangeMetric {
            current: current.into(),
            previous: previous.map(f64::from),
        };
        let cost = |d: &ProjectDigest| d.cost_usd.flatten().unwrap_or(0.0);
        Ok(ProjectChanges {
            project_id: project_id.to_string(),
            since,
            until,
            previous_since,
            done: metric(current.closed.total, Some(previous.closed.total)),
            new_questions: ChangeMetric {
                current: asked_now as f64,
                previous: Some(asked_before as f64),
            },
            blocked: metric(current.blocked.total, None),
            in_review: metric(current.in_review.total, None),
            orphaned: metric(current.orphaned.total, None),
            cost_usd: ChangeMetric {
                current: cost(&current),
                previous: Some(cost(&previous)),
            },
        })
    }
}

fn emit_project(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(
        ServerEventType::ProjectChanged,
        project_id,
    ));
}

async fn orphaned_section(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<DigestSection<DigestOrphaned>, AwmError> {
    let o = orphaned_tasks(conn, project_id, LIST_MAX as i64).await?;
    Ok(section(
        o.total,
        o.items
            .into_iter()
            .map(|t| DigestOrphaned {
                task_id: t.task_id,
                title: t.title,
                agent_name: t.agent_name,
                stale_since: t.stale_since,
            })
            .collect(),
    ))
}

async fn overdue_section(
    conn: &mut SqliteConnection,
    project_id: &str,
    now_ms: i64,
) -> Result<DigestSection<DigestOverdue>, AwmError> {
    let today = iso_ms(now_ms)[..10].to_string();
    let total = repo::overdue_total(conn, project_id, &today).await?;
    let items = repo::overdue(conn, project_id, &today, LIST_MAX as i64)
        .await?
        .into_iter()
        .map(|(task_id, title, due_date, agent_name)| DigestOverdue {
            days_overdue: days_between(&due_date, &today).max(0) as u32,
            task_id,
            title,
            due_date,
            agent_name,
        })
        .collect();
    Ok(section(total, items))
}

/// Active sprint now and the sprints completed in `[since, until)` (CONTRACT "Project digest").
async fn sprint_sections(
    conn: &mut SqliteConnection,
    project_id: &str,
    since: &str,
    until: &str,
    now_ms: i64,
) -> Result<
    (
        Option<DigestActiveSprint>,
        DigestSection<DigestCompletedSprint>,
    ),
    AwmError,
> {
    let all = SprintsService::list_on(conn, project_id).await?;
    let active = all
        .iter()
        .find(|s| s.sprint.state == SprintState::Active)
        .map(|s| DigestActiveSprint {
            name: s.sprint.name.clone(),
            start_date: s.sprint.start_date.clone(),
            end_date: s.sprint.end_date.clone(),
            days_left: days_left_utc(&s.sprint.end_date, now_ms) as u32,
            stats: s.stats.clone(),
        });
    // `list` orders completed sprints newest first.
    let done: Vec<DigestCompletedSprint> = all
        .iter()
        .filter(|s| s.sprint.state == SprintState::Completed)
        .filter_map(|s| {
            let at = s.sprint.completed_at.as_deref()?;
            (at >= since && at < until)
                .then(|| {
                    s.completed_stats
                        .clone()
                        .map(|stats| DigestCompletedSprint {
                            name: s.sprint.name.clone(),
                            completed_at: at.to_string(),
                            stats,
                        })
                })
                .flatten()
        })
        .collect();
    let total = done.len() as u32;
    Ok((
        active,
        DigestSection {
            total,
            items: done.into_iter().take(LIST_MAX).collect(),
        },
    ))
}

async fn agents_section(
    conn: &mut SqliteConnection,
    project_id: &str,
    since: &str,
    until: &str,
    closed: &[awm_shared::model_c::ChangelogEntry],
) -> Result<DigestSection<DigestAgent>, AwmError> {
    let mut commits: HashMap<String, u32> = HashMap::new();
    for (agent_id, payload) in repo::link_payloads(conn, project_id, since, until).await? {
        let added = serde_json::from_str::<Value>(&payload)
            .ok()
            .and_then(|p| p.get("added")?.get("commits")?.as_array().map(Vec::len));
        if let Some(n) = added {
            *commits.entry(agent_id).or_default() += n as u32;
        }
    }
    // Insertion-ordered: the name list of the lookup below follows it.
    let mut closed_by: Vec<(String, u32)> = Vec::new();
    for name in closed
        .iter()
        .filter_map(|c| c.completed_by.as_deref())
        .filter(|n| !n.is_empty())
    {
        match closed_by.iter_mut().find(|(n, _)| n == name) {
            Some((_, c)) => *c += 1,
            None => closed_by.push((name.to_string(), 1)),
        }
    }
    let closed_of = |name: &str| {
        closed_by
            .iter()
            .find(|(n, _)| n == name)
            .map_or(0, |(_, c)| *c)
    };
    let active: Vec<DigestAgent> = repo::agent_activity(conn, project_id, since, until)
        .await?
        .into_iter()
        .map(|(agent_id, name, changes)| DigestAgent {
            tasks_closed: closed_of(name.as_deref().unwrap_or("")),
            commits: commits.get(&agent_id).copied().unwrap_or(0),
            name: name.unwrap_or_else(|| agent_id.clone()),
            agent_id,
            changes: changes as u32,
        })
        .collect();
    // Credited without activity in the window (review gate: submitted before it, approved by the human inside it).
    let seen: HashSet<&str> = active.iter().map(|a| a.name.as_str()).collect();
    let idle: Vec<&str> = closed_by
        .iter()
        .map(|(n, _)| n.as_str())
        .filter(|n| !seen.contains(n))
        .collect();
    let credited: Vec<DigestAgent> = if idle.is_empty() {
        Vec::new()
    } else {
        repo::agents_named(conn, project_id, &json!(idle).to_string())
            .await?
            .into_iter()
            .map(|(agent_id, name)| DigestAgent {
                tasks_closed: closed_of(&name),
                agent_id,
                name,
                changes: 0,
                commits: 0,
            })
            .collect()
    };
    let mut all: Vec<DigestAgent> = active.into_iter().chain(credited).collect();
    all.sort_by(|a, b| {
        b.changes
            .cmp(&a.changes)
            .then_with(|| locale_compare(&a.name, &b.name))
    });
    let total = all.len() as u32;
    all.truncate(LIST_MAX);
    Ok(DigestSection { total, items: all })
}

#[cfg(test)]
mod tests;
