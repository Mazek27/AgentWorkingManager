//! Port of `notify.ts`: notification rules shared by the browser path, the legacy Web Push path and the server's
//! notification router (CONTRACT "Watchers and notifications"), plus the settings / feed / push types of that file.
//!
//! Zod bounds (string lengths, `https` push endpoints, query coercion) are not re-validated by the types here.
//! `ActivityHint`, `ServerEvent` and `Activity` live in `index.ts` (other modules): this file uses minimal local
//! shapes with plain strings (`ActivityHint::type_`, statuses as `todo` / `in_progress` / `in_review` / `done` /
//! `blocked`).

use super::js_trim;
use crate::issues::{Acc, At, Check, arr_len, format_fail, int_range, text_len};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// `NOTIFY_KINDS` (the last one is a router pseudo-kind without a rule).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum NotifyKind {
    NeedsInput,
    Blocked,
    Done,
    InReview,
    AgentRegistered,
    Orphaned,
    AgentStale,
    StatusChanged,
    Mentioned,
    Due,
    ProjectDigest,
}

pub const NOTIFY_KINDS: [NotifyKind; 11] = [
    NotifyKind::NeedsInput,
    NotifyKind::Blocked,
    NotifyKind::Done,
    NotifyKind::InReview,
    NotifyKind::AgentRegistered,
    NotifyKind::Orphaned,
    NotifyKind::AgentStale,
    NotifyKind::StatusChanged,
    NotifyKind::Mentioned,
    NotifyKind::Due,
    NotifyKind::ProjectDigest,
];

impl NotifyKind {
    /// The wire name (`needsInput`, ...).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsInput => "needsInput",
            Self::Blocked => "blocked",
            Self::Done => "done",
            Self::InReview => "inReview",
            Self::AgentRegistered => "agentRegistered",
            Self::Orphaned => "orphaned",
            Self::AgentStale => "agentStale",
            Self::StatusChanged => "statusChanged",
            Self::Mentioned => "mentioned",
            Self::Due => "due",
            Self::ProjectDigest => "projectDigest",
        }
    }

    /// Port of `NotifyKindSchema.safeParse(s)`.
    pub fn parse(s: &str) -> Option<Self> {
        NOTIFY_KINDS.into_iter().find(|k| k.as_str() == s)
    }

    /// Port of `NOTIFY_KIND_LABELS[kind]`.
    pub fn label(self) -> &'static str {
        match self {
            Self::NeedsInput => "Needs input (agent asked a question)",
            Self::Blocked => "Task or subtask blocked",
            Self::Done => "Task done",
            Self::InReview => "Task ready for review",
            Self::AgentRegistered => "New agent registered",
            Self::Orphaned => "Task orphaned (its agent went stale)",
            Self::AgentStale => "Agent went stale",
            Self::StatusChanged => "Task moved to To do or In progress",
            Self::Mentioned => "Mentioned in a comment",
            Self::Due => "Task due soon or overdue",
            Self::ProjectDigest => "Project digest (email)",
        }
    }
}

/// Minimal `ActivityHint`: the summary of the activity row behind an `activity.added` event.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivityHint {
    pub id: String,
    /// Activity type (`question.asked`, `task.status_changed`, ...).
    #[serde(rename = "type")]
    pub type_: String,
    /// Status before / after (`*.status_changed` only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtask_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    /// Acting agent; None = the UI.
    pub agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_new: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisional: Option<bool>,
}

/// Minimal `ServerEvent` (what `classify` reads).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerEvent {
    #[serde(rename = "type")]
    pub type_: String,
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<ActivityHint>,
}

/// Minimal `Activity` row (what `notificationFromActivity` reads).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRow {
    pub id: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_name: Option<String>,
    pub user_name: Option<String>,
    /// JSON object.
    pub payload: Value,
}

/// One row of `NOTIFY_RULES` (first match wins).
pub struct Rule {
    pub type_: &'static str,
    /// Required new status (`*.status_changed`).
    pub status: Option<&'static str>,
    pub kind: NotifyKind,
    pub title: &'static str,
    /// Title of a coalesced burst of `n` items.
    pub plural: fn(usize) -> String,
    /// What one item is called in a coalesced body.
    pub item: fn(&ActivityHint) -> String,
    /// Extra condition on the hint.
    pub when: Option<fn(&ActivityHint) -> bool>,
    /// Only the router uses the rule; `classify` skips it.
    pub router_only: bool,
}

/// `taskLine`: `title / subtask` or the title (`h.title ?? 'Task'`; an empty subtask title counts as absent).
fn task_line(h: &ActivityHint) -> String {
    let title = h.title.clone().unwrap_or_else(|| "Task".to_string());
    match h.subtask_title.as_deref() {
        Some(sub) if !sub.is_empty() => format!("{title} / {sub}"),
        _ => title,
    }
}

fn status_word(status: &str) -> &str {
    match status {
        "todo" => "To do",
        "in_progress" => "In progress",
        other => other,
    }
}

fn agent_or(h: &ActivityHint, default: &str) -> String {
    h.agent_name.clone().unwrap_or_else(|| default.to_string())
}

/// Port of `NOTIFY_RULES`: one row per notified (activity type, status); first match wins.
pub static NOTIFY_RULES: [Rule; 12] = [
    Rule {
        type_: "question.asked",
        status: None,
        kind: NotifyKind::NeedsInput,
        title: "Needs input",
        plural: |n| format!("{n} questions need input"),
        item: |h| h.question.clone().unwrap_or_else(|| task_line(h)),
        // Answered provisionally: nobody has to answer it now.
        when: Some(|h| h.provisional != Some(true)),
        router_only: false,
    },
    Rule {
        type_: "task.status_changed",
        status: Some("blocked"),
        kind: NotifyKind::Blocked,
        title: "Task blocked",
        plural: |n| format!("{n} tasks blocked"),
        item: task_line,
        when: None,
        router_only: false,
    },
    Rule {
        type_: "subtask.status_changed",
        status: Some("blocked"),
        kind: NotifyKind::Blocked,
        title: "Subtask blocked",
        plural: |n| format!("{n} subtasks blocked"),
        item: |h| {
            h.subtask_title
                .clone()
                .unwrap_or_else(|| "Subtask".to_string())
        },
        when: None,
        router_only: false,
    },
    Rule {
        type_: "task.status_changed",
        status: Some("done"),
        kind: NotifyKind::Done,
        title: "Task done",
        plural: |n| format!("{n} tasks done"),
        item: task_line,
        when: None,
        router_only: false,
    },
    Rule {
        type_: "task.status_changed",
        status: Some("in_review"),
        kind: NotifyKind::InReview,
        title: "Ready for review",
        plural: |n| format!("{n} tasks ready for review"),
        item: task_line,
        when: None,
        router_only: false,
    },
    Rule {
        type_: "agent.registered",
        status: None,
        kind: NotifyKind::AgentRegistered,
        title: "New agent",
        plural: |n| format!("{n} new agents"),
        item: |h| agent_or(h, "agent"),
        when: Some(|h| h.is_new == Some(true)),
        router_only: false,
    },
    Rule {
        type_: "task.orphaned",
        status: None,
        kind: NotifyKind::Orphaned,
        title: "Task orphaned",
        plural: |n| format!("{n} tasks orphaned"),
        item: task_line,
        when: None,
        router_only: false,
    },
    Rule {
        type_: "agent.stale",
        status: None,
        kind: NotifyKind::AgentStale,
        title: "Agent stale",
        plural: |n| format!("{n} agents stale"),
        item: |h| agent_or(h, "agent"),
        when: None,
        router_only: false,
    },
    Rule {
        type_: "task.status_changed",
        status: None,
        kind: NotifyKind::StatusChanged,
        title: "Status changed",
        plural: |n| format!("{n} tasks changed status"),
        item: task_line,
        when: Some(|h| matches!(h.status.as_deref(), Some("todo" | "in_progress"))),
        router_only: true,
    },
    Rule {
        type_: "comment.mentioned",
        status: None,
        kind: NotifyKind::Mentioned,
        title: "Mentioned",
        plural: |n| format!("{n} mentions"),
        item: |h| h.comment.clone().unwrap_or_else(|| task_line(h)),
        when: None,
        router_only: true,
    },
    Rule {
        type_: "task.due_soon",
        status: None,
        kind: NotifyKind::Due,
        title: "Task due soon",
        plural: |n| format!("{n} tasks due soon"),
        item: task_line,
        when: None,
        router_only: true,
    },
    Rule {
        type_: "task.overdue",
        status: None,
        kind: NotifyKind::Due,
        title: "Task overdue",
        plural: |n| format!("{n} tasks overdue"),
        item: task_line,
        when: None,
        router_only: true,
    },
];

/// Port of `BROWSER_NOTIFY_KINDS`: kinds the browser path can produce (router-only kinds and kinds without a rule
/// left out).
pub fn browser_notify_kinds() -> Vec<NotifyKind> {
    NOTIFY_KINDS
        .into_iter()
        .filter(|k| NOTIFY_RULES.iter().any(|r| r.kind == *k && !r.router_only))
        .collect()
}

/// `NotificationSpec`.
#[derive(Clone)]
pub struct NotificationSpec {
    pub kind: NotifyKind,
    pub title: String,
    pub body: String,
    /// Same tag in two tabs -> the browser shows one notification.
    pub tag: String,
    /// In-app path opened on click.
    pub url: String,
    /// Specs with the same key that arrive close together are merged (`kind|taskId`, or `kind|projectId`).
    pub group_key: String,
    /// Short text of this item, used in a merged body.
    pub item: String,
    /// Title for `n` merged items.
    pub plural: fn(usize) -> String,
}

/// JS `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Port of `notifyPath`: in-app path of a notification: the task page, else the project.
pub fn notify_path(project_id: &str, task_id: Option<&str>) -> String {
    let project = format!("/projects/{}", encode_uri_component(project_id));
    match task_id {
        Some(t) if !t.is_empty() => format!("{project}/tasks/{}", encode_uri_component(t)),
        _ => project,
    }
}

/// First rule matching `h`; router-only rules only when `with_router_only`.
fn find_rule(h: &ActivityHint, with_router_only: bool) -> Option<&'static Rule> {
    NOTIFY_RULES.iter().find(|r| {
        (with_router_only || !r.router_only)
            && r.type_ == h.type_
            && (r.status.is_none() || r.status == h.status.as_deref())
            && r.when.is_none_or(|w| w(h))
    })
}

fn non_empty(s: &Option<String>) -> Option<&str> {
    s.as_deref().filter(|s| !s.is_empty())
}

/// `specFor`: the text of the notification for `h` under `rule`.
fn spec_for(
    rule: &Rule,
    h: &ActivityHint,
    project_id: &str,
    task_id: Option<&str>,
    project_name: Option<&str>,
    due_text: Option<String>,
) -> NotificationSpec {
    let actor = non_empty(&h.agent_name);
    let (main, by): (String, String) = match h.type_.as_str() {
        "question.asked" => (
            match non_empty(&h.question) {
                Some(q) => format!("{}: {q}", task_line(h)),
                None => task_line(h),
            },
            actor.map(|a| format!("asked by {a}")).unwrap_or_default(),
        ),
        "comment.mentioned" => (
            js_trim(&format!(
                "{}{}\n{}",
                actor.map(|a| format!("{a}: ")).unwrap_or_default(),
                h.comment.as_deref().unwrap_or(""),
                task_line(h)
            ))
            .to_string(),
            String::new(),
        ),
        "agent.registered" => (format!("{} joined", agent_or(h, "An agent")), String::new()),
        "agent.stale" => (
            format!("{} stopped responding", agent_or(h, "An agent")),
            String::new(),
        ),
        "task.orphaned" => (
            task_line(h),
            actor.map(|a| format!("{a} went stale")).unwrap_or_default(),
        ),
        "task.due_soon" | "task.overdue" => {
            let fallback = if h.type_ == "task.overdue" {
                "overdue"
            } else {
                "due soon"
            };
            (
                format!(
                    "{} \u{2014} {}",
                    task_line(h),
                    due_text.unwrap_or_else(|| fallback.to_string())
                ),
                String::new(),
            )
        }
        _ => (
            match non_empty(&h.status) {
                Some(s) if rule.router_only => format!("{} -> {}", task_line(h), status_word(s)),
                _ => task_line(h),
            },
            actor.map(|a| format!("by {a}")).unwrap_or_default(),
        ),
    };
    let meta = [by.as_str(), project_name.unwrap_or("")]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" \u{b7} ");
    NotificationSpec {
        kind: rule.kind,
        title: rule.title.to_string(),
        body: if meta.is_empty() {
            main
        } else {
            format!("{main}\n{meta}")
        },
        tag: format!("awm-{}", h.id),
        url: notify_path(project_id, task_id),
        group_key: format!("{}|{}", rule.kind.as_str(), task_id.unwrap_or(project_id)),
        item: (rule.item)(h),
        plural: rule.plural,
    }
}

/// Port of `classify`: whether `ev` deserves a notification on the browser path, and its text. UI-originated changes
/// (`agent_name` None) never do, nor do router-only kinds. `project_name` is shown in the body when known.
pub fn classify(ev: &ServerEvent, project_name: Option<&str>) -> Option<NotificationSpec> {
    let h = ev.activity.as_ref()?;
    if ev.type_ != "activity.added" || h.agent_name.is_none() {
        return None;
    }
    let rule = find_rule(h, false)?;
    Some(spec_for(
        rule,
        h,
        &ev.project_id,
        ev.task_id.as_deref(),
        project_name,
        None,
    ))
}

// ---------------------------------------------------------------------------
// Notification router: watchers, per-user settings, in-app feed
// ---------------------------------------------------------------------------

/// `NOTIFICATION_CHANNELS`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum NotificationChannel {
    InApp,
    Push,
    Webhook,
    Email,
}

pub const NOTIFICATION_CHANNELS: [NotificationChannel; 4] = [
    NotificationChannel::InApp,
    NotificationChannel::Push,
    NotificationChannel::Webhook,
    NotificationChannel::Email,
];

impl NotificationChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InApp => "inApp",
            Self::Push => "push",
            Self::Webhook => "webhook",
            Self::Email => "email",
        }
    }
    /// Port of `NotificationChannelSchema.safeParse`.
    pub fn parse(s: &str) -> Option<Self> {
        NOTIFICATION_CHANNELS.into_iter().find(|c| c.as_str() == s)
    }
}

/// `NOTIFICATION_SCOPES`: which tasks a task-scoped kind notifies about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum NotificationScope {
    Watched,
    All,
}

impl NotificationScope {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "watched" => Some(Self::Watched),
            "all" => Some(Self::All),
            _ => None,
        }
    }
}

/// `NotifyKindMeta`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyKindMeta {
    pub label: &'static str,
    /// About a task (scope applies); false = project-level, always resolved as scope `all`.
    pub task_scoped: bool,
    pub default_scope: NotificationScope,
    pub default_channels: &'static [NotificationChannel],
    /// The only channels the kind may use; None = every channel.
    pub allowed_channels: Option<&'static [NotificationChannel]>,
    /// Only the event's `directUserIds` receive it: never watchers, never scope `all`.
    pub direct_only: bool,
}

/// Port of `NOTIFY_KIND_META[kind]`: label and router defaults per kind.
pub fn notify_kind_meta(kind: NotifyKind) -> NotifyKindMeta {
    use NotificationChannel::{Email, InApp, Push};
    use NotificationScope::{All, Watched};
    let m = |task_scoped, default_scope, default_channels, allowed_channels, direct_only| {
        NotifyKindMeta {
            label: kind.label(),
            task_scoped,
            default_scope,
            default_channels,
            allowed_channels,
            direct_only,
        }
    };
    match kind {
        NotifyKind::NeedsInput | NotifyKind::InReview | NotifyKind::Due => {
            m(true, All, &[InApp, Push], None, false)
        }
        NotifyKind::Blocked => m(true, Watched, &[InApp, Push], None, false),
        NotifyKind::Done | NotifyKind::StatusChanged | NotifyKind::Orphaned => {
            m(true, Watched, &[InApp], None, false)
        }
        NotifyKind::AgentRegistered | NotifyKind::AgentStale => m(false, All, &[], None, false),
        NotifyKind::Mentioned => m(false, All, &[InApp, Push], None, true),
        NotifyKind::ProjectDigest => m(false, All, &[], Some(&[Email]), false),
    }
}

/// Port of `kindAllowsChannel`.
pub fn kind_allows_channel(kind: NotifyKind, channel: NotificationChannel) -> bool {
    notify_kind_meta(kind)
        .allowed_channels
        .is_none_or(|a| a.contains(&channel))
}

/// `NotificationKindSettingSchema`: the channels a kind notifies on and, for task-scoped kinds, which tasks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationKindSetting {
    pub channels: Vec<NotificationChannel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<NotificationScope>,
}

/// `NotificationSettingsSchema`: a missing kind = its default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    #[schemars(extend("x-record" = true))]
    pub kinds: BTreeMap<NotifyKind, NotificationKindSetting>,
}

/// `ProjectNotificationOverrideSchema`: a kind set here replaces the global entry; `muted` silences the project.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNotificationOverride {
    #[schemars(extend("x-record" = true))]
    pub kinds: BTreeMap<NotifyKind, NotificationKindSetting>,
    #[serde(default)]
    pub muted: bool,
}

/// `MyNotificationSettingsSchema` (`GET /api/me/notification-settings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MyNotificationSettings {
    pub global: NotificationSettings,
    pub projects: Vec<ProjectOverrideEntry>,
    pub defaults: NotificationSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal_webhook_project_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOverrideEntry {
    pub project_id: String,
    #[serde(rename = "override")]
    pub override_: ProjectNotificationOverride,
}

/// Port of `defaultNotificationSettings`: the defaults of every kind as one document.
pub fn default_notification_settings() -> NotificationSettings {
    let kinds = NOTIFY_KINDS
        .into_iter()
        .map(|k| {
            let meta = notify_kind_meta(k);
            let setting = NotificationKindSetting {
                channels: meta.default_channels.to_vec(),
                scope: meta.task_scoped.then_some(meta.default_scope),
            };
            (k, setting)
        })
        .collect();
    NotificationSettings { kinds }
}

fn uniq<T: PartialEq>(list: Vec<T>) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    for v in list {
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

/// Port of `parseStoredNotificationSettings`: reads a stored settings document (a JSON string or the parsed value)
/// leniently. Never fails: invalid JSON or shapes give empty settings; unknown kinds, unknown channels, a bad scope and
/// channels the kind does not allow are dropped.
pub fn parse_stored_notification_settings(raw: &Value) -> ProjectNotificationOverride {
    let parsed;
    let data = match raw {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).unwrap_or(Value::Null);
            &parsed
        }
        other => other,
    };
    let mut out = ProjectNotificationOverride::default();
    let Some(doc) = data.as_object() else {
        return out;
    };
    if let Some(kinds) = doc.get("kinds").and_then(Value::as_object) {
        for (key, value) in kinds {
            let Some(kind) = NotifyKind::parse(key) else {
                continue;
            };
            let Some(channels) = value
                .as_object()
                .and_then(|o| o.get("channels"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let channels = uniq(
                channels
                    .iter()
                    .filter_map(|c| c.as_str().and_then(NotificationChannel::parse))
                    .filter(|c| kind_allows_channel(kind, *c))
                    .collect(),
            );
            let scope = value
                .get("scope")
                .and_then(Value::as_str)
                .and_then(NotificationScope::parse);
            out.kinds
                .insert(kind, NotificationKindSetting { channels, scope });
        }
    }
    out.muted = doc.get("muted") == Some(&Value::Bool(true));
    out
}

/// `EffectiveNotificationSetting`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveNotificationSetting {
    pub channels: Vec<NotificationChannel>,
    pub scope: NotificationScope,
    pub muted: bool,
}

/// Port of `effectiveNotificationSetting`: the setting that applies to `kind` for one user in one project. Per kind
/// the override's entry replaces the global entry, which replaces the default; an entry without `scope` uses the
/// default scope; project-level kinds always resolve to scope `all`; channels the kind does not allow are dropped.
pub fn effective_notification_setting(
    kind: NotifyKind,
    global: Option<&NotificationSettings>,
    override_: Option<&ProjectNotificationOverride>,
) -> EffectiveNotificationSetting {
    let meta = notify_kind_meta(kind);
    let entry = override_
        .and_then(|o| o.kinds.get(&kind))
        .or_else(|| global.and_then(|g| g.kinds.get(&kind)));
    let channels = entry
        .map_or_else(|| meta.default_channels.to_vec(), |e| e.channels.clone())
        .into_iter()
        .filter(|c| kind_allows_channel(kind, *c))
        .collect();
    let scope = if meta.task_scoped {
        entry.and_then(|e| e.scope).unwrap_or(meta.default_scope)
    } else {
        NotificationScope::All
    };
    EffectiveNotificationSetting {
        channels,
        scope,
        muted: override_.is_some_and(|o| o.muted),
    }
}

/// `NOTIFICATION_REASONS`: why a user got a notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum NotificationReason {
    Direct,
    Watching,
    Subscribed,
}

/// `NotificationSchema` / `InAppNotification`: one row of the user's feed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InAppNotification {
    pub id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub activity_id: Option<String>,
    pub kind: NotifyKind,
    pub reason: NotificationReason,
    pub title: String,
    pub body: String,
    /// In-app path opened on click.
    pub url: String,
    pub actor_name: Option<String>,
    pub created_at: String,
    /// When the user marked it read; null = unread.
    pub read_at: Option<String>,
}

/// `NotificationFeedSchema` (`GET /api/me/notifications`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationFeed {
    pub notifications: Vec<InAppNotification>,
    pub unread_count: i64,
    pub next_before: Option<String>,
}

/// `UnreadCountSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadCount {
    pub unread_count: i64,
}

/// Max page size of `GET /api/me/notifications`.
pub const NOTIFICATION_FEED_LIMIT_MAX: u32 = 100;

/// `NotificationFeedQuery` (`GET /api/me/notifications`); `unread` is a `z.stringbool()`, parsed by the route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationFeedQuery {
    pub unread: Option<String>,
    pub limit: Option<i64>,
    pub before: Option<String>,
    pub kind: Option<NotifyKind>,
}
pub fn validate_notification_feed_query(v: &NotificationFeedQuery) -> Check {
    let mut acc = Acc::new();
    if let Some(limit) = v.limit {
        acc.add(
            "limit",
            int_range(limit, 1, i64::from(NOTIFICATION_FEED_LIMIT_MAX)),
        );
    }
    if let Some(before) = &v.before {
        acc.add("before", text_len(before, 1, usize::MAX));
    }
    acc.finish()
}
/// Max ids per `POST /api/me/notifications/read`.
pub const MARK_NOTIFICATIONS_READ_MAX: usize = 200;

/// `MarkNotificationsReadInput`: these ids, or every unread notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum MarkNotificationsReadInput {
    Ids {
        ids: Vec<String>,
    },
    All {
        #[schemars(extend("const" = true))]
        all: bool,
    },
}

/// `WATCH_SOURCES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WatchSource {
    Manual,
    Creator,
    Answer,
    Asked,
}

/// `TaskWatcherSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskWatcher {
    pub user_id: String,
    pub user_name: String,
    pub source: WatchSource,
    pub created_at: String,
}

/// `TaskWatchersSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskWatchers {
    pub watchers: Vec<TaskWatcher>,
    pub count: i64,
    pub watching: bool,
}

/// `NotificationDraft`: a notification derived from an activity row, before the router picks its recipients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDraft {
    pub kind: NotifyKind,
    pub title: String,
    pub body: String,
    /// `awm-<activityId>`.
    pub tag: String,
    /// In-app path opened on click.
    pub url: String,
    /// New status (`*.status_changed` rows).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Users who always get it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct_user_ids: Option<Vec<String>>,
}

/// `NotificationLookup`: what `notificationFromActivity` cannot read from the row itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NotificationLookup {
    pub task_title: Option<String>,
    pub subtask_title: Option<String>,
    pub project_name: Option<String>,
    /// `agent.registered`: whether this registration created the agent.
    pub is_new: Option<bool>,
}

/// Max length of a push endpoint URL.
pub const PUSH_ENDPOINT_MAX: usize = 2000;

/// `PushConfigSchema` (`GET /api/push`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushConfig {
    pub enabled: bool,
    pub public_key: Option<String>,
}

/// `keys` of `PushSubscribeInput`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

/// `PushSubscribeInput` (`POST /api/push/subscriptions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscribeInput {
    pub endpoint: String,
    pub keys: PushKeys,
    pub kinds: Vec<NotifyKind>,
}

/// `PushEndpointInput`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushEndpointInput {
    pub endpoint: String,
}

/// `z.url({ protocol: /^https$/ }).max(2000)`.
// shortcut: https prefix + no whitespace instead of the WHATWG URL parser; upgrade when `url` is a dependency here.
fn push_endpoint(e: &str) -> Check {
    let url = e.to_ascii_lowercase().starts_with("https://")
        && e.len() > "https://".len()
        && !e.contains(char::is_whitespace);
    let mut acc = Acc::new();
    if !url {
        acc.add_root(Err(format_fail(
            "url",
            "Invalid URL",
            serde_json::json!({}),
        )));
    }
    acc.add_root(text_len(e, 0, PUSH_ENDPOINT_MAX));
    acc.finish()
}
pub fn validate_push_endpoint_input(v: &PushEndpointInput) -> Check {
    push_endpoint(&v.endpoint).at("endpoint")
}
pub fn validate_push_subscribe_input(v: &PushSubscribeInput) -> Check {
    let mut acc = Acc::new();
    acc.add("endpoint", push_endpoint(&v.endpoint));
    let mut keys = Acc::new();
    keys.add("p256dh", text_len(&v.keys.p256dh, 1, 200));
    keys.add("auth", text_len(&v.keys.auth, 1, 100));
    acc.add("keys", keys.finish());
    acc.add("kinds", arr_len(v.kinds.len(), 0, NOTIFY_KINDS.len()));
    acc.finish()
}

/// `PushSubscriptionInfoSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionInfo {
    pub id: String,
    pub endpoint: String,
    pub kinds: Vec<NotifyKind>,
    pub created_at: String,
    pub updated_at: String,
    pub last_success_at: Option<String>,
    pub last_error: Option<String>,
}

/// `PushPayloadSchema`: `kind` is a notify kind, `test` or `device`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushPayload {
    pub kind: String,
    pub title: String,
    pub body: String,
    pub tag: String,
    pub url: String,
}

fn as_status(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?;
    ["todo", "in_progress", "in_review", "done", "blocked"]
        .contains(&s)
        .then(|| s.to_string())
}

fn plural_of(n: f64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1.0 { "" } else { "s" })
}

/// `dueText`: `due today` / `due tomorrow` / `due in N days`, or `N day(s) overdue (due YYYY-MM-DD)`.
fn due_text(type_: &str, payload: &Value) -> Option<String> {
    let date = payload.get("dueDate").and_then(Value::as_str);
    if type_ == "task.due_soon" {
        return match payload.get("daysLeft").and_then(Value::as_f64) {
            None => date.map(|d| format!("due {d}")),
            Some(left) if left <= 0.0 => Some("due today".into()),
            Some(1.0) => Some("due tomorrow".into()),
            Some(left) => Some(format!("due in {left} days")),
        };
    }
    if type_ == "task.overdue" {
        let date = date.map(|d| format!(" (due {d})")).unwrap_or_default();
        return Some(match payload.get("daysOverdue").and_then(Value::as_f64) {
            None => format!("overdue{date}"),
            Some(over) => format!("{} overdue{date}", plural_of(over, "day")),
        });
    }
    None
}

/// Port of `notificationFromActivity`: the router's notification for an activity row, or None when the row does not
/// notify. Same rules and text as `classify` plus the router-only kinds; UI changes notify too (the actor line names
/// the agent, else the user, else nobody). Pure: titles and the project name come from `lookup`.
pub fn notification_from_activity(
    row: &ActivityRow,
    lookup: &NotificationLookup,
) -> Option<NotificationDraft> {
    let payload = &row.payload;
    // A question that follows another of the same agent: one notification for the lot.
    if payload.get("followUp").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let to = as_status(payload.get("to"));
    let mut h = ActivityHint {
        id: row.id.clone(),
        type_: row.type_.clone(),
        agent_name: row.agent_name.clone().or_else(|| row.user_name.clone()),
        from: as_status(payload.get("from")),
        status: to.clone(),
        title: lookup.task_title.clone(),
        subtask_title: lookup.subtask_title.clone(),
        ..Default::default()
    };
    if row.type_ == "question.asked" {
        h.question = payload
            .get("question")
            .and_then(Value::as_str)
            .map(str::to_string);
        h.provisional = payload.get("provisional").and_then(Value::as_bool);
    }
    if row.type_ == "comment.mentioned" {
        h.comment = payload
            .get("excerpt")
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    if row.type_ == "agent.registered" {
        h.is_new = lookup.is_new;
    }
    let rule = find_rule(&h, true)?;
    let spec = spec_for(
        rule,
        &h,
        &row.project_id,
        row.task_id.as_deref(),
        lookup.project_name.as_deref(),
        due_text(&row.type_, payload),
    );
    let mut draft = NotificationDraft {
        kind: spec.kind,
        title: spec.title,
        body: spec.body,
        tag: spec.tag,
        url: spec.url,
        status: to,
        direct_user_ids: None,
    };
    if row.type_ == "question.asked"
        && let Some(id) = payload
            .get("toUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        draft.direct_user_ids = Some(vec![id.to_string()]);
    }
    if row.type_ == "comment.mentioned" {
        let ids: Vec<String> = payload
            .get("mentions")
            .and_then(Value::as_array)
            .map(|a| a.as_slice())
            .unwrap_or_default()
            .iter()
            .filter(|m| m.get("kind").and_then(Value::as_str) == Some("user"))
            .filter_map(|m| {
                m.get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string)
            .collect();
        if !ids.is_empty() {
            draft.direct_user_ids = Some(uniq(ids));
        }
        if let Some(c) = payload.get("commentId").and_then(Value::as_str) {
            draft.url = format!("{}#comment-{c}", draft.url);
        }
    }
    Some(draft)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(type_: &str, payload: Value) -> ActivityRow {
        ActivityRow {
            id: "a1".into(),
            type_: type_.into(),
            project_id: "p1".into(),
            task_id: Some("t1".into()),
            subtask_id: None,
            agent_name: None,
            user_name: None,
            payload,
        }
    }
    fn lookup() -> NotificationLookup {
        NotificationLookup {
            task_title: Some("Ship it".into()),
            project_name: Some("Proj".into()),
            ..Default::default()
        }
    }

    #[test]
    fn due_soon_text_by_days_left() {
        let body = |days_left: i64| {
            notification_from_activity(
                &row(
                    "task.due_soon",
                    json!({"dueDate": "2026-10-15", "daysLeft": days_left}),
                ),
                &lookup(),
            )
            .unwrap()
            .body
        };
        assert_eq!(body(0), "Ship it \u{2014} due today\nProj");
        assert_eq!(body(1), "Ship it \u{2014} due tomorrow\nProj");
        assert_eq!(body(2), "Ship it \u{2014} due in 2 days\nProj");
        let d = notification_from_activity(
            &row(
                "task.due_soon",
                json!({"dueDate": "2026-10-15", "daysLeft": 2}),
            ),
            &lookup(),
        )
        .unwrap();
        assert_eq!(d.kind, NotifyKind::Due);
        assert_eq!(d.title, "Task due soon");
        assert_eq!(d.url, "/projects/p1/tasks/t1");
        assert_eq!(d.tag, "awm-a1");
    }

    #[test]
    fn overdue_text() {
        let one = notification_from_activity(
            &row(
                "task.overdue",
                json!({"dueDate": "2026-10-12", "daysOverdue": 1}),
            ),
            &lookup(),
        )
        .unwrap();
        assert_eq!(one.kind, NotifyKind::Due);
        assert_eq!(one.title, "Task overdue");
        assert_eq!(
            one.body,
            "Ship it \u{2014} 1 day overdue (due 2026-10-12)\nProj"
        );
        let many = notification_from_activity(
            &row(
                "task.overdue",
                json!({"dueDate": "2026-10-10", "daysOverdue": 3}),
            ),
            &lookup(),
        )
        .unwrap();
        assert_eq!(
            many.body,
            "Ship it \u{2014} 3 days overdue (due 2026-10-10)\nProj"
        );
    }

    #[test]
    fn is_router_only_with_defaults() {
        assert!(!browser_notify_kinds().contains(&NotifyKind::Due));
        let meta = notify_kind_meta(NotifyKind::Due);
        assert!(meta.task_scoped);
        assert_eq!(meta.default_scope, NotificationScope::All);
        assert_eq!(
            meta.default_channels,
            [NotificationChannel::InApp, NotificationChannel::Push]
        );
    }

    #[test]
    fn browser_kinds_skip_router_only_and_rule_less_kinds() {
        use NotifyKind::*;
        assert_eq!(
            browser_notify_kinds(),
            [
                NeedsInput,
                Blocked,
                Done,
                InReview,
                AgentRegistered,
                Orphaned,
                AgentStale
            ]
        );
    }

    #[test]
    fn classify_browser_path() {
        let ev = |agent: Option<&str>, type_: &str, status: Option<&str>| ServerEvent {
            type_: "activity.added".into(),
            project_id: "p 1".into(),
            task_id: Some("t1".into()),
            activity: Some(ActivityHint {
                id: "x9".into(),
                type_: type_.into(),
                status: status.map(str::to_string),
                title: Some("Ship it".into()),
                agent_name: agent.map(str::to_string),
                ..Default::default()
            }),
        };
        let spec = classify(
            &ev(Some("bot"), "task.status_changed", Some("done")),
            Some("Proj"),
        )
        .unwrap();
        assert_eq!(spec.kind, NotifyKind::Done);
        assert_eq!(spec.body, "Ship it\nby bot \u{b7} Proj");
        assert_eq!(spec.url, "/projects/p%201/tasks/t1");
        assert_eq!(spec.group_key, "done|t1");
        assert_eq!((spec.plural)(3), "3 tasks done");
        assert_eq!(spec.item, "Ship it");
        // UI-originated and router-only changes never notify on the browser path.
        assert!(classify(&ev(None, "task.status_changed", Some("done")), None).is_none());
        assert!(classify(&ev(Some("bot"), "task.status_changed", Some("todo")), None).is_none());
    }

    #[test]
    fn router_status_changed_and_mentions() {
        let mut r = row(
            "task.status_changed",
            json!({"from": "todo", "to": "in_progress"}),
        );
        r.user_name = Some("Ann".into());
        let d = notification_from_activity(&r, &lookup()).unwrap();
        assert_eq!(d.kind, NotifyKind::StatusChanged);
        assert_eq!(d.body, "Ship it -> In progress\nby Ann \u{b7} Proj");
        assert_eq!(d.status.as_deref(), Some("in_progress"));
        let m = row(
            "comment.mentioned",
            json!({"excerpt": "hi", "commentId": "c1", "mentions": [
                {"kind": "user", "id": "u1"}, {"kind": "agent", "id": "a1"}, {"kind": "user", "id": "u1"}, {"kind": "user", "id": ""}]}),
        );
        let d = notification_from_activity(&m, &NotificationLookup::default()).unwrap();
        assert_eq!(d.kind, NotifyKind::Mentioned);
        assert_eq!(d.body, "hi\nTask");
        assert_eq!(d.direct_user_ids, Some(vec!["u1".to_string()]));
        assert_eq!(d.url, "/projects/p1/tasks/t1#comment-c1");
        let q = row(
            "question.asked",
            json!({"question": "why?", "toUserId": "u2"}),
        );
        let d = notification_from_activity(&q, &lookup()).unwrap();
        assert_eq!(d.body, "Ship it: why?\nProj");
        assert_eq!(d.direct_user_ids, Some(vec!["u2".to_string()]));
        // Answered provisionally (owner away): no notification, not even to the addressee.
        let q = row(
            "question.asked",
            json!({"question": "why?", "toUserId": "u2", "provisional": true}),
        );
        assert!(notification_from_activity(&q, &lookup()).is_none());
        // A row that does not notify.
        assert!(notification_from_activity(&row("task.created", json!({})), &lookup()).is_none());
        assert!(
            notification_from_activity(
                &row("task.status_changed", json!({"to": "todo"})),
                &lookup()
            )
            .is_some()
        );
        assert!(
            notification_from_activity(&row("agent.registered", json!({})), &lookup()).is_none()
        );
    }

    #[test]
    fn stored_settings_are_read_leniently() {
        let raw = json!({"kinds": {
            "done": {"channels": ["inApp", "bogus", "inApp", "email"], "scope": "all"},
            "projectDigest": {"channels": ["email", "push"], "scope": "nope"},
            "unknownKind": {"channels": ["push"]},
            "blocked": {"channels": "push"}},
            "muted": true});
        for input in [raw.clone(), Value::String(raw.to_string())] {
            let s = parse_stored_notification_settings(&input);
            assert!(s.muted);
            assert_eq!(s.kinds.len(), 2);
            assert_eq!(
                s.kinds[&NotifyKind::Done],
                NotificationKindSetting {
                    channels: vec![NotificationChannel::InApp, NotificationChannel::Email],
                    scope: Some(NotificationScope::All)
                }
            );
            assert_eq!(
                s.kinds[&NotifyKind::ProjectDigest],
                NotificationKindSetting {
                    channels: vec![NotificationChannel::Email],
                    scope: None
                }
            );
        }
        assert_eq!(
            parse_stored_notification_settings(&json!("not json")),
            ProjectNotificationOverride::default()
        );
        assert_eq!(
            parse_stored_notification_settings(&json!([1])),
            ProjectNotificationOverride::default()
        );
    }

    #[test]
    fn effective_setting_precedence() {
        let global = NotificationSettings {
            kinds: BTreeMap::from([(
                NotifyKind::Done,
                NotificationKindSetting {
                    channels: vec![NotificationChannel::Push],
                    scope: None,
                },
            )]),
        };
        let over = ProjectNotificationOverride {
            kinds: BTreeMap::from([(
                NotifyKind::Blocked,
                NotificationKindSetting {
                    channels: vec![],
                    scope: Some(NotificationScope::All),
                },
            )]),
            muted: true,
        };
        let d = effective_notification_setting(NotifyKind::Done, Some(&global), Some(&over));
        assert_eq!(d.channels, [NotificationChannel::Push]);
        assert_eq!(d.scope, NotificationScope::Watched);
        assert!(d.muted);
        let b = effective_notification_setting(NotifyKind::Blocked, Some(&global), Some(&over));
        assert!(b.channels.is_empty());
        assert_eq!(b.scope, NotificationScope::All);
        let m = effective_notification_setting(NotifyKind::Mentioned, None, None);
        assert_eq!(
            m.channels,
            [NotificationChannel::InApp, NotificationChannel::Push]
        );
        assert_eq!(m.scope, NotificationScope::All);
        assert!(!m.muted);
        assert!(!kind_allows_channel(
            NotifyKind::ProjectDigest,
            NotificationChannel::Push
        ));
        assert!(kind_allows_channel(
            NotifyKind::ProjectDigest,
            NotificationChannel::Email
        ));
    }

    #[test]
    fn default_settings_list_every_kind() {
        let d = default_notification_settings();
        assert_eq!(d.kinds.len(), NOTIFY_KINDS.len());
        assert_eq!(
            d.kinds[&NotifyKind::Done].scope,
            Some(NotificationScope::Watched)
        );
        assert_eq!(d.kinds[&NotifyKind::Mentioned].scope, None);
        assert_eq!(
            serde_json::to_value(&d).unwrap()["kinds"]["needsInput"]["channels"],
            json!(["inApp", "push"])
        );
    }
}
