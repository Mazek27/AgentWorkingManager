//! Port of `packages/shared/src/index.ts` lines 6762-end (AWM-718): outgoing webhooks, SSE / WebSocket live
//! contract, leases, number and path reservations, GitHub issues, board review, digest, auth, users, invites,
//! devices, email, search, export / import, server config.
//!
//! Conventions: zod `.optional()` -> `Option<T>` skipped when `None`; `.nullable()` -> `Option<T>` serialised as
//! `null`; `.nullable().optional()` on write models and `costUsd` / `review` -> `Option<Option<T>>` (see
//! [`double_option`]). `nullish()` response fields are `Option<T>` that is omitted when `None` (readers accept both).
//! Pure functions of index.ts (maskWebhookUrl, counter math, isAgentStale, ...) live in `helpers.rs`.
//! Query structs are typed for `serde_urlencoded`; the "blank string = absent" preprocessing is the HTTP layer's job.

#![allow(clippy::derivable_impls, clippy::large_enum_variant)]

use crate::issues::{self, Acc, At, Check, ValidationError, custom};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt::Display;
use std::sync::LazyLock;

use regex::Regex;

// --- Types owned by other ranges ---
use crate::helpers::notify::{NotificationReason, NotifyKind};
use crate::model_a::{
    ActivityType, Estimate, LabelColor, Priority, ProjectVisibility, Status, SubtaskModel,
    SubtaskStatus,
};
use crate::model_b::{PrMatchedIn, SprintCompletedStats, SprintStats};
use crate::model_c::ExportFormat;
type Extra = BTreeMap<String, Value>; // zod `.loose()`: unknown keys survive a round trip

/// `ActivityType` minus the `webhook.*` types (the ones a webhook can subscribe to).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
pub enum WebhookEventType {
    #[serde(rename = "project.created")]
    ProjectCreated,
    #[serde(rename = "project.updated")]
    ProjectUpdated,
    #[serde(rename = "project.dod_seeded")]
    ProjectDodSeeded,
    #[serde(rename = "agent.registered")]
    AgentRegistered,
    #[serde(rename = "task.created")]
    TaskCreated,
    #[serde(rename = "task.updated")]
    TaskUpdated,
    #[serde(rename = "task.status_changed")]
    TaskStatusChanged,
    #[serde(rename = "task.deleted")]
    TaskDeleted,
    #[serde(rename = "subtask.created")]
    SubtaskCreated,
    #[serde(rename = "subtask.updated")]
    SubtaskUpdated,
    #[serde(rename = "subtask.status_changed")]
    SubtaskStatusChanged,
    #[serde(rename = "subtask.deleted")]
    SubtaskDeleted,
    #[serde(rename = "note.added")]
    NoteAdded,
    #[serde(rename = "task.claimed")]
    TaskClaimed,
    #[serde(rename = "task.released")]
    TaskReleased,
    #[serde(rename = "task.dependencies_changed")]
    TaskDependenciesChanged,
    #[serde(rename = "agent.stale")]
    AgentStale,
    #[serde(rename = "agent.resumed")]
    AgentResumed,
    #[serde(rename = "agent.removed")]
    AgentRemoved,
    #[serde(rename = "agent.restored")]
    AgentRestored,
    #[serde(rename = "agent.role_changed")]
    AgentRoleChanged,
    #[serde(rename = "agent.description_changed")]
    AgentDescriptionChanged,
    #[serde(rename = "agent.paused")]
    AgentPaused,
    #[serde(rename = "agent.unpaused")]
    AgentUnpaused,
    #[serde(rename = "agent.stop_requested")]
    AgentStopRequested,
    #[serde(rename = "agent.stop_cancelled")]
    AgentStopCancelled,
    #[serde(rename = "agent.stop_acknowledged")]
    AgentStopAcknowledged,
    #[serde(rename = "task.orphaned")]
    TaskOrphaned,
    #[serde(rename = "question.asked")]
    QuestionAsked,
    #[serde(rename = "question.answered")]
    QuestionAnswered,
    #[serde(rename = "question.cancelled")]
    QuestionCancelled,
    #[serde(rename = "message.posted")]
    MessagePosted,
    #[serde(rename = "task.handoff")]
    TaskHandoff,
    #[serde(rename = "links.changed")]
    LinksChanged,
    #[serde(rename = "project.notes_updated")]
    ProjectNotesUpdated,
    #[serde(rename = "template.created")]
    TemplateCreated,
    #[serde(rename = "template.updated")]
    TemplateUpdated,
    #[serde(rename = "template.deleted")]
    TemplateDeleted,
    #[serde(rename = "milestone.created")]
    MilestoneCreated,
    #[serde(rename = "milestone.updated")]
    MilestoneUpdated,
    #[serde(rename = "milestone.deleted")]
    MilestoneDeleted,
    #[serde(rename = "task.archived")]
    TaskArchived,
    #[serde(rename = "task.unarchived")]
    TaskUnarchived,
    #[serde(rename = "task.linked")]
    TaskLinked,
    #[serde(rename = "task.unlinked")]
    TaskUnlinked,
    #[serde(rename = "task.restored")]
    TaskRestored,
    #[serde(rename = "subtask.restored")]
    SubtaskRestored,
    #[serde(rename = "trash.purged")]
    TrashPurged,
    #[serde(rename = "document.attached")]
    DocumentAttached,
    #[serde(rename = "document.deleted")]
    DocumentDeleted,
    #[serde(rename = "schedule.created")]
    ScheduleCreated,
    #[serde(rename = "schedule.updated")]
    ScheduleUpdated,
    #[serde(rename = "schedule.deleted")]
    ScheduleDeleted,
    #[serde(rename = "schedule.disabled")]
    ScheduleDisabled,
    #[serde(rename = "digest.disabled")]
    DigestDisabled,
    #[serde(rename = "review.run")]
    ReviewRun,
    #[serde(rename = "review.disabled")]
    ReviewDisabled,
    #[serde(rename = "decision.proposed")]
    DecisionProposed,
    #[serde(rename = "decision.accepted")]
    DecisionAccepted,
    #[serde(rename = "decision.rejected")]
    DecisionRejected,
    #[serde(rename = "decision.superseded")]
    DecisionSuperseded,
    #[serde(rename = "decision.updated")]
    DecisionUpdated,
    #[serde(rename = "decision.voted")]
    DecisionVoted,
    #[serde(rename = "decision.revoked")]
    DecisionRevoked,
    #[serde(rename = "lease.acquired")]
    LeaseAcquired,
    #[serde(rename = "lease.released")]
    LeaseReleased,
    #[serde(rename = "lease.queued")]
    LeaseQueued,
    #[serde(rename = "reservation.created")]
    ReservationCreated,
    #[serde(rename = "reservation.released")]
    ReservationReleased,
    #[serde(rename = "project.restored")]
    ProjectRestored,
    #[serde(rename = "label.created")]
    LabelCreated,
    #[serde(rename = "label.updated")]
    LabelUpdated,
    #[serde(rename = "label.deleted")]
    LabelDeleted,
    #[serde(rename = "app_type.created")]
    AppTypeCreated,
    #[serde(rename = "app_type.updated")]
    AppTypeUpdated,
    #[serde(rename = "app_type.deleted")]
    AppTypeDeleted,
    #[serde(rename = "view.created")]
    ViewCreated,
    #[serde(rename = "view.updated")]
    ViewUpdated,
    #[serde(rename = "view.deleted")]
    ViewDeleted,
    #[serde(rename = "task.returned")]
    TaskReturned,
    #[serde(rename = "criterion.added")]
    CriterionAdded,
    #[serde(rename = "criterion.updated")]
    CriterionUpdated,
    #[serde(rename = "criterion.removed")]
    CriterionRemoved,
    #[serde(rename = "field.created")]
    FieldCreated,
    #[serde(rename = "field.updated")]
    FieldUpdated,
    #[serde(rename = "field.deleted")]
    FieldDeleted,
    #[serde(rename = "project.member_added")]
    ProjectMemberAdded,
    #[serde(rename = "project.member_removed")]
    ProjectMemberRemoved,
    #[serde(rename = "project.member_role_changed")]
    ProjectMemberRoleChanged,
    #[serde(rename = "project.visibility_changed")]
    ProjectVisibilityChanged,
    #[serde(rename = "task.relations_changed")]
    TaskRelationsChanged,
    #[serde(rename = "sprint.created")]
    SprintCreated,
    #[serde(rename = "sprint.updated")]
    SprintUpdated,
    #[serde(rename = "sprint.started")]
    SprintStarted,
    #[serde(rename = "sprint.completed")]
    SprintCompleted,
    #[serde(rename = "sprint.deleted")]
    SprintDeleted,
    #[serde(rename = "user.invited")]
    UserInvited,
    #[serde(rename = "invite.accepted")]
    InviteAccepted,
    #[serde(rename = "comment.added")]
    CommentAdded,
    #[serde(rename = "comment.edited")]
    CommentEdited,
    #[serde(rename = "comment.deleted")]
    CommentDeleted,
    #[serde(rename = "comment.mentioned")]
    CommentMentioned,
    #[serde(rename = "reaction.toggled")]
    ReactionToggled,
    #[serde(rename = "pr.merged")]
    PrMerged,
    #[serde(rename = "project.imported")]
    ProjectImported,
    #[serde(rename = "task.due_soon")]
    TaskDueSoon,
    #[serde(rename = "task.overdue")]
    TaskOverdue,
    #[serde(rename = "backup.completed")]
    BackupCompleted,
    #[serde(rename = "backup.failed")]
    BackupFailed,
    #[serde(rename = "worker.started")]
    WorkerStarted,
    #[serde(rename = "worker.stopped")]
    WorkerStopped,
    #[serde(rename = "worker.phase")]
    WorkerPhase,
    #[serde(rename = "worker.run_finished")]
    WorkerRunFinished,
    #[serde(rename = "task.gate_checked")]
    TaskGateChecked,
    #[serde(rename = "task.review_recorded")]
    TaskReviewRecorded,
    #[serde(rename = "pr.linked")]
    PrLinked,
    #[serde(rename = "task.check_reported")]
    TaskCheckReported,
    #[serde(rename = "task.budget_warned")]
    TaskBudgetWarned,
    #[serde(rename = "task.auto_resumed")]
    TaskAutoResumed,
    #[serde(rename = "task.auto_resume_gave_up")]
    TaskAutoResumeGaveUp,
    #[serde(rename = "task.overlap_warned")]
    TaskOverlapWarned,
    #[serde(rename = "task.paths_reserved")]
    TaskPathsReserved,
    #[serde(rename = "task.paths_released")]
    TaskPathsReleased,
    #[serde(rename = "task.path_conflict")]
    TaskPathConflict,
    #[serde(rename = "task.parked")]
    TaskParked,
    #[serde(rename = "task.unparked")]
    TaskUnparked,
}

/// What a webhook delivery is about besides activity types.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
pub enum WebhookExtraEvent {
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "project.digest")]
    ProjectDigest,
    #[serde(rename = "notification")]
    Notification,
}
/// `event` of an envelope / delivery: a webhook event type or one of the extra events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum WebhookDeliveryEvent {
    Type(WebhookEventType),
    Extra(WebhookExtraEvent),
}

/// The value of a server config field: a boolean, a number or a string.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ConfigValue {
    Bool(bool),
    Num(#[serde(serialize_with = "crate::js_num::f64")] f64),
    Text(String),
}

/// Struct models: derives + camelCase.
macro_rules! m {
    ($($item:item)*) => {$(
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
        #[serde(rename_all = "camelCase")]
        $item
    )*};
}
/// Enum models: derives only (each enum carries its own serde attributes).
macro_rules! en {
    ($($item:item)*) => {$(
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
        $item
    )*};
}

/// `Some(x)` for a present key (even `null`), `None` for an absent one: zod `.nullable().optional()`.
fn double_option<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

// --- zod-style message helpers (first issue wins) ---
/// `z.string().min().max()` on text (UTF-16 units like JS).
fn str_len(s: &str, min: usize, max: usize) -> Check {
    issues::text_len(s, min, max)
}
/// A `Check` whose first issue carries a custom message (`.min(1, 'msg')`).
fn with_message(c: Check, message: &str) -> Check {
    c.map_err(|mut e| {
        for i in &mut e.issues {
            i.message = message.to_string();
        }
        e
    })
}
/// `z.string().min(1)` on an `Id` field.
fn id_check(s: &str) -> Check {
    str_len(s, 1, usize::MAX)
}
/// `.regex(re, message)` / `.regex(re)`: `pattern` is the JS source with its slashes.
fn regex_issue(pattern: &str, message: Option<&str>) -> ValidationError {
    let mut e = issues::regex_fail(pattern);
    if let (Some(m), Some(i)) = (message, e.issues.first_mut()) {
        i.message = m.to_string();
    }
    e
}
/// zod's `z.iso.datetime({ offset: true })` pattern.
const ISO_DATETIME_PATTERN: &str = r"/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$/";
static ISO_DATETIME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&ISO_DATETIME_PATTERN[1..ISO_DATETIME_PATTERN.len() - 1]).unwrap());
/// `z.iso.datetime({ offset: true })`.
fn iso_datetime(s: &str) -> Check {
    if ISO_DATETIME_RE.is_match(s) {
        Ok(())
    } else {
        Err(issues::format_fail(
            "datetime",
            "Invalid ISO datetime",
            json!({"origin": "string", "pattern": ISO_DATETIME_PATTERN}),
        ))
    }
}
/// zod's default `z.email()` pattern.
const EMAIL_PATTERN: &str = r"/^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/";
fn email_format(s: &str) -> Check {
    if EMAIL_RE.is_match(s) {
        Ok(())
    } else {
        Err(issues::format_fail(
            "email",
            "Invalid email address",
            json!({"origin": "string", "pattern": EMAIL_PATTERN}),
        ))
    }
}
fn num_range<T: PartialOrd + Display>(v: T, min: T, max: T) -> Check {
    if v < min {
        return Err(format!("Too small: expected number to be >={min}").into());
    }
    if v > max {
        return Err(format!("Too big: expected number to be <={max}").into());
    }
    Ok(())
}
fn arr_len(n: usize, min: usize, max: usize) -> Check {
    issues::arr_len(n, min, max)
}
fn re_match(re: &Regex, s: &str) -> Check {
    if re.is_match(s) {
        Ok(())
    } else {
        Err(regex_issue(&format!("/{}/", re.as_str()), None))
    }
}
fn dedupe<T: Clone + Eq + std::hash::Hash>(v: &mut Vec<T>) {
    let mut seen = std::collections::HashSet::new();
    v.retain(|x| seen.insert(x.clone()));
}

static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&EMAIL_PATTERN[1..EMAIL_PATTERN.len() - 1]).unwrap());
static HTTP_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^https?://[^\s/?#]+(?:[/?#]\S*)?$").unwrap());

/// zod `z.email()` (trim + lowercase happen in the caller / [`normalize_email`]).
pub fn validate_email(s: &str) -> Check {
    let mut a = Acc::new();
    a.add_root(email_format(s));
    a.add_root(str_len(s, 0, EMAIL_MAX));
    a.finish()
}
/// `EmailSchema` normalisation: trim + lowercase.
pub fn normalize_email(s: &str) -> String {
    s.trim().to_lowercase()
}

// ===========================================================================
// Outgoing webhooks (CONTRACT "Webhooks")
// ===========================================================================

/// Activity types about webhook configuration itself; never delivered to webhooks.
pub const WEBHOOK_ACTIVITY_TYPES: &[&str] = &[
    "webhook.created",
    "webhook.updated",
    "webhook.deleted",
    "webhook.disabled",
];
/// Body format: `json` = the AWM envelope; the others render a chat / push message.
pub const WEBHOOK_FORMATS: &[&str] = &["json", "slack", "discord", "ntfy"];
pub const DELIVERY_STATUSES: &[&str] = &["pending", "sending", "success", "failed"];
pub const WEBHOOK_RETRY_DELAYS_MS: [u64; 5] = [10_000, 30_000, 120_000, 600_000, 1_800_000];
pub const WEBHOOK_PRESET_EVENTS: &[&str] = &["task.status_changed", "question.asked"];
pub const WEBHOOK_PRESET_TO_STATUSES: &[&str] = &["done", "blocked"];
pub const WEBHOOK_STATUS_EVENTS: &[&str] = &["task.status_changed", "subtask.status_changed"];
/// Header names the server sets itself (plus every `x-awm-*`).
pub const WEBHOOK_RESERVED_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "content-type",
    "connection",
    "transfer-encoding",
    "user-agent",
];
pub const WEBHOOK_SECRET_MIN: usize = 16;
/// Number of statuses (`STATUSES.length`), bound of `toStatuses`.
const STATUS_COUNT: usize = 5;

/// `WEBHOOK_LIMITS`.
pub mod webhook_limits {
    pub const MAX_PER_PROJECT: u32 = 20;
    pub const MAX_HEADERS: usize = 5;
    pub const MAX_ATTEMPTS: u32 = 6;
    pub const AUTO_DISABLE_AFTER: u32 = 10;
    pub const MAX_PENDING: u32 = 500;
    pub const RETENTION_DAYS: u32 = 7;
    pub const KEEP_PER_WEBHOOK: u32 = 200;
    pub const TIMEOUT_MS: u64 = 10_000;
    pub const RESPONSE_READ_BYTES: u32 = 1024;
    pub const SNIPPET_MAX: u32 = 512;
    pub const ERROR_MAX: u32 = 500;
    pub const ENVELOPE_STRING_MAX: u32 = 4000;
    pub const ENVELOPE_MAX_BYTES: u32 = 64 * 1024;
}

en! {
    #[serde(rename_all = "lowercase")]
    pub enum WebhookFormat { Json, Slack, Discord, Ntfy }
    #[serde(rename_all = "lowercase")]
    pub enum DeliveryStatus { Pending, Sending, Success, Failed }
}
impl Default for WebhookFormat {
    fn default() -> Self {
        Self::Json
    }
}

m! {
    /// `{id, name}` pair used all over the contract.
    pub struct IdName { pub id: String, pub name: String }

    /// Result of the last delivery of a webhook.
    pub struct WebhookLastDelivery {
        pub status: DeliveryStatus,
        /// Last attempt time, else when it was queued.
        pub at: String,
        pub response_status: Option<i64>,
    }

    /// A webhook as returned by the API. The full URL, the secret and header values are write-only.
    pub struct Webhook {
        pub id: String,
        pub project_id: String,
        pub name: String,
        pub url_display: String,
        pub url_host: String,
        pub format: WebhookFormat,
        pub events: Vec<WebhookEventType>,
        pub to_statuses: Option<Vec<Status>>,
        pub enabled: bool,
        pub has_secret: bool,
        pub header_names: Vec<String>,
        pub consecutive_failures: i64,
        pub disabled_reason: Option<String>,
        pub last_delivery: Option<WebhookLastDelivery>,
        pub user_id: Option<String>,
        pub user_name: Option<String>,
        pub created_at: String,
        pub updated_at: String,
    }

    pub struct WebhookEntityRef { pub id: String, pub title: String, pub status: Option<Status> }

    /// Body of the `json` format (version 1). `event` = an activity type, `ping`, `project.digest` or `notification`.
    pub struct WebhookEnvelope {
        /// Always 1.
        pub version: u8,
        pub event: WebhookDeliveryEvent,
        pub activity_id: Option<String>,
        pub occurred_at: String,
        pub project: IdName,
        pub task: Option<WebhookEntityRef>,
        pub subtask: Option<WebhookEntityRef>,
        pub agent: Option<IdName>,
        pub data: BTreeMap<String, Value>,
        pub url: Option<String>,
    }

    pub struct WebhookDelivery {
        pub id: String,
        pub webhook_id: String,
        pub project_id: String,
        pub activity_id: Option<String>,
        pub event: WebhookDeliveryEvent,
        pub status: DeliveryStatus,
        pub attempts: i64,
        pub next_attempt_at: Option<String>,
        pub last_attempt_at: Option<String>,
        pub response_status: Option<i64>,
        pub response_snippet: Option<String>,
        pub error: Option<String>,
        pub duration_ms: Option<i64>,
        pub created_at: String,
        pub updated_at: String,
    }

    /// `WebhookDeliverySchema.extend({ envelope })`.
    pub struct WebhookDeliveryDetail {
        #[serde(flatten)]
        pub delivery: WebhookDelivery,
        pub envelope: WebhookEnvelope,
    }

    /// `POST /api/projects/:id/webhooks`. `events` is required (1+) unless `personal`.
    pub struct CreateWebhookInput {
        pub name: String,
        pub url: String,
        #[serde(default)]
        pub format: WebhookFormat,
        #[serde(default)]
        pub events: Vec<WebhookEventType>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub to_statuses: Option<Option<Vec<Status>>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub secret: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub headers: Option<BTreeMap<String, String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub enabled: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub personal: Option<bool>,
    }

    /// `PATCH /api/webhooks/:id`: omitted = keep; `secret` / `headers` `null` clears.
    pub struct UpdateWebhookInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub format: Option<WebhookFormat>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub events: Option<Vec<WebhookEventType>>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub to_statuses: Option<Option<Vec<Status>>>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub secret: Option<Option<String>>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub headers: Option<Option<BTreeMap<String, String>>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub enabled: Option<bool>,
    }

    /// `GET /api/webhooks/:id/deliveries?limit=&status=`.
    pub struct ListDeliveriesQuery {
        #[serde(default = "d50")]
        #[schemars(range(min = 1))]
        pub limit: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<DeliveryStatus>,
    }
}
fn d50() -> u32 {
    50
}

/// Problem with a custom header name, or `None` when it is allowed (same text as `webhookHeaderNameError`).
pub fn header_name_error(name: &str) -> Option<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9-]{1,64}$").unwrap());
    if !RE.is_match(name) {
        return Some("Header names: 1-64 letters, digits or dashes".into());
    }
    let lower = name.to_lowercase();
    if WEBHOOK_RESERVED_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-awm-") {
        return Some(format!("Header {name} is set by AWM"));
    }
    None
}
fn validate_webhook_headers(h: &BTreeMap<String, String>) -> Check {
    let mut a = Acc::new();
    // record values first (path = the header name), then the superRefine over the keys
    for (name, value) in h {
        a.add(name.as_str(), str_len(value, 0, 1000));
        if value.contains(['\r', '\n', '\0']) {
            a.add(
                name.as_str(),
                Err(custom("Header values must not contain CR, LF or NUL")),
            );
        }
    }
    if h.len() > webhook_limits::MAX_HEADERS {
        a.add_root(Err(custom(format!(
            "At most {} headers",
            webhook_limits::MAX_HEADERS
        ))));
    }
    let mut seen = std::collections::HashSet::new();
    for name in h.keys() {
        if let Some(p) = header_name_error(name) {
            a.add(name.as_str(), Err(custom(p)));
        }
        if !seen.insert(name.to_lowercase()) {
            a.add(name.as_str(), Err(custom("Duplicate header name")));
        }
    }
    a.finish()
}
/// `z.url({ protocol: /^https?$/ }).max(2000)`: both checks run.
fn validate_webhook_url(u: &str) -> Check {
    let mut a = Acc::new();
    if !HTTP_URL_RE.is_match(u) {
        a.add_root(Err(issues::format_fail(
            "url",
            "Invalid URL",
            json!({"note": "Invalid URL format"}),
        )));
    }
    a.add_root(str_len(u, 0, 2000));
    a.finish()
}
fn validate_webhook_secret(s: &str) -> Check {
    str_len(s, WEBHOOK_SECRET_MIN, 256)
}
fn validate_to_statuses(v: &[Status]) -> Check {
    arr_len(v.len(), 1, STATUS_COUNT)
}
/// `WEBHOOK_EVENT_TYPES.length`.
const WEBHOOK_EVENT_TYPE_COUNT: usize = 125;

/// Applies the zod transforms: trims the name, deduplicates `events` and `toStatuses`.
pub fn normalize_create_webhook(v: &mut CreateWebhookInput) {
    v.name = v.name.trim().to_string();
    dedupe(&mut v.events);
    if let Some(Some(s)) = &mut v.to_statuses {
        dedupe(s);
    }
}
/// Limits of `CreateWebhookInput`.
pub fn validate_create_webhook(v: &CreateWebhookInput) -> Check {
    let mut a = Acc::new();
    a.add("name", str_len(v.name.trim(), 1, 100));
    a.add("url", validate_webhook_url(&v.url));
    a.add(
        "events",
        arr_len(v.events.len(), 0, WEBHOOK_EVENT_TYPE_COUNT),
    );
    if let Some(Some(s)) = &v.to_statuses {
        a.add("toStatuses", validate_to_statuses(s));
    }
    if let Some(s) = &v.secret {
        a.add("secret", validate_webhook_secret(s));
    }
    if let Some(h) = &v.headers {
        a.add("headers", validate_webhook_headers(h));
    }
    if v.personal != Some(true) && v.events.is_empty() {
        a.add(
            "events",
            Err(custom(
                "Pick at least one event (or make the webhook personal)",
            )),
        );
    }
    a.finish()
}
pub fn validate_update_webhook(v: &UpdateWebhookInput) -> Check {
    let mut a = Acc::new();
    if let Some(n) = &v.name {
        a.add("name", str_len(n.trim(), 1, 100));
    }
    if let Some(u) = &v.url {
        a.add("url", validate_webhook_url(u));
    }
    if let Some(e) = &v.events {
        a.add("events", arr_len(e.len(), 1, WEBHOOK_EVENT_TYPE_COUNT));
    }
    if let Some(Some(s)) = &v.to_statuses {
        a.add("toStatuses", validate_to_statuses(s));
    }
    if let Some(Some(s)) = &v.secret {
        a.add("secret", validate_webhook_secret(s));
    }
    if let Some(Some(h)) = &v.headers {
        a.add("headers", validate_webhook_headers(h));
    }
    a.finish()
}
pub fn validate_list_deliveries_query(v: &ListDeliveriesQuery) -> Check {
    num_range(v.limit, 1, 200).at("limit")
}

// ===========================================================================
// Server-sent events
// ===========================================================================

/// Activity types whose `activity.added` event carries an `ActivityHint`.
pub const HINTED_ACTIVITY_TYPES: &[&str] = &[
    "task.status_changed",
    "subtask.status_changed",
    "agent.registered",
    "question.asked",
    "task.orphaned",
    "agent.stale",
    "comment.mentioned",
];
/// Max length of the titles / question text copied into an `ActivityHint`.
pub const ACTIVITY_HINT_TEXT_MAX: usize = 120;
/// `COMMENT_EXCERPT_MAX` (model_a/b owns it; mirrored for the hint's `comment` limit).
const COMMENT_EXCERPT_MAX: usize = 200;

m! {
    /// Small summary of the activity row behind an `activity.added` event. Only set for HINTED_ACTIVITY_TYPES.
    pub struct ActivityHint {
        pub id: String,
        pub r#type: ActivityType,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub from: Option<Status>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub question: Option<String>,
        /// Acting agent; null = the UI.
        pub agent_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub is_new: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub comment: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub mentioned_user_ids: Option<Vec<String>>,
        /// `question.asked` only: true when it was answered provisionally (owner away); such a question never notifies.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub provisional: Option<bool>,
    }
}
/// Length limits of an `ActivityHint` (titles / question 120, comment 200).
pub fn validate_activity_hint(h: &ActivityHint) -> Check {
    let mut a = Acc::new();
    a.add("id", id_check(&h.id));
    for (key, t) in [
        ("title", &h.title),
        ("subtaskTitle", &h.subtask_title),
        ("question", &h.question),
    ] {
        if let Some(t) = t {
            a.add(key, str_len(t, 0, ACTIVITY_HINT_TEXT_MAX));
        }
    }
    if let Some(c) = &h.comment {
        a.add("comment", str_len(c, 0, COMMENT_EXCERPT_MAX));
    }
    for (i, id) in h.mentioned_user_ids.iter().flatten().enumerate() {
        a.add("mentionedUserIds", id_check(id).at(i as u64));
    }
    a.finish()
}

en! {
    /// `ServerEvent.type`.
    pub enum ServerEventType {
        #[serde(rename = "project.changed")] ProjectChanged,
        #[serde(rename = "project.deleted")] ProjectDeleted,
        #[serde(rename = "task.changed")] TaskChanged,
        #[serde(rename = "subtask.changed")] SubtaskChanged,
        #[serde(rename = "activity.added")] ActivityAdded,
        #[serde(rename = "agent.changed")] AgentChanged,
        #[serde(rename = "question.changed")] QuestionChanged,
        #[serde(rename = "message.changed")] MessageChanged,
        #[serde(rename = "template.changed")] TemplateChanged,
        #[serde(rename = "milestone.changed")] MilestoneChanged,
        #[serde(rename = "sprint.changed")] SprintChanged,
        #[serde(rename = "label.changed")] LabelChanged,
        #[serde(rename = "app_type.changed")] AppTypeChanged,
        #[serde(rename = "view.changed")] ViewChanged,
        #[serde(rename = "webhook.changed")] WebhookChanged,
        #[serde(rename = "schedule.changed")] ScheduleChanged,
        #[serde(rename = "decision.changed")] DecisionChanged,
        #[serde(rename = "review.changed")] ReviewChanged,
        #[serde(rename = "field.changed")] FieldChanged,
        #[serde(rename = "notification.changed")] NotificationChanged,
        #[serde(rename = "watchers.changed")] WatchersChanged,
        #[serde(rename = "comment.changed")] CommentChanged,
        #[serde(rename = "worker.changed")] WorkerChanged,
        #[serde(rename = "lease.changed")] LeaseChanged,
        #[serde(rename = "reservation.changed")] ReservationChanged,
        #[serde(rename = "device.changed")] DeviceChanged,
        #[serde(rename = "tips.changed")] TipsChanged,
        #[serde(rename = "agent.tool_calls")] AgentToolCalls,
        #[serde(rename = "settings.changed")] SettingsChanged,
    }
}

m! {
    /// One live-update event (SSE and WebSocket `event`).
    pub struct ServerEvent {
        pub r#type: ServerEventType,
        pub project_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_id: Option<String>,
        /// Task-scoped `task.changed`: the status after the change.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<Status>,
        /// `task.changed` with `status`: the status before.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub from: Option<Status>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub question_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub activity: Option<ActivityHint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub webhook_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub user_id: Option<String>,
        /// `lease.changed`: the lease name.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub device_id: Option<String>,
        /// `tips.changed`: the report's day.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub day: Option<String>,
        /// `agent.tool_calls`: the agent whose call buffer got new calls.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub agent_id: Option<String>,
    }
}

impl ServerEvent {
    /// An event with only `type` and `projectId` set (the other fields are filled with struct update syntax).
    pub fn new(r#type: ServerEventType, project_id: impl Into<String>) -> Self {
        Self {
            r#type,
            project_id: project_id.into(),
            task_id: None,
            subtask_id: None,
            status: None,
            from: None,
            question_id: None,
            activity: None,
            webhook_id: None,
            user_id: None,
            name: None,
            device_id: None,
            day: None,
            agent_id: None,
        }
    }
}

// ===========================================================================
// Project leases (CONTRACT "Project leases")
// ===========================================================================

pub const LEASE_NAME_RE: &str = r"^[a-z0-9][a-z0-9._-]{0,63}$";
pub const LEASE_TTL_DEFAULT_SECONDS: u32 = 1800;
pub const LEASE_TTL_MIN_SECONDS: u32 = 10;
pub const LEASE_TTL_MAX_SECONDS: u32 = 7200;
pub const LEASE_WAIT_MAX_SECONDS: u32 = 120;
/// A waiter that has not called acquire again for this long leaves the queue.
pub const LEASE_WAITER_TTL_SECONDS: u32 = 180;
pub const LEASE_RELEASE_REASONS: &[&str] = &["released", "expired", "stale", "forced"];

static LEASE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(LEASE_NAME_RE).unwrap());
pub fn validate_lease_name(s: &str) -> Check {
    re_match(&LEASE_NAME, s)
}
fn validate_lease_ttl(t: Option<u32>) -> Check {
    t.map_or(Ok(()), |t| {
        num_range(t, LEASE_TTL_MIN_SECONDS, LEASE_TTL_MAX_SECONDS)
    })
}

en! {
    #[serde(rename_all = "lowercase")]
    pub enum LeaseReleaseReason { Released, Expired, Stale, Forced }
}

m! {
    pub struct LeaseAgentRef { pub id: String, pub name: String, pub stale_at: Option<String> }
    pub struct LeaseHolder {
        pub agent_id: String,
        pub agent: Option<LeaseAgentRef>,
        pub task_id: Option<String>,
        pub task_key: Option<String>,
        pub note: Option<String>,
        pub ttl_seconds: i64,
        pub acquired_at: String,
        pub renewed_at: String,
        pub expires_at: String,
    }
    pub struct LeaseWaiter {
        pub agent_id: String,
        pub agent: Option<LeaseAgentRef>,
        pub task_id: Option<String>,
        pub task_key: Option<String>,
        pub note: Option<String>,
        pub enqueued_at: String,
        pub seen_at: String,
        /// 1-based.
        pub position: u32,
    }
    pub struct LeaseState {
        pub project_id: String,
        pub name: String,
        pub holder: Option<LeaseHolder>,
        pub queue: Vec<LeaseWaiter>,
    }
    /// Every name with a live holder or live waiters, sorted by name.
    pub struct ListLeasesResult { pub leases: Vec<LeaseState> }

    pub struct AcquireLeaseInput {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(range(min = 10))]
        pub ttl_seconds: Option<u32>,
        #[serde(default)]
        pub wait: bool,
        #[serde(default)]
        pub timeout_sec: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub note: Option<String>,
    }
    pub struct AcquireLeaseResult {
        pub acquired: bool,
        pub state: LeaseState,
        /// 1-based queue position while waiting; null when acquired or not queued.
        pub position: Option<u32>,
    }
    pub struct RenewLeaseInput {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(range(min = 10))]
        pub ttl_seconds: Option<u32>,
        /// REST only: a host process renews for the holder, so the lease outlives a removed or stale agent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub process_bound: Option<bool>,
        /// REST only: the holder's `acquiredAt` this call is meant for; another acquisition is a conflict.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub acquired_at: Option<String>,
    }
    pub struct RenewLeaseResult { pub state: LeaseState }
    pub struct ReleaseLeaseInput {
        pub name: String,
        /// REST only, as in `RenewLeaseInput`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub acquired_at: Option<String>,
    }
    pub struct ReleaseLeaseResult {
        pub released: bool,
        /// The caller left the queue (it was a waiter).
        pub left: bool,
        pub state: LeaseState,
    }
}
pub fn validate_acquire_lease(v: &AcquireLeaseInput) -> Check {
    let mut a = Acc::new();
    a.add("name", validate_lease_name(&v.name));
    a.add("ttlSeconds", validate_lease_ttl(v.ttl_seconds));
    a.add(
        "timeoutSec",
        num_range(v.timeout_sec, 0, LEASE_WAIT_MAX_SECONDS),
    );
    if let Some(t) = &v.task_id {
        a.add("taskId", id_check(t));
    }
    if let Some(n) = &v.note {
        a.add("note", str_len(n, 0, 500));
    }
    a.finish()
}
pub fn validate_renew_lease(v: &RenewLeaseInput) -> Check {
    let mut a = Acc::new();
    a.add("name", validate_lease_name(&v.name));
    a.add("ttlSeconds", validate_lease_ttl(v.ttl_seconds));
    a.finish()
}
pub fn validate_release_lease(v: &ReleaseLeaseInput) -> Check {
    validate_lease_name(&v.name).at("name")
}

// ===========================================================================
// Number reservations (CONTRACT "Number reservations")
// ===========================================================================

pub const COUNTER_NAME_RE: &str = r"^[a-z][a-z0-9-]{0,39}$";
/// Max `count` of one `reserve_number` call.
pub const RESERVE_COUNT_MAX: u32 = 20;
/// `COUNTER_PRESETS`: kind + zero-pad width of the well-known counters.
pub fn counter_preset(name: &str) -> Option<(CounterKind, u32)> {
    match name {
        "migration" => Some((CounterKind::Int, 4)),
        "protocol" => Some((CounterKind::Int, 0)),
        "plugin-version" => Some((CounterKind::Semver, 0)),
        _ => None,
    }
}
static COUNTER_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(COUNTER_NAME_RE).unwrap());
pub fn validate_counter_name(s: &str) -> Check {
    re_match(&COUNTER_NAME, s)
}

en! {
    #[serde(rename_all = "lowercase")]
    pub enum CounterKind { Int, Semver }
    #[serde(rename_all = "lowercase")]
    pub enum CounterBump { Major, Minor, Patch }
    #[serde(rename_all = "lowercase")]
    pub enum ReservationStatus { Active, Released }
    /// Why a reservation was released.
    #[serde(rename_all = "snake_case")]
    pub enum ReservationReleaseReason { Released, Superseded, Merged, TaskDone, TaskDeleted }
}

m! {
    pub struct NumberReservation {
        pub id: String,
        pub project_id: String,
        pub counter: String,
        pub value: String,
        pub task_id: Option<String>,
        pub task_key: Option<String>,
        pub agent: Option<LeaseAgentRef>,
        pub user_id: Option<String>,
        pub note: Option<String>,
        pub status: ReservationStatus,
        pub release_reason: Option<ReservationReleaseReason>,
        pub created_at: String,
        pub released_at: Option<String>,
    }
    pub struct CounterState {
        pub name: String,
        pub kind: CounterKind,
        pub width: u32,
        pub floor: Option<String>,
        /// max(floor, active values).
        pub current: Option<String>,
        /// What a reserve would give now with the default bump.
        pub next: Option<String>,
        pub reservations: Vec<NumberReservation>,
    }
    pub struct ListReservationsInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub counter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_released: Option<bool>,
    }
    pub struct ListReservationsResult { pub counters: Vec<CounterState> }
    pub struct ReserveNumberInput {
        pub counter: String,
        /// Task id or key the number is reserved for.
        pub task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub floor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub bump: Option<CounterBump>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(range(min = 1))]
        pub count: Option<u32>,
    }
    pub struct ReserveNumberResult {
        pub reservation: NumberReservation,
        pub values: Vec<String>,
        pub reused: bool,
        pub superseded: Option<NumberReservation>,
        pub counter: CounterState,
    }
    pub struct ReleaseReservationInput { pub reservation_id: String }
    pub struct ReleaseReservationResult { pub reservation: NumberReservation }
}
pub fn validate_list_reservations(v: &ListReservationsInput) -> Check {
    v.counter
        .as_deref()
        .map_or(Ok(()), validate_counter_name)
        .at("counter")
}
pub fn validate_release_reservation(v: &ReleaseReservationInput) -> Check {
    id_check(&v.reservation_id).at("reservationId")
}
pub fn validate_reserve_number(v: &ReserveNumberInput) -> Check {
    let mut a = Acc::new();
    a.add("counter", validate_counter_name(&v.counter));
    a.add("taskId", id_check(&v.task_id));
    if let Some(f) = &v.floor {
        a.add("floor", str_len(f, 1, 40));
    }
    if let Some(n) = &v.note {
        a.add("note", str_len(n, 0, 500));
    }
    if let Some(c) = v.count {
        a.add("count", num_range(c, 1, RESERVE_COUNT_MAX));
    }
    a.finish()
}

// ===========================================================================
// Advisory path reservations
// ===========================================================================

pub const RESERVE_PATHS_MAX: usize = 50;
pub const PATH_PATTERN_MAX: usize = 500;

m! {
    pub struct PathReservation {
        pub id: String,
        pub task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub task_key: Option<String>,
        pub project_id: String,
        pub agent_id: Option<String>,
        pub pattern: String,
        pub created_at: String,
    }
    pub struct ReservePathsInput { pub paths: Vec<String> }
    /// `paths` omitted = release every reservation of the task.
    pub struct ReleasePathsInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub paths: Option<Vec<String>>,
    }
    /// A reserved pattern overlaps another open task's reservation: a warning only.
    pub struct PathConflictWarning {
        pub pattern: String,
        pub other_task_id: String,
        pub other_task_key: Option<String>,
        pub other_pattern: String,
        pub message: String,
    }
    pub struct ReservePathsResult {
        pub reservations: Vec<PathReservation>,
        pub warnings: Vec<PathConflictWarning>,
    }
}
/// `z.array(PathPatternSchema).min(min).max(50)`: the array check first, then every element.
fn validate_path_patterns(p: &[String], min: usize) -> Check {
    let mut a = Acc::new();
    for (i, s) in p.iter().enumerate() {
        a.add(i as u64, str_len(s.trim(), 1, PATH_PATTERN_MAX));
    }
    a.add_root(arr_len(p.len(), min, RESERVE_PATHS_MAX));
    a.finish()
}
pub fn validate_reserve_paths(v: &ReservePathsInput) -> Check {
    validate_path_patterns(&v.paths, 1).at("paths")
}
pub fn validate_release_paths(v: &ReleasePathsInput) -> Check {
    v.paths
        .as_deref()
        .map_or(Ok(()), |p| validate_path_patterns(p, 0))
        .at("paths")
}

// ===========================================================================
// WebSocket live-update contract (`GET /api/ws`)
// ===========================================================================

pub const AWM_WS_PROTOCOL: &str = "awm.v1";
pub const AWM_WS_VERSION: u32 = 1;
pub const WS_CLOSE_PROTOCOL_ERROR: u16 = 1002;
pub const WS_CLOSE_SERVICE_RESTART: u16 = 1012;
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;
pub const WS_CLOSE_TOO_MANY: u16 = 4429;
pub const WS_RESUME_BUFFER_MAX: usize = 1000;
pub const WS_RESUME_BUFFER_MS: u64 = 5 * 60_000;
pub const WS_HEARTBEAT_MS: u64 = 25_000;
pub const WS_ACCESS_TTL_MS: u64 = 10_000;
pub const WS_RPC_MAX_INFLIGHT: usize = 16;
pub const WS_RPC_MAX_PATH: usize = 2048;
pub const WS_MAX_FRAME_CHARS: usize = 65_536;
pub const WS_RPC_REQUEST_HEADERS: &[&str] = &["accept", "if-none-match"];
pub const WS_RPC_RESPONSE_HEADERS: &[&str] = &["etag", "retry-after", "last-modified"];

en! {
    /// The literal `"*"` of `subscribe.projects`.
    pub enum AllProjects {
        #[serde(rename = "*")]
        All,
    }
}
/// `subscribe.projects`: project ids, or `"*"` for all.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum WsProjects {
    Ids(Vec<String>),
    All(AllProjects),
}

/// Client -> server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum WsClientMessage {
    Subscribe {
        projects: WsProjects,
        /// Also deliver hinted `activity.added` events from every project.
        hints: bool,
    },
    Ping,
    Resume {
        instance_id: String,
        seq: u64,
    },
    /// A read over the socket, answered by `res` with the same `id`.
    Req {
        id: String,
        method: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        headers: Option<BTreeMap<String, String>>,
    },
}
pub fn validate_ws_client_message(m: &WsClientMessage) -> Check {
    let mut a = Acc::new();
    match m {
        WsClientMessage::Subscribe {
            projects: WsProjects::Ids(ids),
            ..
        } => {
            // `z.union([z.array(z.string().min(1)), z.literal('*')])`: one `invalid_union` issue.
            let mut branch = Acc::new();
            for (i, s) in ids.iter().enumerate() {
                branch.add(i as u64, id_check(s));
            }
            if let Err(e) = branch.finish() {
                let literal = issues::invalid_option(&["*"]).issues;
                let mut issue = crate::errors::Issue::custom(Vec::new(), "Invalid input");
                issue.code = "invalid_union".into();
                issue.extra.insert(
                    "errors".into(),
                    json!([
                        serde_json::to_value(&e.issues).unwrap_or_default(),
                        serde_json::to_value(&literal).unwrap_or_default()
                    ]),
                );
                a.add("projects", Err(ValidationError::one(issue)));
            }
        }
        WsClientMessage::Resume { instance_id, .. } => {
            a.add("instanceId", id_check(instance_id));
        }
        WsClientMessage::Req {
            id,
            method,
            path,
            headers,
        } => {
            a.add("id", str_len(id, 1, 64));
            a.add("method", str_len(method, 1, 16));
            a.add("path", str_len(path, 1, WS_RPC_MAX_PATH));
            for (name, v) in headers.iter().flatten() {
                a.add("headers", str_len(v, 0, 1024).at(name.as_str()));
            }
        }
        _ => {}
    }
    a.finish()
}
m! {
    /// `hello.features`.
    pub struct WsFeatures {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub reads: Option<bool>,
    }
}
/// Server -> client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum WsServerMessage {
    Hello {
        v: u32,
        /// Random per server process; a changed id means `seq` restarted.
        instance_id: String,
        seq: u64,
        server_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        features: Option<WsFeatures>,
    },
    Event {
        seq: u64,
        event: ServerEvent,
    },
    /// Replay impossible: the client invalidates everything.
    Resync {
        reason: String,
    },
    Pong,
    Error {
        code: String,
        message: String,
    },
    /// The answer to `req` `id`.
    Res {
        id: String,
        status: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        headers: Option<BTreeMap<String, String>>,
        #[serde(default)]
        body: Value,
    },
}
pub fn validate_ws_server_message(m: &WsServerMessage) -> Check {
    let mut a = Acc::new();
    match m {
        WsServerMessage::Hello { v, instance_id, .. } => {
            a.add("v", issues::positive(f64::from(*v)));
            a.add("instanceId", id_check(instance_id));
        }
        WsServerMessage::Res { id, status, .. } => {
            a.add("id", id_check(id));
            a.add("status", num_range(*status, 100, 599));
        }
        _ => {}
    }
    a.finish()
}
/// Agent is considered "live" if it called the server within this window.
pub const AGENT_LIVE_WINDOW_MS: u64 = 2 * 60 * 1000;
/// Default stale threshold.
pub const AGENT_STALE_AFTER_MS: u64 = 15 * 60 * 1000;
/// Statuses whose tasks are never orphaned.
pub const NOT_ORPHANABLE_STATUSES: &[&str] = &["done", "in_review"];
/// Task statuses `claim_task` accepts.
pub const CLAIMABLE_STATUSES: &[&str] = &["todo", "in_progress"];

// ===========================================================================
// GitHub issues (CONTRACT "GitHub integration")
// ===========================================================================

pub const GITHUB_TITLE_MAX: usize = 300;
pub const GITHUB_BODY_MAX: usize = 10_000;
pub const GITHUB_IMPORT_NUMBERS_MAX: usize = 50;
pub const GITHUB_ISSUE_STATES: &[&str] = &["open", "closed", "all"];

en! {
    #[serde(rename_all = "lowercase")]
    pub enum GithubIssueStateFilter { Open, Closed, All }
    #[serde(rename_all = "lowercase")]
    pub enum GithubIssueState { Open, Closed }
    #[serde(rename_all = "lowercase")]
    pub enum GithubTokenSource { Env, Gh }
}
impl Default for GithubIssueStateFilter {
    fn default() -> Self {
        Self::Open
    }
}

m! {
    /// Parsed `externalRef` (`provider` is always `github`).
    pub struct ExternalRef { pub provider: String, pub repo: String, pub number: u64, pub url: String }
    pub struct GithubIssueSummary {
        pub number: i64,
        pub title: String,
        pub state: GithubIssueState,
        pub labels: Vec<String>,
        pub url: String,
        pub updated_at: String,
        pub task_id: Option<String>,
    }
    /// `GET /api/projects/:id/github/issues` query (`labels` = comma-separated).
    pub struct ListGithubIssuesQuery {
        #[serde(default)]
        pub state: GithubIssueStateFilter,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<String>,
        #[serde(default = "d50")]
        #[schemars(range(min = 1))]
        pub limit: u32,
    }
    /// `POST /api/projects/:id/github/import`: `numbers` wins over the filters.
    pub struct ImportGithubIssuesInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub numbers: Option<Vec<i64>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub state: Option<GithubIssueStateFilter>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(range(min = 1))]
        pub limit: Option<u32>,
    }
    pub struct GithubImportRef { pub number: i64, pub task_id: String }
    pub struct GithubImportError { pub number: i64, pub error: String }
    pub struct ImportGithubIssuesResult {
        pub created: Vec<GithubImportRef>,
        pub skipped: Vec<GithubImportRef>,
        pub errors: Vec<GithubImportError>,
    }
    /// `GET /api/github/status`; never contains the token.
    pub struct GithubStatus {
        pub enabled: bool,
        pub configured: bool,
        pub token_source: Option<GithubTokenSource>,
        pub reason: Option<String>,
    }
    pub struct SyncPrsLinked {
        pub task_id: String,
        pub key: String,
        pub url: String,
        pub matched_in: PrMatchedIn,
    }
    /// `POST /api/projects/:id/prs/sync` response.
    pub struct SyncPrsResult {
        pub checked: u32,
        pub linked: Vec<SyncPrsLinked>,
        pub skipped: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub disabled: Option<bool>,
    }
}
pub fn validate_list_github_issues_query(v: &ListGithubIssuesQuery) -> Check {
    let mut a = Acc::new();
    if let Some(l) = &v.labels {
        a.add("labels", str_len(l.trim(), 0, 500));
    }
    a.add("limit", num_range(v.limit, 1, 100));
    a.finish()
}
pub fn validate_import_github_issues(v: &ImportGithubIssuesInput) -> Check {
    let mut a = Acc::new();
    // zod parses the elements first, then the array's own min / max
    if let Some(n) = &v.numbers {
        for (i, x) in n.iter().enumerate() {
            a.add("numbers", num_range(*x, 1, i64::MAX).at(i as u64));
        }
        a.add("numbers", arr_len(n.len(), 1, GITHUB_IMPORT_NUMBERS_MAX));
    }
    if let Some(l) = &v.labels {
        for (i, s) in l.iter().enumerate() {
            a.add("labels", str_len(s.trim(), 1, 100).at(i as u64));
        }
        a.add("labels", arr_len(l.len(), 0, 10));
    }
    if let Some(l) = v.limit {
        a.add("limit", num_range(l, 1, 100));
    }
    a.finish()
}

// ===========================================================================
// Board review (CONTRACT "Board review")
// ===========================================================================

pub const REVIEW_FINDING_KINDS: &[&str] = &[
    "stale_in_progress",
    "thin_todo",
    "duplicate_title",
    "orphaned",
    "old_question",
    "overdue_milestone",
    "unassigned_in_progress",
];
pub const DEFAULT_REVIEW_STALE_DAYS: u32 = 3;
/// Days after which a todo task of a stale or removed agent is unassigned.
pub const DEFAULT_UNASSIGN_DAYS: u32 = 3;
pub const DEFAULT_REVIEW_QUESTION_DAYS: u32 = 2;
pub const DEFAULT_REVIEW_MIN_STEPS: u32 = 2;
pub const DEFAULT_REVIEW_DUPLICATE_THRESHOLD: f64 = 0.8;
/// Cron of the review schedule when none was saved (weekdays 08:00).
pub const DEFAULT_REVIEW_CRON: &str = "0 8 * * 1-5";
/// `REVIEW_LIMITS`.
pub mod review_limits {
    pub const LIST_MAX: usize = 20;
    pub const TEXT_MAX: usize = 200;
    pub const MAX_TASKS: usize = 1000;
}

en! {
    #[serde(rename_all = "snake_case")]
    pub enum ReviewFindingKind { StaleInProgress, ThinTodo, DuplicateTitle, Orphaned, OldQuestion, OverdueMilestone, UnassignedInProgress }
}
fn d_stale() -> u32 {
    DEFAULT_REVIEW_STALE_DAYS
}
fn d_unassign() -> u32 {
    DEFAULT_UNASSIGN_DAYS
}
fn d_question() -> u32 {
    DEFAULT_REVIEW_QUESTION_DAYS
}
fn d_steps() -> u32 {
    DEFAULT_REVIEW_MIN_STEPS
}
fn d_dup() -> f64 {
    DEFAULT_REVIEW_DUPLICATE_THRESHOLD
}
fn d_cron() -> String {
    DEFAULT_REVIEW_CRON.into()
}
fn d_true() -> bool {
    true
}

m! {
    /// Heuristic thresholds (days 1..90, minSteps 0..10, duplicateThreshold 0.5..1); omitted = the default.
    pub struct ReviewThresholds {
        #[serde(default = "d_stale")]
        pub stale_days: u32,
        #[serde(default = "d_question")]
        pub question_days: u32,
        #[serde(default = "d_steps")]
        pub min_steps: u32,
        #[serde(default = "d_dup")]
        #[serde(serialize_with = "crate::js_num::f64")]
        pub duplicate_threshold: f64,
    }
    /// One finding. `taskId` is null for milestone-level findings.
    pub struct ReviewFinding {
        pub kind: ReviewFindingKind,
        pub task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub task_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub milestone_id: Option<String>,
        pub title: String,
        pub detail: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub age_days: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub other_task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub other_title: Option<String>,
        /// `duplicate_title`: title similarity 0..1.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub score: Option<f64>,
    }
    pub struct ReviewFindings { pub total: u32, pub items: Vec<ReviewFinding> }
    /// Board review of one project at `generatedAt`.
    pub struct ReviewReport {
        pub project: IdName,
        pub generated_at: String,
        pub settings: ReviewThresholds,
        /// Findings per kind (every kind present).
        pub counts: BTreeMap<String, u32>,
        pub total: u32,
        pub findings: ReviewFindings,
    }
    /// `GET /api/projects/:id/review` query.
    pub struct ReviewQuery {
        #[serde(default = "d_json")]
        pub format: ExportFormat,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub stale_days: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub question_days: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub min_steps: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub duplicate_threshold: Option<f64>,
    }
    /// `PUT /api/projects/:id/review-settings`.
    pub struct SetReviewSettingsInput {
        #[serde(flatten)]
        pub thresholds: ReviewThresholds,
        /// Unassign a todo task of an agent stale or removed for this many days (1..90; also with `enabled` false).
        #[serde(default = "d_unassign")]
        pub unassign_days: u32,
        pub enabled: bool,
        #[serde(default = "d_cron")]
        pub cron: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub timezone: Option<String>,
        #[serde(default)]
        pub allow_proposals: bool,
        #[serde(default = "d_true")]
        pub post_message: bool,
    }
    pub struct ReviewSettings {
        pub project_id: String,
        pub enabled: bool,
        pub cron: String,
        pub timezone: String,
        pub stale_days: i64,
        pub question_days: i64,
        pub min_steps: i64,
        #[serde(serialize_with = "crate::js_num::f64")]
        pub duplicate_threshold: f64,
        pub unassign_days: i64,
        pub allow_proposals: bool,
        pub post_message: bool,
        pub last_run_at: Option<String>,
        pub next_run_at: Option<String>,
        pub last_result: Option<ReviewReport>,
        pub consecutive_failures: u32,
        pub last_error: Option<String>,
        pub last_failed_at: Option<String>,
        pub created_at: Option<String>,
        pub updated_at: Option<String>,
    }
    /// `POST /api/projects/:id/review/run`.
    pub struct RunReviewResult { pub report: ReviewReport, pub message_id: Option<String> }
}
fn d_json() -> ExportFormat {
    ExportFormat::Json
}
impl Default for ReviewThresholds {
    fn default() -> Self {
        Self {
            stale_days: d_stale(),
            question_days: d_question(),
            min_steps: d_steps(),
            duplicate_threshold: d_dup(),
        }
    }
}
/// `CronExpression`: trimmed 1..200, then `cronProblem` (both reported, as zod runs every check).
fn cron_expression_check(s: &str) -> Check {
    let t = s.trim();
    let mut a = Acc::new();
    a.add_root(str_len(t, 1, 200));
    if let Some(p) = crate::helpers::cron::cron_problem(t) {
        a.add_root(Err(custom(p)));
    }
    a.finish()
}
/// `TimeZoneName`: trimmed 1..64, then a known IANA name.
fn time_zone_check(s: &str) -> Check {
    let t = s.trim();
    let mut a = Acc::new();
    a.add_root(str_len(t, 1, 64));
    if !crate::helpers::cron::is_valid_time_zone(t) {
        a.add_root(Err(custom(
            "Unknown time zone (use an IANA name such as UTC or Europe/Warsaw)",
        )));
    }
    a.finish()
}
pub fn validate_review_thresholds(v: &ReviewThresholds) -> Check {
    let mut a = Acc::new();
    a.add("staleDays", num_range(v.stale_days, 1, 90));
    a.add("questionDays", num_range(v.question_days, 1, 90));
    a.add("minSteps", num_range(v.min_steps, 0, 10));
    a.add(
        "duplicateThreshold",
        num_range(v.duplicate_threshold, 0.5, 1.0),
    );
    a.finish()
}
pub fn validate_review_query(v: &ReviewQuery) -> Check {
    let mut a = Acc::new();
    for (key, x, lo, hi, int) in [
        ("staleDays", v.stale_days, 1.0, 90.0, true),
        ("questionDays", v.question_days, 1.0, 90.0, true),
        ("minSteps", v.min_steps, 0.0, 10.0, true),
        ("duplicateThreshold", v.duplicate_threshold, 0.5, 1.0, false),
    ] {
        if let Some(x) = x {
            if int && x.fract() != 0.0 {
                a.add(key, Err(issues::invalid_type("int", "number")));
            } else {
                a.add(key, num_range(x, lo, hi));
            }
        }
    }
    a.finish()
}
/// Thresholds, then `cron` and `timezone` (`CronExpression`, `TimeZoneName`).
pub fn validate_set_review_settings(v: &SetReviewSettingsInput) -> Check {
    let mut a = Acc::new();
    a.add_root(validate_review_thresholds(&v.thresholds));
    a.add("unassignDays", num_range(v.unassign_days, 1, 90));
    a.add("cron", cron_expression_check(&v.cron));
    if let Some(t) = &v.timezone {
        a.add("timezone", time_zone_check(t));
    }
    a.finish()
}

// ===========================================================================
// Project digest (CONTRACT "Project digest") and change summary
// ===========================================================================

pub mod digest_limits {
    pub const LIST_MAX: usize = 20;
    pub const TEXT_MAX: usize = 200;
    pub const MARKDOWN_MAX: usize = 16_000;
    pub const DEFAULT_DAYS: u32 = 7;
}
/// `CHANGES_LIMITS`.
pub mod changes_limits {
    pub const MAX_DAYS: u32 = 30;
    pub const DEFAULT_HOURS: u32 = 24;
}

m! {
    /// `GET /api/projects/:id/digest` query. `since` must not be after `until` (checked by the service via
    /// `resolveChangelogRange`).
    pub struct DigestQuery {
        #[serde(default = "d_json")]
        pub format: ExportFormat,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub until: Option<String>,
    }
    /// `{ total, items }` section of a digest.
    pub struct DigestSection<T> { pub total: u32, pub items: Vec<T> }
    pub struct DigestClosed {
        pub task_id: String,
        pub title: String,
        pub completed_at: String,
        pub completed_by: Option<String>,
        pub summary: Option<String>,
        pub remaining: String,
        pub commits: u32,
    }
    pub struct DigestOpened { pub task_id: String, pub title: String, pub status: Status, pub created_at: String }
    pub struct DigestBlocked {
        pub task_id: String,
        pub subtask_id: Option<String>,
        pub title: String,
        pub task_title: String,
        pub reason: Option<String>,
        pub agent_name: Option<String>,
    }
    pub struct DigestQuestion {
        pub question_id: String,
        pub task_id: String,
        pub task_title: String,
        pub question: String,
        pub asked_by: Option<String>,
        pub asked_at: String,
    }
    pub struct DigestInReview {
        pub task_id: String,
        pub title: String,
        pub agent_name: Option<String>,
        pub summary: Option<String>,
        pub updated_at: String,
        pub waiting_since: String,
    }
    pub struct DigestOrphaned { pub task_id: String, pub title: String, pub agent_name: String, pub stale_since: String }
    pub struct DigestOverdue {
        pub task_id: String,
        pub title: String,
        pub due_date: String,
        pub days_overdue: u32,
        pub agent_name: Option<String>,
    }
    pub struct DigestActiveSprint {
        pub name: String,
        pub start_date: String,
        pub end_date: String,
        pub days_left: u32,
        pub stats: SprintStats,
    }
    pub struct DigestCompletedSprint { pub name: String, pub completed_at: String, pub stats: SprintCompletedStats }
    pub struct DigestAgent { pub agent_id: String, pub name: String, pub changes: u32, pub tasks_closed: u32, pub commits: u32 }
    /// Report of one project over `[since, until]` plus the board's state at `generatedAt`.
    pub struct ProjectDigest {
        pub project: IdName,
        pub since: String,
        pub until: String,
        pub generated_at: String,
        /// USD cost estimate; null = nothing priced; absent in older servers.
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::dopt::serialize")]
        pub cost_usd: Option<Option<f64>>,
        #[schemars(with = "BTreeMap<String, u32>")]
        pub status_counts: BTreeMap<Status, u32>,
        pub closed: DigestSection<DigestClosed>,
        pub opened: DigestSection<DigestOpened>,
        pub blocked: DigestSection<DigestBlocked>,
        pub questions: DigestSection<DigestQuestion>,
        pub in_review: DigestSection<DigestInReview>,
        pub orphaned: DigestSection<DigestOrphaned>,
        pub overdue: DigestSection<DigestOverdue>,
        pub active_sprint: Option<DigestActiveSprint>,
        pub completed_sprints: DigestSection<DigestCompletedSprint>,
        pub agents: DigestSection<DigestAgent>,
        /// Live board review; null / absent when the project has no review settings.
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub review: Option<Option<ReviewReport>>,
    }
    /// `GET /api/projects/:id/changes` query: `since` is an ISO-8601 datetime.
    pub struct ChangesQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<String>,
    }
    pub struct ChangeMetric {
        #[serde(serialize_with = "crate::js_num::f64")]
        pub current: f64,
        /// null = not reconstructable.
        #[serde(serialize_with = "crate::js_num::opt")]
        pub previous: Option<f64>,
    }
    pub struct ProjectChanges {
        pub project_id: String,
        pub since: String,
        pub until: String,
        pub previous_since: String,
        pub done: ChangeMetric,
        pub new_questions: ChangeMetric,
        pub blocked: ChangeMetric,
        pub in_review: ChangeMetric,
        pub orphaned: ChangeMetric,
        pub cost_usd: ChangeMetric,
    }
    /// `PUT /api/projects/:id/digest-settings` (cron / time zone checks live in helpers).
    pub struct SetProjectDigestInput {
        pub cron: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub timezone: Option<String>,
        pub webhook_id: String,
    }
}
/// Who receives the project digest: its webhook, or a user by email.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DigestRecipient {
    Webhook { id: String, name: String },
    User { id: String, name: String },
}
en! {
    #[serde(rename_all = "snake_case")]
    pub enum DigestNoticeReason { WebhookDeleted }
}
m! {
    /// The project's digest schedule.
    pub struct ProjectDigestSettings {
        pub project_id: String,
        pub cron: String,
        pub timezone: String,
        pub webhook_id: String,
        pub webhook_name: String,
        pub last_run_at: String,
        pub next_run_at: Option<String>,
        pub consecutive_failures: u32,
        pub last_error: Option<String>,
        pub last_failed_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub recipients: Option<Vec<DigestRecipient>>,
        pub created_at: String,
        pub updated_at: String,
    }
    pub struct DigestNotice { pub reason: DigestNoticeReason, pub webhook_name: String, pub created_at: String }
    /// `POST /api/projects/:id/digest/send`.
    pub struct SendDigestInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub webhook_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub since: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub until: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub email: Option<bool>,
    }
}

/// zod's `z.iso.date()` pattern.
const ISO_DATE_PATTERN: &str = r"/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))$/";
static ISO_DATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&ISO_DATE_PATTERN[1..ISO_DATE_PATTERN.len() - 1]).unwrap());
/// `z.union([z.iso.date(), z.iso.datetime({ offset: true })])`: a miss is one `invalid_union` issue.
fn date_or_datetime(s: &str) -> Check {
    if ISO_DATE_RE.is_match(s) || iso_datetime(s).is_ok() {
        return Ok(());
    }
    let date = issues::format_fail(
        "date",
        "Invalid ISO date",
        json!({"origin": "string", "pattern": ISO_DATE_PATTERN}),
    );
    let datetime = iso_datetime(s).unwrap_err();
    let mut issue = crate::errors::Issue::custom(Vec::new(), "Invalid input");
    issue.code = "invalid_union".into();
    issue.extra.insert(
        "errors".into(),
        json!([
            serde_json::to_value(&date.issues).unwrap_or_default(),
            serde_json::to_value(&datetime.issues).unwrap_or_default()
        ]),
    );
    Err(ValidationError::one(issue))
}
/// `GET /api/projects/:id/changes`: `since` is an ISO datetime with offset.
pub fn validate_changes_query(v: &ChangesQuery) -> Check {
    let mut a = Acc::new();
    if let Some(s) = &v.since {
        a.add("since", iso_datetime(s));
    }
    a.finish()
}
pub fn validate_set_project_digest(v: &SetProjectDigestInput) -> Check {
    let mut a = Acc::new();
    a.add("cron", cron_expression_check(&v.cron));
    if let Some(t) = &v.timezone {
        a.add("timezone", time_zone_check(t));
    }
    a.add("webhookId", id_check(&v.webhook_id));
    a.finish()
}
pub fn validate_send_digest(v: &SendDigestInput) -> Check {
    let mut a = Acc::new();
    if let Some(w) = &v.webhook_id {
        a.add("webhookId", id_check(w));
    }
    if let Some(s) = &v.since {
        a.add("since", date_or_datetime(s));
    }
    if let Some(s) = &v.until {
        a.add("until", date_or_datetime(s));
    }
    a.finish()
}

// ===========================================================================
// Authentication
// ===========================================================================

pub const AUTH_COOKIE: &str = "awm_token";
pub const AUTH_COOKIE_MAX_AGE_S: u64 = 30 * 24 * 60 * 60;
pub const AUTH_TOKEN_MIN_LENGTH: usize = 16;
pub const AUTH_TOKEN_RE: &str = r"^[\x21-\x7E]+$";

m! {
    /// `POST /api/auth`.
    pub struct AuthLoginInput { pub token: String }
}
pub fn validate_auth_login(v: &AuthLoginInput) -> Check {
    str_len(&v.token, 1, 512).at("token")
}

// ===========================================================================
// Users
// ===========================================================================

pub const USER_ROLES: &[&str] = &["admin", "member", "viewer"];
/// `USER_NAME_MAX` (also defined in model_a's range; mirrored here for the name regex).
const USER_NAME_MAX: usize = 40;
/// Max length of an email address (RFC 5321 path limit).
pub const EMAIL_MAX: usize = 254;

en! {
    #[serde(rename_all = "lowercase")]
    pub enum UserRole { Admin, Member, Viewer }
}
impl Default for UserRole {
    fn default() -> Self {
        Self::Member
    }
}

static USER_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$").unwrap());
/// `UserNameSchema` on the trimmed name.
pub fn validate_user_name(s: &str) -> Check {
    let t = s.trim();
    let mut a = Acc::new();
    a.add_root(str_len(t, 1, USER_NAME_MAX));
    if !USER_NAME.is_match(t) {
        a.add_root(Err(regex_issue(
            r"/^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$/u",
            Some("name may contain letters, digits, \".\", \"_\", \"-\" and single spaces"),
        )));
    }
    a.finish()
}
/// `EmailSchema` on the normalised value.
pub fn validate_email_input(s: &str) -> Check {
    validate_email(&normalize_email(s))
}

m! {
    pub struct User {
        pub id: String,
        pub name: String,
        pub role: UserRole,
        pub is_bootstrap: bool,
        pub created_at: String,
        pub last_seen_at: Option<String>,
        pub deactivated_at: Option<String>,
        pub email: Option<String>,
    }
    /// `POST /api/users`.
    pub struct CreateUserInput {
        pub name: String,
        #[serde(default)]
        pub role: UserRole,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub email: Option<String>,
    }
    /// `PATCH /api/users/:id` (at least one key).
    pub struct UpdateUserInput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub role: Option<UserRole>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub active: Option<bool>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub email: Option<Option<String>>,
    }
    /// `PUT /api/me/email`; null clears it.
    pub struct SetMyEmailInput {
        #[schemars(required, schema_with = "nullable_string_schema")]
        pub email: Option<String>,
    }
    /// `POST /api/users` and `POST /api/users/:id/token`.
    pub struct UserTokenResult { pub user: User, pub token: String, pub login_path: String }
    /// `GET /api/auth/me`.
    pub struct AuthMe {
        pub user: Option<User>,
        pub auth_required: bool,
        pub can_manage_users: bool,
        #[serde(default)]
        pub can_invite: bool,
    }
}
pub fn validate_create_user(v: &CreateUserInput) -> Check {
    let mut a = Acc::new();
    a.add("name", validate_user_name(&v.name));
    if let Some(e) = &v.email {
        a.add("email", validate_email_input(e));
    }
    a.finish()
}
pub fn validate_update_user(v: &UpdateUserInput) -> Check {
    let mut a = Acc::new();
    if let Some(n) = &v.name {
        a.add("name", validate_user_name(n));
    }
    if let Some(Some(e)) = &v.email {
        a.add("email", validate_email_input(e));
    }
    if v.name.is_none() && v.role.is_none() && v.active.is_none() && v.email.is_none() {
        a.add_root(Err(custom("nothing to update")));
    }
    a.finish()
}
pub fn validate_set_my_email(v: &SetMyEmailInput) -> Check {
    v.email
        .as_deref()
        .map_or(Ok(()), validate_email_input)
        .at("email")
}

// ===========================================================================
// Invites
// ===========================================================================

/// How long an invite link stays valid: 7 days.
pub const INVITE_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;
pub const INVITE_STATUSES: &[&str] = &["pending", "accepted", "revoked", "expired"];

en! {
    #[serde(rename_all = "lowercase")]
    pub enum InviteStatus { Pending, Accepted, Revoked, Expired }
}

m! {
    pub struct Invite {
        pub id: String,
        pub role: UserRole,
        pub project_ids: Vec<String>,
        pub projects: Vec<IdName>,
        pub email: Option<String>,
        pub created_by: Option<IdName>,
        pub created_at: String,
        pub expires_at: String,
        pub used_at: Option<String>,
        pub used_by_user_id: Option<String>,
        pub used_by_name: Option<String>,
        pub revoked_at: Option<String>,
        pub status: InviteStatus,
    }
    /// `POST /api/invites`.
    pub struct CreateInviteInput {
        #[serde(default)]
        pub role: UserRole,
        #[serde(default)]
        pub project_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub email: Option<String>,
    }
    pub struct InviteResult {
        pub invite: Invite,
        pub token: String,
        pub link_path: String,
        pub emailed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub email_error: Option<String>,
    }
    pub struct InvitePreviewProject { pub name: String }
    /// `GET /api/invites/:token` (public).
    pub struct InvitePreview {
        pub status: InviteStatus,
        pub role: UserRole,
        pub invited_by: Option<String>,
        pub expires_at: String,
        pub projects: Vec<InvitePreviewProject>,
        pub email: Option<String>,
    }
    /// `POST /api/invites/:token/accept` (public).
    pub struct AcceptInviteInput { pub name: String }
}
/// `POST /api/invites/:token/accept` response: same shape as [`UserTokenResult`].
pub type AcceptInviteResult = UserTokenResult;
pub fn validate_create_invite(v: &CreateInviteInput) -> Check {
    let mut a = Acc::new();
    for (i, id) in v.project_ids.iter().enumerate() {
        a.add("projectIds", id_check(id).at(i as u64));
    }
    a.add("projectIds", arr_len(v.project_ids.len(), 0, 50));
    // z.email() here has no trim / lowercase pipe and no max.
    if let Some(e) = &v.email {
        a.add("email", email_format(e));
    }
    a.finish()
}
pub fn validate_accept_invite(v: &AcceptInviteInput) -> Check {
    validate_user_name(&v.name).at("name")
}

// ===========================================================================
// Devices and forward-auth
// ===========================================================================

pub const DEVICE_STATUSES: &[&str] = &["pending", "approved", "rejected", "revoked"];
pub const DEVICE_TOKEN_PREFIX: &str = "awmd_";
pub const DEVICE_SESSION_TOKEN_PREFIX: &str = "awms_";
pub const DEVICE_COOKIE: &str = "awm_device";
pub const DEVICE_SESSION_COOKIE: &str = "awm_device_session";
pub const DEVICE_REQUEST_COOKIE: &str = "awm_device_request";
pub const DEVICE_COOKIE_MAX_AGE_S: u64 = 400 * 24 * 60 * 60;
pub const DEVICE_REQUEST_COOKIE_MAX_AGE_S: u64 = 7 * 24 * 60 * 60;
pub const DEVICE_SESSION_RENEW_MS: u64 = 30 * 24 * 60 * 60 * 1000;
pub const DEVICE_CODE_TTL_MS: u64 = 60 * 1000;
pub const DEVICE_SEEN_THROTTLE_MS: u64 = 60 * 1000;
pub const DEVICE_PENDING_MAX: usize = 50;
pub const DEVICE_RATE_LIMIT: u32 = 60;
pub const DEVICE_RATE_WINDOW_MS: u64 = 10 * 60 * 1000;
pub const FORWARD_AUTH_DEVICE_HEADER: &str = "X-Awm-Device";
pub const FORWARD_AUTH_USER_HEADER: &str = "X-Awm-User";
pub const DEVICE_HOST_HEADER: &str = "X-Awm-Host";
pub const DEVICE_CLIENT_IP_HEADER: &str = "X-Awm-Client-Ip";
/// Board-wide `ServerEvent.projectId` of `device.changed`.
pub const BOARD_EVENT_PROJECT_ID: &str = "_board";

en! {
    #[serde(rename_all = "lowercase")]
    pub enum DeviceStatus { Pending, Approved, Rejected, Revoked }
    /// `DeviceRequestState.status`: a device status or `none`.
    #[serde(rename_all = "lowercase")]
    pub enum DeviceRequestStatus { None, Pending, Approved, Rejected, Revoked }
}

m! {
    pub struct DeviceSession {
        pub id: String,
        pub host: String,
        pub created_at: String,
        pub last_seen_at: Option<String>,
        pub last_ip: Option<String>,
        pub revoked_at: Option<String>,
    }
    pub struct Device {
        pub id: String,
        pub name: String,
        pub status: DeviceStatus,
        pub user: Option<IdName>,
        pub approved_by: Option<IdName>,
        pub created_at: String,
        pub approved_at: Option<String>,
        pub token_issued_at: Option<String>,
        pub rejected_at: Option<String>,
        pub revoked_at: Option<String>,
        pub last_seen_at: Option<String>,
        pub last_ip: Option<String>,
        pub user_agent: Option<String>,
        pub sessions: Vec<DeviceSession>,
    }
    pub struct DeviceList { pub devices: Vec<Device> }
    /// `POST /api/devices/request` (public).
    pub struct CreateDeviceRequestInput { pub name: String }
    pub struct DeviceRequestState {
        pub status: DeviceRequestStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub device_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub connected: Option<bool>,
    }
    /// `POST /api/devices/:id/approve`: omitted / null = the approving user.
    pub struct ApproveDeviceInput {
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub user_id: Option<Option<String>>,
    }
    /// `PATCH /api/devices/:id`.
    pub struct UpdateDeviceInput { pub name: String }
}
fn nullable_string_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({"type": ["string", "null"]})
}
/// `DeviceNameSchema` (trimmed, 1..60).
pub fn validate_device_name(s: &str) -> Check {
    let t = s.trim();
    if t.is_empty() {
        return with_message(str_len(t, 1, 60), "Device name is required");
    }
    with_message(
        str_len(t, 1, 60),
        "Device name is too long (max 60 characters)",
    )
}
pub fn validate_create_device_request(v: &CreateDeviceRequestInput) -> Check {
    validate_device_name(&v.name).at("name")
}
pub fn validate_update_device(v: &UpdateDeviceInput) -> Check {
    validate_device_name(&v.name).at("name")
}
pub fn validate_approve_device(v: &ApproveDeviceInput) -> Check {
    match &v.user_id {
        Some(Some(u)) => id_check(u).at("userId"),
        _ => Ok(()),
    }
}

// ===========================================================================
// Email
// ===========================================================================

pub const MAIL_KINDS: &[&str] = &["notification", "digest", "test", "message"];
pub const MAIL_STATUSES: &[&str] = &["pending", "sent", "failed"];
pub const MAIL_RETRY_DELAYS_MS: [u64; 4] = [60_000, 300_000, 1_800_000, 7_200_000];
pub const MAIL_DELIVERIES_LIMIT_MAX: u32 = 200;
/// `MAIL_LIMITS`.
pub mod mail_limits {
    pub const BATCH_WINDOW_MS: u64 = 120_000;
    pub const MAX_ITEMS_PER_MAIL: usize = 20;
    pub const MAX_ATTEMPTS: u32 = 5;
    pub const RETENTION_DAYS: u32 = 30;
    pub const TEST_COOLDOWN_MS: u64 = 60_000;
}

en! {
    #[serde(rename_all = "lowercase")]
    pub enum MailKind { Notification, Digest, Test, Message }
    #[serde(rename_all = "lowercase")]
    pub enum MailDeliveryStatus { Pending, Sent, Failed }
}

m! {
    /// Payload of a `notification` row.
    pub struct MailNotificationItem {
        pub title: String,
        pub body: String,
        pub url: String,
        pub kind: NotifyKind,
        pub reason: NotificationReason,
        pub project_name: Option<String>,
        pub actor_name: Option<String>,
    }
    /// `GET /api/mail` (admin); never credentials.
    pub struct MailStatus {
        pub enabled: bool,
        pub from: Option<String>,
        pub host: Option<String>,
        pub port: Option<i64>,
        pub secure: bool,
        pub pending: i64,
        pub failed_last24h: i64,
    }
    pub struct MailDelivery {
        pub id: String,
        pub user_id: Option<String>,
        pub user_name: Option<String>,
        pub to_email: String,
        pub kind: MailKind,
        pub project_id: Option<String>,
        pub subject: String,
        pub status: MailDeliveryStatus,
        pub attempts: i64,
        pub error: Option<String>,
        pub created_at: String,
        pub sent_at: Option<String>,
    }
    /// `GET /api/mail/deliveries?status=&limit=50&before=<id>`.
    pub struct MailDeliveriesQuery {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<MailDeliveryStatus>,
        #[serde(default = "d50")]
        #[schemars(range(min = 1))]
        pub limit: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub before: Option<String>,
    }
    pub struct MailDeliveriesPage { pub deliveries: Vec<MailDelivery>, pub next_before: Option<String> }
}
pub fn validate_mail_deliveries_query(v: &MailDeliveriesQuery) -> Check {
    let mut a = Acc::new();
    a.add("limit", num_range(v.limit, 1, MAIL_DELIVERIES_LIMIT_MAX));
    if let Some(b) = &v.before {
        a.add("before", id_check(b));
    }
    a.finish()
}

// ===========================================================================
// Project access
// ===========================================================================

pub const PROJECT_MEMBER_ROLES: &[&str] = &["owner", "member"];

en! {
    #[serde(rename_all = "lowercase")]
    pub enum ProjectMemberRole { Owner, Member }
}
impl Default for ProjectMemberRole {
    fn default() -> Self {
        Self::Member
    }
}

m! {
    pub struct ProjectMember {
        pub project_id: String,
        pub user_id: String,
        pub user_name: String,
        pub user_role: UserRole,
        pub active: bool,
        pub role: ProjectMemberRole,
        pub created_at: String,
        pub updated_at: String,
    }
    pub struct ProjectAccess {
        pub project_id: String,
        pub visibility: ProjectVisibility,
        pub members: Vec<ProjectMember>,
        pub my_role: Option<ProjectMemberRole>,
        pub can_manage: bool,
    }
    /// `PATCH /api/projects/:id/access`.
    pub struct SetProjectVisibilityInput { pub visibility: ProjectVisibility }
    /// `PUT /api/projects/:id/members/:userId`.
    pub struct SetProjectMemberInput {
        #[serde(default)]
        pub role: ProjectMemberRole,
    }
    pub struct UserMembership {
        pub user_id: String,
        pub project_id: String,
        pub project_name: String,
        pub role: ProjectMemberRole,
    }
}

// ===========================================================================
// Search
// ===========================================================================

pub const SEARCH_KINDS: &[&str] = &[
    "task",
    "handoff",
    "subtask",
    "note",
    "message",
    "project_notes",
    "decision",
    "document",
    "field",
    "comment",
];
pub const SEARCH_MODES: &[&str] = &["fts", "hybrid"];
/// Marks around a matched term in `SearchHit.title` / `snippet`.
pub const SEARCH_MARK_START: char = '\u{2}';
pub const SEARCH_MARK_END: char = '\u{3}';
pub const SEARCH_DEFAULT_LIMIT: u32 = 20;
pub const SEARCH_MAX_LIMIT: u32 = 50;
pub const SEARCH_QUERY_MAX: usize = 200;

en! {
    #[serde(rename_all = "snake_case")]
    pub enum SearchKind { Task, Handoff, Subtask, Note, Message, ProjectNotes, Decision, Document, Field, Comment }
    #[serde(rename_all = "lowercase")]
    pub enum SearchMode { Fts, Hybrid }
}
impl Default for SearchMode {
    fn default() -> Self {
        Self::Fts
    }
}
fn d_search_limit() -> u32 {
    SEARCH_DEFAULT_LIMIT
}

m! {
    /// `GET /api/search?q=&limit=&projectId=&mode=&kinds=` (`kinds` = comma list, split by the HTTP layer).
    pub struct SearchQuery {
        pub q: String,
        #[serde(default = "d_search_limit")]
        #[schemars(range(min = 1))]
        pub limit: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub project_id: Option<String>,
        #[serde(default)]
        pub mode: SearchMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub kinds: Option<Vec<SearchKind>>,
    }
    pub struct SearchHitAgent { pub id: String, pub name: String, pub last_seen_at: String, pub stale_at: Option<String> }
    pub struct SearchHit {
        pub kind: SearchKind,
        pub id: String,
        pub project_id: String,
        pub project_name: String,
        pub task_id: Option<String>,
        pub task_title: Option<String>,
        // Node always writes it (null for a hit without a task), so no skip_serializing_if.
        #[serde(default)]
        pub task_key: Option<String>,
        pub task_status: Option<Status>,
        pub archived: bool,
        pub title: String,
        pub snippet: String,
        pub from_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub date: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub score: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub cosine: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub open_questions: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub orphaned: Option<bool>,
        // Present (even null) only on hits of a task, as Node: `Some(None)` writes `null`.
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub due_date: Option<Option<String>>,
        #[serde(default, deserialize_with = "double_option", skip_serializing_if = "Option::is_none")]
        pub assigned_agent: Option<Option<SearchHitAgent>>,
    }
    pub struct SearchResult {
        pub query: String,
        pub results: Vec<SearchHit>,
        /// The ranking that actually ran; absent from older servers.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub mode: Option<SearchMode>,
    }
}
pub fn validate_search_query(v: &SearchQuery) -> Check {
    let mut a = Acc::new();
    a.add("q", str_len(v.q.trim(), 1, SEARCH_QUERY_MAX));
    a.add("limit", num_range(v.limit, 1, SEARCH_MAX_LIMIT));
    if let Some(p) = &v.project_id {
        a.add("projectId", id_check(p));
    }
    a.finish()
}

// ===========================================================================
// Export and import
// ===========================================================================

pub const EXPORT_FORMAT: &str = "awm-export";
/// Bumped only for incompatible changes.
pub const EXPORT_VERSION: u32 = 1;
pub const IMPORT_MAX_TASKS: usize = 2000;
pub const IMPORT_MAX_BYTES_DEFAULT: usize = 10 * 1024 * 1024;
pub const EXPORT_TASK_FORMATS: &[&str] = &["json", "csv"];
pub const EXPORT_SCOPES: &[&str] = &["all", "open", "done"];
pub const IMPORT_SOURCES: &[&str] = &["awm-json", "csv", "trello"];
pub const IMPORT_PRESETS: &[&str] = &["awm", "jira", "asana", "trello-csv", "generic"];
pub const IMPORT_FIELDS: &[&str] = &[
    "title",
    "description",
    "status",
    "priority",
    "estimate",
    "labels",
    "milestone",
    "blocked_by",
    "ref",
    "archived",
    "notes",
    "subtasks",
    "external_ref",
    "created_at",
    "completed_at",
    "summary_changed",
    "summary_remaining",
    "files",
    "commits",
    "prs",
    "parent",
    "due_date",
    "sprint",
    "criteria",
    "key",
];
pub const REMOTE_IMPORT_URL_MAX: usize = 500;

en! {
    #[serde(rename_all = "lowercase")]
    pub enum ExportTaskFormat { Json, Csv }
    #[serde(rename_all = "lowercase")]
    pub enum ExportScope { All, Open, Done }
    #[serde(rename_all = "kebab-case")]
    pub enum ImportSource { AwmJson, Csv, Trello }
    #[serde(rename_all = "kebab-case")]
    pub enum ImportPreset { Awm, Jira, Asana, TrelloCsv, Generic }
    #[serde(rename_all = "lowercase")]
    pub enum ChecklistMode { Auto, Subtasks, Criteria }
}
impl Default for ExportTaskFormat {
    fn default() -> Self {
        Self::Json
    }
}
impl Default for ExportScope {
    fn default() -> Self {
        Self::All
    }
}

/// CSV delimiter of `ImportOptions` (`,`, `;` or tab).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum ImportDelimiter {
    #[serde(rename = ",")]
    Comma,
    #[serde(rename = ";")]
    Semicolon,
    #[serde(rename = "\t")]
    Tab,
}

static IMPORT_FIELD_CUSTOM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^field:.{1,100}$").unwrap());
/// `ImportFieldSchema`: a base field name or `field:<custom field name>`.
pub fn validate_import_field(s: &str) -> Check {
    if IMPORT_FIELDS.contains(&s) || IMPORT_FIELD_CUSTOM.is_match(s) {
        return Ok(());
    }
    // `z.union([z.enum(IMPORT_FIELDS), z.string().regex(..)])`: one `invalid_union` issue with both branches' issues.
    let mut issue = crate::errors::Issue::custom(Vec::new(), "Invalid input");
    issue.code = "invalid_union".into();
    issue.extra.insert(
        "errors".into(),
        json!([
            serde_json::to_value(&issues::invalid_option(IMPORT_FIELDS).issues).unwrap_or_default(),
            serde_json::to_value(&regex_issue("/^field:.{1,100}$/", None).issues)
                .unwrap_or_default()
        ]),
    );
    Err(ValidationError::one(issue))
}

m! {
    pub struct ExportNoteEntry {
        pub body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub author: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub created_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtask_index: Option<u32>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportComment {
        pub body: String,
        pub author: Option<String>,
        pub created_at: String,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportSummary {
        pub changed: String,
        pub remaining: String,
        #[serde(flatten)]
        pub lists: crate::model_b::HandoffLists,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportLinks {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub files: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commits: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub prs: Option<Vec<String>>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportSubtask {
        pub title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status: Option<SubtaskStatus>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub estimate: Option<Estimate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub model: Option<SubtaskModel>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub notes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub files: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub commits: Option<Vec<String>>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportCriterion {
        pub text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub done: Option<bool>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportDocument {
        pub name: String,
        pub content: String,
        #[serde(flatten)]
        pub extra: Extra,
    }
    /// Readers ignore unknown keys; every field a later ticket adds is optional. Null and absent both read as `None`.
    pub struct ExportTask {
        /// The task's id on the exporting board; importers remap it.
        pub r#ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub key: Option<String>,
        pub title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub description: Option<String>,
        pub status: Status,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub priority: Option<Priority>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub estimate: Option<Estimate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub milestone: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub blocked_by: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub parent_ref: Option<String>,
        /// `YYYY-MM-DD`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub due_date: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub position: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub created_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub updated_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub completed_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub assignee: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub notes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub note_entries: Option<Vec<ExportNoteEntry>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub comments: Option<Vec<ExportComment>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub summary: Option<ExportSummary>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub links: Option<ExportLinks>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub external_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub subtasks: Option<Vec<ExportSubtask>>,
        /// Custom field values `{"<field name>": value}`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields: Option<BTreeMap<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub sprint: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub app_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub criteria: Option<Vec<ExportCriterion>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub documents: Option<Vec<ExportDocument>>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportGenerator {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub version: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub protocol_version: Option<f64>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportProject {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub id: Option<String>,
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub key: Option<String>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportCounts {
        pub tasks: i64,
        pub subtasks: i64,
        #[serde(flatten)]
        pub extra: Extra,
    }
    /// Label / app type / option entry: `{name, color?}`.
    pub struct ExportNamed {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub color: Option<String>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportMilestone {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub due_date: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub app_type: Option<String>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportRelation {
        pub from: String,
        pub to: String,
        pub kind: String,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportCustomField {
        pub name: String,
        pub r#type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub options: Option<Vec<ExportNamed>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub required: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub on_card: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub in_list: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub filterable: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub archived: Option<bool>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    pub struct ExportSprint {
        pub name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub goal: Option<String>,
        pub start_date: String,
        pub end_date: String,
        /// A plain string so a future state stays readable.
        pub state: String,
        #[serde(flatten)]
        pub extra: Extra,
    }
    /// The `awm-export` document (`format` must equal [`EXPORT_FORMAT`], `version` >= 1; see [`validate_export_envelope`]).
    pub struct ExportEnvelope {
        pub format: String,
        pub version: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub exported_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub generator: Option<ExportGenerator>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub project: Option<ExportProject>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub scope: Option<ExportScope>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub counts: Option<ExportCounts>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub labels: Option<Vec<ExportNamed>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub milestones: Option<Vec<ExportMilestone>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub app_types: Option<Vec<ExportNamed>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub relations: Option<Vec<ExportRelation>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub custom_fields: Option<Vec<ExportCustomField>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub sprints: Option<Vec<ExportSprint>>,
        pub tasks: Vec<ExportTask>,
        #[serde(flatten)]
        pub extra: Extra,
    }
    /// `GET /api/projects/:id/export/tasks` query.
    pub struct ExportTasksQuery {
        #[serde(default)]
        pub format: ExportTaskFormat,
        #[serde(default)]
        pub scope: ExportScope,
        #[serde(default = "d_true")]
        pub include_archived: bool,
        #[serde(default)]
        pub documents: bool,
    }
    pub struct ImportOptions {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub file_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub delimiter: Option<ImportDelimiter>,
        /// CSV: the first row is a header (default true).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub has_header: Option<bool>,
        /// CSV: target per column INDEX; null = ignore.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub columns: Option<Vec<Option<String>>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status_map: Option<BTreeMap<String, Status>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub priority_map: Option<BTreeMap<String, Priority>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub list_status: Option<BTreeMap<String, Status>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_closed: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub checklists: Option<ChecklistMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub skip_duplicate_titles: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub create_labels: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub create_milestones: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub preserve_timestamps: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub map_assignees: Option<bool>,
    }
    /// `POST /api/projects/:id/import` body.
    pub struct ImportRequest {
        pub source: ImportSource,
        pub content: String,
        pub dry_run: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub options: Option<ImportOptions>,
    }
    /// A warning or an error of an import; `row` is the 1-based file line when known.
    pub struct ImportIssue {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub row: Option<i64>,
        pub message: String,
    }
    pub struct ImportDetected { pub preset: ImportPreset }
    pub struct ImportColumn { pub index: i64, pub header: String, pub field: Option<String>, pub sample: Vec<String> }
    pub struct ImportStatusValue { pub value: String, pub count: i64, pub maps_to: Option<Status> }
    pub struct ImportNewLabel { pub name: String, pub color: LabelColor }
    pub struct ImportCounts {
        pub rows: i64,
        pub tasks: i64,
        pub subtasks: i64,
        pub by_status: BTreeMap<String, i64>,
        pub labels_new: Vec<ImportNewLabel>,
        pub labels_existing: i64,
        pub milestones_new: Vec<String>,
        pub milestones_existing: i64,
        pub blocked_by_edges: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub parent_links: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub relation_edges: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fields_new: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub sprints_new: Option<Vec<String>>,
        pub duplicate_titles: i64,
        pub skipped: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub assignees_mapped: Option<i64>,
    }
    pub struct ImportSample {
        pub title: String,
        pub status: Status,
        pub priority: Priority,
        pub labels: Vec<String>,
        pub milestone: Option<String>,
        pub subtasks: i64,
    }
    pub struct ImportCreated {
        pub tasks: i64,
        pub subtasks: i64,
        pub labels: i64,
        pub milestones: i64,
        /// First 200 ids.
        pub task_ids: Vec<String>,
    }
    pub struct ImportResult {
        pub source: ImportSource,
        pub dry_run: bool,
        /// false when there are errors: nothing was (or would be) written.
        pub ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub detected: Option<ImportDetected>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub columns: Option<Vec<ImportColumn>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub status_values: Option<Vec<ImportStatusValue>>,
        pub counts: ImportCounts,
        /// First 20 tasks.
        pub sample: Vec<ImportSample>,
        /// Max 100 items; `warningCount` is the total.
        pub warnings: Vec<ImportIssue>,
        pub warning_count: i64,
        pub errors: Vec<ImportIssue>,
        pub error_count: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub created: Option<ImportCreated>,
    }
    /// `POST /api/projects/:id/import/remote` body.
    pub struct RemoteImportRequest {
        pub url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub token: Option<String>,
        pub project: String,
        pub dry_run: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub options: Option<ImportOptions>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub scope: Option<ExportScope>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub include_archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub documents: Option<bool>,
    }
    pub struct RemoteImportInfo {
        pub url: String,
        pub project: IdName,
        pub exported_at: Option<String>,
    }
    /// `ImportResult` plus what was pulled.
    pub struct RemoteImportResult {
        #[serde(flatten)]
        pub result: ImportResult,
        pub remote: RemoteImportInfo,
    }
}
/// Envelope header only (`format`, `version`); the task rows are checked by the importer.
pub fn validate_export_envelope(v: &ExportEnvelope) -> Check {
    let mut a = Acc::new();
    if v.format != EXPORT_FORMAT {
        a.add("format", Err(issues::invalid_option(&[EXPORT_FORMAT])));
    }
    a.add("version", num_range(v.version, 1, u32::MAX));
    a.finish()
}
pub fn validate_import_options(v: &ImportOptions) -> Check {
    let mut a = Acc::new();
    if let Some(f) = &v.file_name {
        a.add("fileName", str_len(f, 0, 300));
    }
    if let Some(c) = &v.columns {
        // zod parses the elements first, then the array's max
        for (i, f) in c.iter().enumerate() {
            if let Some(f) = f {
                a.add("columns", validate_import_field(f).at(i as u64));
            }
        }
        a.add("columns", arr_len(c.len(), 0, 500));
    }
    a.finish()
}
pub fn validate_import_request(v: &ImportRequest) -> Check {
    v.options
        .as_ref()
        .map_or(Ok(()), validate_import_options)
        .at("options")
}
pub fn validate_remote_import_request(v: &RemoteImportRequest) -> Check {
    let mut a = Acc::new();
    a.add("url", str_len(&v.url, 1, REMOTE_IMPORT_URL_MAX));
    if let Some(t) = &v.token {
        a.add("token", str_len(t, 0, REMOTE_IMPORT_URL_MAX));
    }
    a.add("project", str_len(&v.project, 1, 200));
    if let Some(o) = &v.options {
        a.add("options", validate_import_options(o));
    }
    a.finish()
}

// ===========================================================================
// Server config
// ===========================================================================

en! {
    #[serde(rename_all = "lowercase")]
    pub enum ConfigFieldType { Boolean, Number, String, Enum, Secret }
}
m! {
    /// `PATCH /api/config`: names the keys to change; unknown keys are a 400 (`deny_unknown_fields`).
    #[serde(deny_unknown_fields)]
    pub struct ServerSettingsPatch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub stale_after_min: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub archive_after_days: Option<u32>,
    }
    /// `Required<ServerSettingsPatch>`.
    pub struct ServerSettings { pub stale_after_min: u32, pub archive_after_days: u32 }
    pub struct ConfigField {
        pub key: String,
        pub label: String,
        pub r#type: ConfigFieldType,
        pub value: Option<ConfigValue>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub options: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub min: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(serialize_with = "crate::js_num::opt")]
        pub max: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub restart_required: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub set: Option<bool>,
    }
    pub struct ServerConfig { pub service: String, pub fields: Vec<ConfigField> }
}
pub fn validate_server_settings_patch(v: &ServerSettingsPatch) -> Check {
    let mut a = Acc::new();
    if let Some(x) = v.stale_after_min {
        a.add("staleAfterMin", num_range(x, 0, 10_080));
    }
    if let Some(x) = v.archive_after_days {
        a.add("archiveAfterDays", num_range(x, 0, 3650));
    }
    a.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rt<T: Serialize + for<'a> Deserialize<'a> + PartialEq + std::fmt::Debug>(j: Value) -> T {
        let v: T = serde_json::from_value(j.clone()).unwrap();
        assert_eq!(serde_json::to_value(&v).unwrap(), j);
        v
    }

    #[test]
    fn webhook_create_defaults_and_limits() {
        let mut v: CreateWebhookInput =
            serde_json::from_value(json!({"name": " Slack ", "url": "https://hooks.slack.com/x", "events": ["task.created", "task.created", "task.updated"]})).unwrap();
        assert_eq!(v.format, WebhookFormat::Json);
        normalize_create_webhook(&mut v);
        assert_eq!((v.name.as_str(), v.events.len()), ("Slack", 2));
        assert!(validate_create_webhook(&v).is_ok());
        v.secret = Some("short".into());
        assert_eq!(
            validate_create_webhook(&v).unwrap_err().to_string(),
            "Too small: expected string to have >=16 characters"
        );
        v.secret = None;
        v.headers = Some([("X-Awm-Foo".to_string(), "1".to_string())].into());
        assert_eq!(
            validate_create_webhook(&v).unwrap_err().to_string(),
            "Header X-Awm-Foo is set by AWM"
        );
        v.headers = None;
        v.events.clear();
        assert!(
            validate_create_webhook(&v)
                .unwrap_err()
                .to_string()
                .starts_with("Pick at least one event")
        );
        v.personal = Some(true);
        assert!(validate_create_webhook(&v).is_ok());
        v.url = "ftp://x".into();
        assert_eq!(
            validate_create_webhook(&v).unwrap_err().to_string(),
            "Invalid URL"
        );
    }

    #[test]
    fn update_webhook_null_vs_missing() {
        let v: UpdateWebhookInput = serde_json::from_value(json!({"secret": null})).unwrap();
        assert_eq!(v.secret, Some(None));
        assert_eq!(v.headers, None);
        assert_eq!(serde_json::to_value(&v).unwrap(), json!({"secret": null}));
    }

    #[test]
    fn server_event_round_trip() {
        let e: ServerEvent = rt(json!({
            "type": "activity.added", "projectId": "p1",
            "activity": {"id": "a1", "type": "question.asked", "question": "why?", "agentName": null}
        }));
        assert_eq!(e.r#type, ServerEventType::ActivityAdded);
        assert!(
            serde_json::from_value::<ServerEvent>(json!({"type": "nope", "projectId": "p"}))
                .is_err()
        );
    }

    #[test]
    fn ws_messages() {
        let m: WsClientMessage = rt(json!({"type": "subscribe", "projects": "*", "hints": true}));
        assert!(validate_ws_client_message(&m).is_ok());
        rt::<WsClientMessage>(json!({"type": "subscribe", "projects": ["a"], "hints": false}));
        let r: WsClientMessage = rt(json!({"type": "resume", "instanceId": "i", "seq": 3}));
        assert!(matches!(r, WsClientMessage::Resume { seq: 3, .. }));
        let bad = WsClientMessage::Req {
            id: "x".repeat(65),
            method: "GET".into(),
            path: "/api/x".into(),
            headers: None,
        };
        assert_eq!(
            validate_ws_client_message(&bad).unwrap_err().to_string(),
            "Too big: expected string to have <=64 characters"
        );
        rt::<WsServerMessage>(
            json!({"type": "hello", "v": 1, "instanceId": "i", "seq": 0, "serverVersion": "1", "features": {"reads": true}}),
        );
        rt::<WsServerMessage>(json!({"type": "res", "id": "1", "status": 200, "body": {"a": 1}}));
        rt::<WsServerMessage>(json!({"type": "pong"}));
    }

    #[test]
    fn lease_and_reservation_limits() {
        let v: AcquireLeaseInput = serde_json::from_value(json!({"name": "merge-deploy"})).unwrap();
        assert!(!v.wait && v.timeout_sec == 0);
        assert!(validate_acquire_lease(&v).is_ok());
        let bad = AcquireLeaseInput {
            name: "Bad Name".into(),
            ..v.clone()
        };
        assert!(
            validate_acquire_lease(&bad)
                .unwrap_err()
                .to_string()
                .starts_with("Invalid string")
        );
        let bad = AcquireLeaseInput {
            ttl_seconds: Some(5),
            ..v
        };
        assert_eq!(
            validate_acquire_lease(&bad).unwrap_err().to_string(),
            "Too small: expected number to be >=10"
        );
        let r: ReserveNumberInput =
            serde_json::from_value(json!({"counter": "migration", "taskId": "t", "count": 21}))
                .unwrap();
        assert_eq!(
            validate_reserve_number(&r).unwrap_err().to_string(),
            "Too big: expected number to be <=20"
        );
        assert_eq!(counter_preset("migration"), Some((CounterKind::Int, 4)));
        assert!(validate_reserve_paths(&ReservePathsInput { paths: vec![] }).is_err());
        assert!(
            validate_reserve_paths(&ReservePathsInput {
                paths: vec!["src/**".into()]
            })
            .is_ok()
        );
    }

    #[test]
    fn review_defaults_and_settings_flatten() {
        let t: ReviewThresholds = serde_json::from_value(json!({})).unwrap();
        assert_eq!(t, ReviewThresholds::default());
        let s: SetReviewSettingsInput =
            serde_json::from_value(json!({"enabled": true, "staleDays": 5})).unwrap();
        assert_eq!((s.thresholds.stale_days, s.thresholds.min_steps), (5, 2));
        assert_eq!(s.unassign_days, 3);
        assert!(validate_set_review_settings(&s).is_ok());
        for days in [0, 91] {
            let mut bad = s.clone();
            bad.unassign_days = days;
            assert!(validate_set_review_settings(&bad).is_err());
        }
        assert_eq!(
            (s.cron.as_str(), s.allow_proposals, s.post_message),
            ("0 8 * * 1-5", false, true)
        );
        let bad = ReviewThresholds {
            duplicate_threshold: 0.2,
            ..t
        };
        assert_eq!(
            validate_review_thresholds(&bad).unwrap_err().to_string(),
            "Too small: expected number to be >=0.5"
        );
    }

    #[test]
    fn digest_recipient_and_digest() {
        rt::<DigestRecipient>(json!({"kind": "webhook", "id": "w", "name": "n"}));
        let d: ProjectDigestSettings = rt(json!({
            "projectId": "p", "cron": "0 8 * * 1", "timezone": "UTC", "webhookId": "w", "webhookName": "n",
            "lastRunAt": "t", "nextRunAt": null, "consecutiveFailures": 0, "lastError": null, "lastFailedAt": null,
            "createdAt": "t", "updatedAt": "t"
        }));
        assert!(d.recipients.is_none());
    }

    #[test]
    fn users_and_invites() {
        assert!(validate_user_name("  Karl Müller-1 ").is_ok());
        assert_eq!(
            validate_user_name("bad  name").unwrap_err().to_string(),
            "name may contain letters, digits, \".\", \"_\", \"-\" and single spaces"
        );
        assert_eq!(
            validate_user_name(&"a".repeat(41)).unwrap_err().to_string(),
            "Too big: expected string to have <=40 characters"
        );
        let c: CreateUserInput = serde_json::from_value(json!({"name": "x"})).unwrap();
        assert_eq!(c.role, UserRole::Member);
        assert!(
            validate_create_user(&CreateUserInput {
                email: Some("nope".into()),
                ..c
            })
            .is_err()
        );
        let u: UpdateUserInput = serde_json::from_value(json!({})).unwrap();
        assert_eq!(
            validate_update_user(&u).unwrap_err().to_string(),
            "nothing to update"
        );
        let u: UpdateUserInput = serde_json::from_value(json!({"email": null})).unwrap();
        assert!(validate_update_user(&u).is_ok());
        let i: CreateInviteInput = serde_json::from_value(json!({})).unwrap();
        assert!(i.project_ids.is_empty() && i.role == UserRole::Member);
        let m: AuthMe = serde_json::from_value(
            json!({"user": null, "authRequired": true, "canManageUsers": false}),
        )
        .unwrap();
        assert!(!m.can_invite);
    }

    #[test]
    fn devices_mail_search() {
        assert!(validate_device_name("  ").is_err());
        assert_eq!(
            validate_device_name(&"d".repeat(61))
                .unwrap_err()
                .to_string(),
            "Device name is too long (max 60 characters)"
        );
        rt::<DeviceRequestState>(json!({"status": "none"}));
        let q: MailDeliveriesQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!(q.limit, 50);
        assert!(validate_mail_deliveries_query(&MailDeliveriesQuery { limit: 201, ..q }).is_err());
        let s: SearchQuery = serde_json::from_value(json!({"q": "hi"})).unwrap();
        assert_eq!((s.limit, s.mode), (20, SearchMode::Fts));
        assert!(
            validate_search_query(&SearchQuery {
                q: "  ".into(),
                ..s
            })
            .is_err()
        );
        rt::<SearchKind>(json!("project_notes"));
    }

    #[test]
    fn export_import() {
        let env: ExportEnvelope = rt(json!({
            "format": "awm-export", "version": 1, "futureKey": 1,
            "tasks": [{"ref": "t1", "title": "T", "status": "todo", "weird": {"a": 1}, "subtasks": [{"title": "s", "extra": true}]}]
        }));
        assert!(validate_export_envelope(&env).is_ok());
        assert_eq!(env.extra["futureKey"], json!(1));
        assert_eq!(env.tasks[0].extra["weird"], json!({"a": 1}));
        let q: ExportTasksQuery = serde_json::from_value(json!({})).unwrap();
        assert!(q.include_archived && !q.documents && q.scope == ExportScope::All);
        let r: ImportRequest = rt(
            json!({"source": "awm-json", "content": "{}", "dryRun": true, "options": {"delimiter": ";", "columns": ["title", null, "field:Team"]}}),
        );
        assert!(validate_import_request(&r).is_ok());
        let mut bad = r.clone();
        bad.options.as_mut().unwrap().columns = Some(vec![Some("bogus".into())]);
        assert!(validate_import_request(&bad).is_err());
        let rr = RemoteImportRequest {
            url: "".into(),
            token: None,
            project: "p".into(),
            dry_run: true,
            options: None,
            scope: None,
            include_archived: None,
            documents: None,
        };
        assert_eq!(
            validate_remote_import_request(&rr).unwrap_err().to_string(),
            "Too small: expected string to have >=1 characters"
        );
        let res: RemoteImportResult = serde_json::from_value(json!({
            "source": "csv", "dryRun": true, "ok": true,
            "counts": {"rows": 1, "tasks": 1, "subtasks": 0, "byStatus": {}, "labelsNew": [], "labelsExisting": 0, "milestonesNew": [],
                       "milestonesExisting": 0, "blockedByEdges": 0, "duplicateTitles": 0, "skipped": 0},
            "sample": [], "warnings": [], "warningCount": 0, "errors": [], "errorCount": 0,
            "remote": {"url": "http://x", "project": {"id": "p", "name": "n"}, "exportedAt": null}
        })).unwrap();
        assert_eq!(res.remote.url, "http://x");
    }

    #[test]
    fn server_settings_strict() {
        assert!(
            serde_json::from_value::<ServerSettingsPatch>(json!({"staleAfterMin": 5, "other": 1}))
                .is_err()
        );
        let p: ServerSettingsPatch =
            serde_json::from_value(json!({"staleAfterMin": 20000})).unwrap();
        assert_eq!(
            validate_server_settings_patch(&p).unwrap_err().to_string(),
            "Too big: expected number to be <=10080"
        );
    }

    /// The validators the recorder table does not call yet (it passes a no-op), checked against recorded zod output.
    #[test]
    fn issue_paths_of_new_validators() {
        let paths = |c: Check| -> Vec<(String, String)> {
            c.unwrap_err()
                .issues
                .iter()
                .map(|i| (to_path(&i.path), i.code.clone()))
                .collect()
        };
        fn to_path(p: &[crate::errors::PathSeg]) -> String {
            crate::errors::to_dot_path(p)
        }
        let d = SetProjectDigestInput {
            cron: "".into(),
            timezone: Some("".into()),
            webhook_id: "".into(),
        };
        assert_eq!(
            paths(validate_set_project_digest(&d)),
            [
                ("cron".into(), "too_small".into()),
                ("cron".into(), "custom".into()),
                ("timezone".into(), "too_small".into()),
                ("timezone".into(), "custom".into()),
                ("webhookId".into(), "too_small".into()),
            ]
        );
        let e = validate_update_device(&UpdateDeviceInput { name: "".into() }).unwrap_err();
        assert_eq!(e.first_message(), "Device name is required");
        assert_eq!(
            paths(validate_approve_device(&ApproveDeviceInput {
                user_id: Some(Some("".into()))
            })),
            [("userId".into(), "too_small".into())]
        );
        let q = ChangesQuery {
            since: Some("not valid!".into()),
        };
        assert_eq!(
            paths(validate_changes_query(&q)),
            [("since".into(), "invalid_format".into())]
        );
        let s = SendDigestInput {
            webhook_id: Some("".into()),
            since: Some("nope".into()),
            until: None,
            email: None,
        };
        assert_eq!(
            paths(validate_send_digest(&s)),
            [
                ("webhookId".into(), "too_small".into()),
                ("since".into(), "invalid_union".into())
            ]
        );
        assert!(
            validate_release_reservation(&ReleaseReservationInput {
                reservation_id: "".into()
            })
            .is_err()
        );
    }

    #[test]
    fn schemas_export() {
        // Every model must be able to emit a JSON Schema (contract drift check).
        let _ = schemars::schema_for!(ProjectDigest);
        let _ = schemars::schema_for!(WsServerMessage);
        let _ = schemars::schema_for!(RemoteImportResult);
        let _ = schemars::schema_for!(SetReviewSettingsInput);
    }
}
