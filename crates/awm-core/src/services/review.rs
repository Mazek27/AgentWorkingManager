//! Port of `services/review.ts`: the board review (CONTRACT "Board review"). `build` runs deterministic heuristics over
//! a project's board (read-only); `get_settings` / `set_settings` / `clear_settings` keep its thresholds and own
//! schedule; `run_now` and the scheduler's `run_due` store the result, record `review.run` and post one project message
//! (sender "AWM") when there are findings. The server never changes tasks for a review: commenting and proposing is the
//! `awm:board-review` agent's job. SQL lives in `awm_db::repo::review`.
//!
//! API for the digest port: [`ReviewService::build`] / [`ReviewService::build_on`] (the same on a caller's connection
//! or transaction, without the pool) and [`ReviewService::has_settings`] / [`ReviewService::has_settings_on`]; the Markdown
//! helpers are in `review_markdown`.
//!
//! STAND-IN: `messages.post({.., }, undefined, {systemName})` (it has no in-transaction form) is `post_in`;
//! `cron_due::next_cron_run_iso` and `schedules::schedule_retry_delay_ms` are the ported services.

use super::activity::{ActivityService, RecordActivityInput};
use super::changelog::truncate_summary;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::cron_due::next_cron_run_iso;
use super::orphaned::orphaned_tasks;
use super::review_heuristics::{DuplicateItem, find_duplicates};
use super::review_markdown::{REVIEW_FINDING_KINDS, kind_str, review_counts_text};
use super::schedules::schedule_retry_delay_ms;
use super::tips_markdown::{flat, is_js_space};
use crate::errors::AwmError;
use crate::util::{iso, new_id, now};
use crate::webhooks::js::clip as js_clip;
use awm_db::Tx;
use awm_db::repo::projects as projects_repo;
use awm_db::repo::review as repo;
use awm_db::rows::{MessagesRow, ProjectReviewsRow};
use awm_db::sqlx::{Connection, SqliteConnection};
use awm_shared::helpers::cron::canonical_time_zone;
use awm_shared::helpers::task_key::format_task_key;
use awm_shared::model_a::{
    ActivityType, MESSAGE_RETENTION_MAX_AGE_DAYS, MESSAGE_RETENTION_MAX_PER_PROJECT,
};
use awm_shared::model_b::{DEFAULT_SCHEDULE_TIMEZONE, SCHEDULE_AUTO_DISABLE_AFTER};
use awm_shared::model_d::{
    DEFAULT_REVIEW_CRON, DEFAULT_UNASSIGN_DAYS, IdName, ReviewFinding, ReviewFindingKind,
    ReviewFindings, ReviewReport, ReviewSettings, ReviewThresholds, RunReviewResult, ServerEvent,
    ServerEventType, SetReviewSettingsInput, review_limits,
};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Sender name of the review's project messages (the server itself, neither an agent nor a user).
pub const REVIEW_MESSAGE_SENDER: &str = "AWM";

const DAY_MS: i64 = 86_400_000;
const LAST_ERROR_MAX: usize = 500;
const LIST_MAX: usize = review_limits::LIST_MAX;
const TEXT_MAX: usize = review_limits::TEXT_MAX;
const MAX_TASKS: usize = review_limits::MAX_TASKS;

type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct ReviewConfig {
    /// Clock (default now); injectable for tests.
    pub clock: Option<Clock>,
}

/// `Partial<ReviewThresholds>`: the thresholds a `build` overrides (None = the stored one, else the default).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ThresholdOverrides {
    pub stale_days: Option<u32>,
    pub question_days: Option<u32>,
    pub min_steps: Option<u32>,
    pub duplicate_threshold: Option<f64>,
}

/// A review the scheduler ran.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RanReview {
    pub project_id: String,
    pub total: u32,
    pub message_id: Option<String>,
}

/// A scheduled review that failed (retried after a backoff, or switched off).
#[derive(Debug, Clone, PartialEq)]
pub struct FailedReview {
    pub project_id: String,
    pub error: AwmError,
    pub failures: i64,
    pub disabled: bool,
}

/// What one scheduler tick did (`ReviewRunResult`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReviewRunResult {
    pub ran: Vec<RanReview>,
    pub failed: Vec<FailedReview>,
}

/// STAND-IN (messages): `messages.post({projectId, text}, undefined, {systemName: 'AWM'})` inside the caller's
/// transaction (`MessagesService::post` opens its own); returns the message id.
async fn post_in(
    tx: &mut Tx<ServerEvent>,
    activity: &ActivityService,
    project_id: &str,
    text: &str,
) -> Result<String, AwmError> {
    let row = awm_db::repo::messages::insert(
        tx.conn(),
        &MessagesRow {
            seq: 0,
            id: new_id(),
            project_id: project_id.to_string(),
            from_agent_id: None,
            from_name: Some(REVIEW_MESSAGE_SENDER.to_string()),
            to_agent_id: None,
            to_name: None,
            text: text.to_string(),
            created_at: now(),
            from_user_id: None,
        },
    )
    .await?;
    let cutoff = iso(DateTime::from_timestamp_millis(
        Utc::now().timestamp_millis() - MESSAGE_RETENTION_MAX_AGE_DAYS * DAY_MS,
    )
    .unwrap_or_default());
    awm_db::repo::messages::delete_older(tx.conn(), project_id, &cutoff).await?;
    awm_db::repo::messages::delete_beyond_newest(
        tx.conn(),
        project_id,
        MESSAGE_RETENTION_MAX_PER_PROJECT,
    )
    .await?;
    let mut payload = Map::new();
    payload.insert("messageId".into(), json!(row.id));
    payload.insert("toAgentId".into(), json!(row.to_agent_id));
    payload.insert("toName".into(), json!(row.to_name));
    payload.insert("text".into(), json!(js_clip(&row.text, 200)));
    activity
        .record(
            tx,
            RecordActivityInput::new(project_id, ActivityType::MessagePosted, payload),
            Default::default(),
        )
        .await?;
    tx.emit(ServerEvent::new(
        ServerEventType::MessageChanged,
        project_id,
    ));
    Ok(row.id)
}

// --- helpers

/// The text stored in `last_error`: the message, capped.
fn error_text(error: &AwmError) -> String {
    let text = match error {
        AwmError::Internal(m) => m.as_str(),
        e => e.message(),
    };
    js_clip(if text.is_empty() { "Error" } else { text }, LAST_ERROR_MAX)
}

fn clip(text: &str) -> String {
    truncate_summary(&flat(text), TEXT_MAX)
}

/// `Math.max(0, Math.floor((nowMs - Date.parse(iso)) / DAY_MS))`.
fn age_days(at: &str, now_ms: i64) -> u32 {
    let then = DateTime::parse_from_rfc3339(at).map_or(now_ms, |t| t.timestamp_millis());
    (now_ms - then).div_euclid(DAY_MS).max(0) as u32
}

fn plural(n: i64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn iso_ms(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

fn finding(
    kind: ReviewFindingKind,
    task_id: Option<String>,
    title: String,
    detail: String,
) -> ReviewFinding {
    ReviewFinding {
        kind,
        task_id,
        task_key: None,
        milestone_id: None,
        title,
        detail,
        age_days: None,
        other_task_id: None,
        other_title: None,
        score: None,
    }
}

fn thresholds_of(row: Option<&ProjectReviewsRow>) -> ReviewThresholds {
    row.map_or_else(ReviewThresholds::default, |r| ReviewThresholds {
        stale_days: r.stale_days as u32,
        question_days: r.question_days as u32,
        min_steps: r.min_steps as u32,
        duplicate_threshold: r.duplicate_threshold,
    })
}

fn to_settings(
    project_id: &str,
    row: Option<&ProjectReviewsRow>,
) -> Result<ReviewSettings, AwmError> {
    let Some(r) = row else {
        let d = ReviewThresholds::default();
        return Ok(ReviewSettings {
            project_id: project_id.to_string(),
            enabled: false,
            cron: DEFAULT_REVIEW_CRON.to_string(),
            timezone: DEFAULT_SCHEDULE_TIMEZONE.to_string(),
            stale_days: d.stale_days.into(),
            question_days: d.question_days.into(),
            min_steps: d.min_steps.into(),
            duplicate_threshold: d.duplicate_threshold,
            unassign_days: DEFAULT_UNASSIGN_DAYS.into(),
            allow_proposals: false,
            post_message: true,
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            consecutive_failures: 0,
            last_error: None,
            last_failed_at: None,
            created_at: None,
            updated_at: None,
        });
    };
    let last_result = match &r.last_result {
        Some(text) => Some(serde_json::from_str::<ReviewReport>(text).map_err(|e| {
            AwmError::Internal(format!(
                "project_reviews {}: bad last_result: {e}",
                r.project_id
            ))
        })?),
        None => None,
    };
    Ok(ReviewSettings {
        project_id: r.project_id.clone(),
        enabled: r.enabled,
        cron: r.cron.clone(),
        timezone: r.timezone.clone(),
        stale_days: r.stale_days,
        question_days: r.question_days,
        min_steps: r.min_steps,
        duplicate_threshold: r.duplicate_threshold,
        unassign_days: r.unassign_days,
        allow_proposals: r.allow_proposals,
        post_message: r.post_message,
        last_run_at: r.last_run_at.clone(),
        next_run_at: r.next_run_at.clone(),
        last_result,
        consecutive_failures: r.consecutive_failures as u32,
        last_error: r.last_error.clone(),
        last_failed_at: r.last_failed_at.clone(),
        created_at: Some(r.created_at.clone()),
        updated_at: Some(r.updated_at.clone()),
    })
}

/// A section of the report: all findings counted, the first `LIST_MAX` kept.
struct Section {
    total: u32,
    items: Vec<ReviewFinding>,
}

fn all(mut items: Vec<ReviewFinding>) -> Section {
    let total = items.len() as u32;
    items.truncate(LIST_MAX);
    Section { total, items }
}

fn backing_off(failures: i64, last_failed_at: Option<&str>, at_ms: i64) -> bool {
    failures > 0
        && last_failed_at.is_some_and(|t| {
            DateTime::parse_from_rfc3339(t).map_or(f64::NAN, |t| t.timestamp_millis() as f64)
                + schedule_retry_delay_ms(failures) as f64
                > at_ms as f64
        })
}

// --- heuristics (all on the caller's connection)

/// In progress with no task activity for `staleDays`, not held by a stale agent (that is `orphaned`).
async fn stale_in_progress(
    conn: &mut SqliteConnection,
    project_id: &str,
    t: &ReviewThresholds,
    now_ms: i64,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let cutoff = iso_ms(now_ms - t.stale_days as i64 * DAY_MS);
    Ok(repo::stale_in_progress(conn, project_id, &cutoff)
        .await?
        .into_iter()
        .map(|(id, title, last)| {
            let days = age_days(&last, now_ms);
            ReviewFinding {
                detail: format!("No activity for {}", plural(days.into(), "day")),
                age_days: Some(days),
                ..finding(
                    ReviewFindingKind::StaleInProgress,
                    Some(id),
                    clip(&title),
                    String::new(),
                )
            }
        })
        .collect())
}

/// In progress for more than a day with no assignee or a removed one (fixed age, no setting).
async fn unassigned_in_progress(
    conn: &mut SqliteConnection,
    project_id: &str,
    now_ms: i64,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let cutoff = iso_ms(now_ms - DAY_MS);
    Ok(repo::unassigned_in_progress(conn, project_id, &cutoff)
        .await?
        .into_iter()
        .map(|(id, title, since)| {
            let days = age_days(&since, now_ms);
            ReviewFinding {
                age_days: Some(days),
                ..finding(
                    ReviewFindingKind::UnassignedInProgress,
                    Some(id),
                    clip(&title),
                    format!(
                        "In progress without an assignee for {}",
                        plural(days.into(), "day")
                    ),
                )
            }
        })
        .collect())
}

/// Todo (not an owner action) with an empty description or fewer than `minSteps` live steps, oldest first.
async fn thin_todo(
    conn: &mut SqliteConnection,
    project_id: &str,
    t: &ReviewThresholds,
    now_ms: i64,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let mut out = Vec::new();
    for (id, title, description, created_at, steps) in repo::todos(conn, project_id).await? {
        let no_description = description
            .as_deref()
            .is_none_or(|d| d.trim_matches(is_js_space).is_empty());
        let few_steps = steps < t.min_steps as i64;
        if !no_description && !few_steps {
            continue;
        }
        let mut why = Vec::new();
        if no_description {
            why.push("no description".to_string());
        }
        if few_steps {
            why.push(format!("{} (min {})", plural(steps, "step"), t.min_steps));
        }
        out.push(ReviewFinding {
            age_days: Some(age_days(&created_at, now_ms)),
            ..finding(
                ReviewFindingKind::ThinTodo,
                Some(id),
                clip(&title),
                clip(&why.join(", ")),
            )
        });
    }
    Ok(out)
}

/// Near-duplicate titles among the newest open tasks, reported on the newer task of each pair.
async fn duplicate_titles(
    conn: &mut SqliteConnection,
    project_id: &str,
    t: &ReviewThresholds,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let open = repo::open_tasks(conn, project_id, MAX_TASKS as i64).await?;
    let title: std::collections::HashMap<&str, &str> = open
        .iter()
        .map(|(id, title, _)| (id.as_str(), title.as_str()))
        .collect();
    let items: Vec<DuplicateItem> = open
        .iter()
        .map(|(id, title, created_at)| DuplicateItem {
            id: id.clone(),
            title: title.clone(),
            created_at: created_at.clone(),
        })
        .collect();
    Ok(find_duplicates(&items, t.duplicate_threshold, MAX_TASKS)
        .into_iter()
        .map(|p| {
            let other = title.get(p.other_task_id.as_str()).copied().unwrap_or("");
            let own = title.get(p.task_id.as_str()).copied().unwrap_or("");
            ReviewFinding {
                other_task_id: Some(p.other_task_id.clone()),
                other_title: Some(clip(other)),
                score: Some(p.score),
                ..finding(
                    ReviewFindingKind::DuplicateTitle,
                    Some(p.task_id.clone()),
                    clip(own),
                    clip(&format!(
                        "Similar to \"{other}\" ({})",
                        super::changelog_markdown::to_fixed(p.score, 2)
                    )),
                )
            }
        })
        .collect())
}

/// Held by a stale agent (the digest's orphaned section).
async fn orphaned(
    conn: &mut SqliteConnection,
    project_id: &str,
    now_ms: i64,
) -> Result<Section, AwmError> {
    let o = orphaned_tasks(conn, project_id, LIST_MAX as i64).await?;
    Ok(Section {
        total: o.total as u32,
        items: o
            .items
            .into_iter()
            .map(|i| ReviewFinding {
                age_days: Some(age_days(&i.stale_since, now_ms)),
                ..finding(
                    ReviewFindingKind::Orphaned,
                    Some(i.task_id),
                    clip(&i.title),
                    clip(&format!("Held by stale agent {}", i.agent_name)),
                )
            })
            .collect(),
    })
}

/// Open questions asked more than `questionDays` ago, oldest first.
async fn old_questions(
    conn: &mut SqliteConnection,
    project_id: &str,
    t: &ReviewThresholds,
    now_ms: i64,
) -> Result<Section, AwmError> {
    let cutoff = iso_ms(now_ms - t.question_days as i64 * DAY_MS);
    let total = repo::old_questions_count(conn, project_id, &cutoff).await?;
    let items = repo::old_questions(conn, project_id, &cutoff, LIST_MAX as i64)
        .await?
        .into_iter()
        .map(|(task_id, title, question, created_at)| ReviewFinding {
            age_days: Some(age_days(&created_at, now_ms)),
            ..finding(
                ReviewFindingKind::OldQuestion,
                Some(task_id),
                clip(&title),
                clip(&format!("Unanswered: {question}")),
            )
        })
        .collect();
    Ok(Section {
        total: total as u32,
        items,
    })
}

/// Milestones past their due date (before today, UTC) that still have open (not done) live tasks.
async fn overdue_milestones(
    conn: &mut SqliteConnection,
    project_id: &str,
    now_ms: i64,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let today = iso_ms(now_ms)[..10].to_string();
    Ok(repo::overdue_milestones(conn, project_id, &today)
        .await?
        .into_iter()
        .filter(|m| m.3 > 0)
        .map(|(id, name, due, open)| ReviewFinding {
            milestone_id: Some(id),
            age_days: Some(age_days(&format!("{due}T00:00:00.000Z"), now_ms)),
            ..finding(
                ReviewFindingKind::OverdueMilestone,
                None,
                clip(&name),
                format!("Due {due}, {}", plural(open, "open task")),
            )
        })
        .collect())
}

/// Adds `task_key` (`<project key>-<number>`) on task findings; unchanged without a project key.
async fn with_task_keys(
    conn: &mut SqliteConnection,
    project_key: Option<&str>,
    mut items: Vec<ReviewFinding>,
) -> Result<Vec<ReviewFinding>, AwmError> {
    let Some(key) = project_key.filter(|k| !k.is_empty()) else {
        return Ok(items);
    };
    let mut ids: Vec<String> = Vec::new();
    for id in items.iter().filter_map(|f| f.task_id.as_ref()) {
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    let numbers = repo::task_numbers(conn, &ids).await?;
    for f in &mut items {
        if let Some(n) = f.task_id.as_ref().and_then(|id| numbers.get(id)) {
            f.task_key = Some(format_task_key(key, *n as u64));
        }
    }
    Ok(items)
}

#[derive(Clone)]
pub struct ReviewService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    clock: Clock,
}

impl Service for ReviewService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            clock: svc
                .config::<ReviewConfig>()
                .clock
                .clone()
                .unwrap_or_else(|| Arc::new(Utc::now)),
        }
    }
}

impl ReviewService {
    // --- build

    /// The report at `now_ms` (default: the clock) with the stored thresholds (defaults without settings) overridden by
    /// `overrides`. Read-only, one transaction. Live tasks only (archived and deleted ones are ignored); each kind lists
    /// at most `REVIEW_LIMITS.listMax` findings, `counts` / `total` count all. NotFound for an unknown project.
    pub async fn build(
        &self,
        project_id: &str,
        overrides: ThresholdOverrides,
        now_ms: Option<i64>,
    ) -> Result<ReviewReport, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut tx = conn.begin().await?;
        let report = self
            .build_on(&mut tx, project_id, overrides, now_ms)
            .await?;
        tx.commit().await?;
        Ok(report)
    }

    /// Warning for freshly created tasks whose title is near-identical to another open task of the project (the
    /// `duplicate_title` heuristic and threshold); `None` when none is.
    pub async fn duplicate_warning(
        &self,
        project_id: &str,
        created: &[String],
    ) -> Result<Option<String>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let t = thresholds_of(repo::get_row(&mut conn, project_id).await?.as_ref());
        let at = |id: &str| created.iter().position(|c| c == id);
        let mut pairs: Vec<(usize, usize, String)> = duplicate_titles(&mut conn, project_id, &t)
            .await?
            .into_iter()
            .filter_map(|f| {
                let (id, other) = (f.task_id?, f.other_task_id?);
                // The later of the pair in input order is the new one (an existing task has no position); ids of one
                // batch share `created_at`, so the finding's own direction is random there.
                let (a, b) = (at(&id), at(&other));
                let (pos, new, old, old_title) = if a > b {
                    (a?, id, other, f.other_title?)
                } else {
                    (b?, other, id, f.title)
                };
                let old_pos = a.min(b).map_or(0, |p| p + 1);
                Some((
                    pos,
                    old_pos,
                    format!("#{new} looks like #{old} \"{old_title}\""),
                ))
            })
            .collect();
        pairs.sort();
        let pairs: Vec<String> = pairs.into_iter().take(5).map(|p| p.2).collect();
        Ok((!pairs.is_empty()).then(|| format!("Possible duplicate titles: {}", pairs.join("; "))))
    }

    /// [`ReviewService::build`] on the caller's connection (inside its transaction, as the digest does).
    pub async fn build_on(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        overrides: ThresholdOverrides,
        now_ms: Option<i64>,
    ) -> Result<ReviewReport, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| (self.clock)().timestamp_millis());
        let project = projects_repo::get(conn, project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let mut t = thresholds_of(repo::get_row(conn, project_id).await?.as_ref());
        t.stale_days = overrides.stale_days.unwrap_or(t.stale_days);
        t.question_days = overrides.question_days.unwrap_or(t.question_days);
        t.min_steps = overrides.min_steps.unwrap_or(t.min_steps);
        t.duplicate_threshold = overrides
            .duplicate_threshold
            .unwrap_or(t.duplicate_threshold);
        let unassigned = unassigned_in_progress(conn, project_id, now_ms).await?;
        let mut stale = stale_in_progress(conn, project_id, &t, now_ms).await?;
        stale.retain(|s| !unassigned.iter().any(|u| u.task_id == s.task_id));
        let sections: [Section; 7] = [
            all(stale),
            all(thin_todo(conn, project_id, &t, now_ms).await?),
            all(duplicate_titles(conn, project_id, &t).await?),
            orphaned(conn, project_id, now_ms).await?,
            old_questions(conn, project_id, &t, now_ms).await?,
            all(overdue_milestones(conn, project_id, now_ms).await?),
            all(unassigned),
        ];
        let counts: BTreeMap<String, u32> = REVIEW_FINDING_KINDS
            .iter()
            .zip(&sections)
            .map(|(k, s)| (kind_str(*k).to_string(), s.total))
            .collect();
        let total: u32 = sections.iter().map(|s| s.total).sum();
        let items = with_task_keys(
            conn,
            project.key.as_deref(),
            sections.into_iter().flat_map(|s| s.items).collect(),
        )
        .await?;
        Ok(ReviewReport {
            project: IdName {
                id: project.id,
                name: project.name,
            },
            generated_at: iso_ms(now_ms),
            settings: t,
            counts,
            total,
            findings: ReviewFindings { total, items },
        })
    }

    // --- settings

    /// The project's settings (defaults with `enabled: false` when none are stored). NotFound for an unknown project.
    pub async fn get_settings(&self, project_id: &str) -> Result<ReviewSettings, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        if projects_repo::get(&mut conn, project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        to_settings(
            project_id,
            repo::get_row(&mut conn, project_id).await?.as_ref(),
        )
    }

    /// True when the project has stored review settings (the digest embeds the review then).
    pub async fn has_settings(&self, project_id: &str) -> Result<bool, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        self.has_settings_on(&mut conn, project_id).await
    }

    /// [`ReviewService::has_settings`] on the caller's connection.
    pub async fn has_settings_on(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<bool, AwmError> {
        Ok(repo::get_row(conn, project_id).await?.is_some())
    }

    fn emit_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
        tx.emit(ServerEvent::new(ServerEventType::ReviewChanged, project_id));
        tx.emit(ServerEvent::new(
            ServerEventType::ProjectChanged,
            project_id,
        ));
    }

    async fn must_have_project(tx: &mut Tx<ServerEvent>, project_id: &str) -> Result<(), AwmError> {
        projects_repo::get(tx.conn(), project_id)
            .await?
            .map(|_| ())
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))
    }

    async fn record_review_updated(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let mut payload = Map::new();
        payload.insert("changed".into(), json!(["review"]));
        let mut rec = RecordActivityInput::new(project_id, ActivityType::ProjectUpdated, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        Ok(())
    }

    /// Replaces the settings. An enabled schedule's first run is the next cron time after now; saving restarts the
    /// failure streak (re-enables an auto-disabled review). An identical call is a no-op; a change records
    /// `project.updated {changed: ['review']}`. The last run and its result are kept.
    pub async fn set_settings(
        &self,
        project_id: &str,
        input: &SetReviewSettingsInput,
        actor: &Actor,
    ) -> Result<ReviewSettings, AwmError> {
        let (this, project_id, input, actor) = (
            self.clone(),
            project_id.to_string(),
            input.clone(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx, &project_id).await?;
                    let cur = repo::get_row(tx.conn(), &project_id).await?;
                    let timezone = canonical_time_zone(
                        input
                            .timezone
                            .as_deref()
                            .or(cur.as_ref().map(|c| c.timezone.as_str()))
                            .unwrap_or(DEFAULT_SCHEDULE_TIMEZONE),
                    );
                    let th = &input.thresholds;
                    let fields = repo::SettingsFields {
                        enabled: input.enabled,
                        cron: &input.cron,
                        timezone: &timezone,
                        stale_days: th.stale_days.into(),
                        question_days: th.question_days.into(),
                        min_steps: th.min_steps.into(),
                        duplicate_threshold: th.duplicate_threshold,
                        allow_proposals: input.allow_proposals,
                        post_message: input.post_message,
                        unassign_days: input.unassign_days.into(),
                    };
                    let stuck = cur.as_ref().is_some_and(|c| {
                        c.enabled && (c.consecutive_failures > 0 || c.next_run_at.is_none())
                    });
                    let same = cur.as_ref().is_some_and(|c| {
                        c.enabled == fields.enabled
                            && c.cron == fields.cron
                            && c.timezone == fields.timezone
                            && c.stale_days == fields.stale_days
                            && c.question_days == fields.question_days
                            && c.min_steps == fields.min_steps
                            && c.duplicate_threshold == fields.duplicate_threshold
                            && c.allow_proposals == fields.allow_proposals
                            && c.post_message == fields.post_message
                            && c.unassign_days == fields.unassign_days
                    });
                    if same && !stuck {
                        return to_settings(&project_id, cur.as_ref());
                    }
                    let next_run_at = if input.enabled {
                        next_cron_run_iso(
                            &input.cron,
                            (this.clock)().timestamp_millis(),
                            &timezone,
                        )?
                    } else {
                        None
                    };
                    repo::upsert_settings(
                        tx.conn(),
                        &project_id,
                        &fields,
                        next_run_at.as_deref(),
                        &now(),
                    )
                    .await?;
                    this.record_review_updated(tx, &project_id, &actor).await?;
                    Self::emit_changed(tx, &project_id);
                    let row = repo::get_row(tx.conn(), &project_id).await?;
                    to_settings(&project_id, row.as_ref())
                })
            })
            .await
    }

    /// Back to the defaults: deletes the stored settings, schedule and last result (none stored = no-op).
    pub async fn clear_settings(&self, project_id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, project_id, actor) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx, &project_id).await?;
                    if repo::delete(tx.conn(), &project_id).await? == 0 {
                        return Ok(());
                    }
                    this.record_review_updated(tx, &project_id, &actor).await?;
                    Self::emit_changed(tx, &project_id);
                    Ok(())
                })
            })
            .await
    }

    // --- runs

    /// One run inside the caller's transaction: build, store, message, activity, event.
    async fn run_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        at: DateTime<Utc>,
        schedule_run: &str,
        actor: &Actor,
    ) -> Result<RunReviewResult, AwmError> {
        let report = self
            .build_on(
                tx.conn(),
                project_id,
                ThresholdOverrides::default(),
                Some(at.timestamp_millis()),
            )
            .await?;
        let cur = repo::get_row(tx.conn(), project_id).await?;
        let ts = now();
        let stored = serde_json::to_string(&report)
            .map_err(|e| AwmError::Internal(format!("review report: {e}")))?;
        if cur.is_some() {
            repo::set_last_result(tx.conn(), project_id, &iso(at), &stored, &ts).await?;
        } else {
            // "Run now" without settings stores the defaults (schedule off) to keep the result.
            repo::insert_with_result(
                tx.conn(),
                project_id,
                DEFAULT_REVIEW_CRON,
                DEFAULT_SCHEDULE_TIMEZONE,
                &iso(at),
                &stored,
                &ts,
            )
            .await?;
        }
        let post_message = cur.as_ref().is_none_or(|c| c.post_message);
        let message_id = if post_message && report.total > 0 {
            let text = format!(
                "Board review: {} ({}). See Settings → Board review, or run the awm:board-review agent.",
                plural(report.total.into(), "finding"),
                review_counts_text(&report)
            );
            Some(post_in(tx, &self.activity, project_id, &text).await?)
        } else {
            None
        };
        let mut counts = Map::new();
        for k in REVIEW_FINDING_KINDS {
            counts.insert(
                kind_str(k).into(),
                json!(report.counts.get(kind_str(k)).copied().unwrap_or(0)),
            );
        }
        let mut payload = Map::new();
        payload.insert("total".into(), json!(report.total));
        payload.insert("counts".into(), Value::Object(counts));
        payload.insert("scheduleRun".into(), json!(schedule_run));
        payload.insert("messageId".into(), json!(message_id));
        let mut rec = RecordActivityInput::new(project_id, ActivityType::ReviewRun, payload);
        rec.agent_id = if schedule_run == "auto" {
            None
        } else {
            actor.agent_id.clone()
        };
        self.activity.record(tx, rec, Default::default()).await?;
        tx.emit(ServerEvent::new(ServerEventType::ReviewChanged, project_id));
        Ok(RunReviewResult { report, message_id })
    }

    /// "Run now": runs the review with the stored thresholds, stores the result and posts the message. Schedule untouched.
    pub async fn run_now(
        &self,
        project_id: &str,
        actor: &Actor,
    ) -> Result<RunReviewResult, AwmError> {
        let (this, project_id, actor) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_have_project(tx, &project_id).await?;
                    let at = (this.clock)();
                    this.run_in(tx, &project_id, at, "manual", &actor).await
                })
            })
            .await
    }

    /// Bookkeeping of a failed scheduled run (its own transaction, after the run's was rolled back): counts the failure
    /// and, at `SCHEDULE_AUTO_DISABLE_AFTER` in a row, switches the schedule off (`next_run_at` None; saving the
    /// settings again re-enables) with activity `review.disabled {failures, error}`. Never fails.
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
                        &iso(at),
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
                            ActivityType::ReviewDisabled,
                            payload,
                        );
                        this.activity.record(tx, rec, Default::default()).await?;
                    }
                    tx.emit(ServerEvent::new(
                        ServerEventType::ReviewChanged,
                        project_id.clone(),
                    ));
                    Ok::<_, AwmError>((failures, disabled))
                })
            })
            .await
            .unwrap_or((0, false))
    }

    /// Scheduler job: runs the review of every enabled project whose `next_run_at` has passed (after downtime one
    /// catch-up run, not one per missed time) and moves `next_run_at` past `at` in the same transaction. A failure is
    /// rolled back and retried after a backoff (1 min doubling to 1 h; the 10th in a row switches the schedule off).
    /// `at` defaults to the clock.
    pub async fn run_due(&self, at: Option<DateTime<Utc>>) -> Result<ReviewRunResult, AwmError> {
        let at = at.unwrap_or_else(|| (self.clock)());
        let (iso_at, at_ms) = (iso(at), at.timestamp_millis());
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
        let mut result = ReviewRunResult::default();
        for project_id in due {
            let (this, pid, iso_now) = (self.clone(), project_id.clone(), iso_at.clone());
            let done = self
                .ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        // Re-read in the write transaction: another process may have run, changed or removed it meanwhile.
                        let Some(cur) = repo::get_row(tx.conn(), &pid).await? else {
                            return Ok(None);
                        };
                        let due_now = cur.enabled
                            && cur
                                .next_run_at
                                .as_deref()
                                .is_some_and(|n| n <= iso_now.as_str())
                            && !backing_off(
                                cur.consecutive_failures,
                                cur.last_failed_at.as_deref(),
                                at_ms,
                            );
                        if !due_now {
                            return Ok(None);
                        }
                        let run = this.run_in(tx, &pid, at, "auto", &Actor::default()).await?;
                        let next = next_cron_run_iso(&cur.cron, at_ms, &cur.timezone)?;
                        repo::advance(tx.conn(), &pid, next.as_deref()).await?;
                        Ok::<_, AwmError>(Some(run))
                    })
                })
                .await;
            match done {
                Ok(Some(run)) => result.ran.push(RanReview {
                    project_id,
                    total: run.report.total,
                    message_id: run.message_id,
                }),
                Ok(None) => {}
                Err(error) => {
                    let (failures, disabled) = self.record_failure(&project_id, at, &error).await;
                    result.failed.push(FailedReview {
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
}

#[cfg(test)]
mod tests;
