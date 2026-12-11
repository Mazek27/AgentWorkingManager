//! Port of `packages/server/src/services/webhooks.ts`: outgoing webhooks (CONTRACT "Webhooks"): config CRUD (activity
//! `webhook.*`, event `webhook.changed`), the transactional outbox fed by `activity.on_recorded`, and the claim /
//! record / recover / prune steps the dispatcher runs. Delivery state changes write no activity (documented
//! exception) but emit `webhook.changed`.
//!
//! SQL lives in `awm_db::repo::webhooks`. Not here (other tickets):
//! * the notification router's `webhook` channel adapter (`webhookChannelAdapter`): the router service does not exist
//!   yet, so [`WebhooksService::enqueue_notification_in`] takes the pure [`NotificationInput`] of the envelope module
//!   instead of `Recipient` + `NotificationEvent`; the router ticket wraps it.
//! * the dispatcher (HTTP sending, timers) calls `claim_due` / `claim_by_id` / `record_attempt` /
//!   `recover_expired_leases` / `prune` / `next_wake_at`.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::log::{Logger, logger};
use crate::util::{iso, new_id, now};
use crate::webhooks::envelope::{
    DigestDeliveryData, EntityRow, Envelope, NotificationInput, build_envelope, digest_envelope,
    notification_envelope, ping_envelope,
};
use crate::webhooks::js::clip;
use crate::webhooks::ssrf::{WebhookPolicy, static_url_problem};
use crate::webhooks::{AttemptResult, DeliveryJob, JobDelivery, JobWebhook};
use awm_db::Tx;
use awm_db::repo::webhooks::{self as repo, AttemptRow};
use awm_db::rows::{WebhookDeliveriesRow, WebhooksRow};
use awm_shared::model_a::{Activity, ActivityType, Status};
use awm_shared::model_d::{
    CreateWebhookInput, DeliveryStatus, IdName, ListDeliveriesQuery, ServerEvent, ServerEventType,
    UpdateWebhookInput, WEBHOOK_RETRY_DELAYS_MS, WEBHOOK_STATUS_EVENTS, Webhook, WebhookDelivery,
    WebhookDeliveryDetail, WebhookEnvelope, WebhookEventType, WebhookFormat, WebhookLastDelivery,
    webhook_limits,
};
use chrono::DateTime;
use serde_json::{Map, Value, json};
use std::sync::{Arc, Mutex};

pub const AUTO_DISABLE_REASON: &str = "10 consecutive failed deliveries";
pub const CANCELLED_ERROR: &str = "cancelled: webhook disabled";
pub const QUEUE_FULL_ERROR: &str = "queue full";
const RETRY_AFTER_MIN_MS: u64 = 1_000;
const RETRY_AFTER_MAX_MS: u64 = 30 * 60_000;

/// Settings that change at run time (`startServer` fills `self_port` / `public_url` once the server listens).
#[derive(Debug, Clone, Default)]
pub struct WebhooksSettings {
    /// `AWM_WEBHOOK_ALLOW_PRIVATE=1` (see `WebhookPolicy`).
    pub allow_private: bool,
    /// AWM's own port (blocked as a target on loopback / private addresses).
    pub self_port: Option<u16>,
    /// Base URL for links in envelopes (`AWM_PUBLIC_URL`, else the server URL); `None` = no links.
    pub public_url: Option<String>,
}

/// `WebhooksConfig` of `services/webhooks.ts`, injected with `Services::with_config`.
#[derive(Clone, Default)]
pub struct WebhooksConfig {
    pub settings: WebhooksSettings,
    /// Jitter source in [0, 1) (tests); default: the OS random source.
    pub random: Option<Arc<dyn Fn() -> f64 + Send + Sync>>,
    /// Logger of the `webhooks` subsystem (tests capture it).
    pub logger: Option<Logger>,
}

/// `queueCounts()`: `pending` includes `sending`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueCounts {
    pub pending: i64,
    pub failed: i64,
}

#[derive(Clone)]
pub struct WebhooksService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    settings: Arc<Mutex<WebhooksSettings>>,
    random: Arc<dyn Fn() -> f64 + Send + Sync>,
    log: Logger,
}

fn os_random() -> f64 {
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).expect("the OS random source failed");
    f64::from(u32::from_le_bytes(b)) / 4_294_967_296.0
}

impl Service for WebhooksService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<WebhooksConfig>();
        let this = Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            settings: Arc::new(Mutex::new(cfg.settings.clone())),
            random: cfg.random.clone().unwrap_or_else(|| Arc::new(os_random)),
            log: cfg.logger.clone().unwrap_or_else(|| logger("webhooks")),
        };
        // The outbox writer (Node: `deps.activity.onRecorded(enqueueForActivity)`).
        let hook = this.clone();
        this.activity.on_recorded(Arc::new(move |tx, row, _opts| {
            let hook = hook.clone();
            Box::pin(async move { hook.enqueue_for_activity(tx, row).await })
        }));
        this
    }
}

// --- pure helpers

fn to_iso(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn internal(what: &str, id: &str, e: impl std::fmt::Display) -> AwmError {
    AwmError::Internal(format!("webhook {id}: bad {what}: {e}"))
}

/// `maskWebhookUrl`: `{ urlDisplay, urlHost }` of a webhook URL. The path and query secrets are cut to the first path
/// segment and the last 4 characters (`https://hooks.slack.com/services/…a9Xz`); an unparsable URL gives `…` / ``.
pub fn mask_webhook_url(raw: &str) -> (String, String) {
    let Ok(u) = url::Url::parse(raw) else {
        return ("…".into(), String::new());
    };
    let host = match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    };
    let origin = format!("{}://{host}/", u.scheme());
    let path = u.path().strip_prefix('/').unwrap_or(u.path());
    let search = match u.query() {
        Some(q) if !q.is_empty() => format!("?{q}"),
        _ => String::new(),
    };
    let rest = format!("{path}{search}");
    if rest.is_empty() {
        return (origin, host);
    }
    let segments: Vec<&str> = path.split('/').collect();
    let prefix = match segments.first() {
        Some(first) if segments.len() > 1 && !first.is_empty() => format!("{first}/"),
        _ => String::new(),
    };
    let units: Vec<char> = rest.chars().collect();
    let tail: String = if rest.encode_utf16().count() > 8 {
        units[units.len() - 4..].iter().collect()
    } else {
        String::new()
    };
    (format!("{origin}{prefix}…{tail}"), host)
}

fn event_name(e: WebhookEventType) -> String {
    serde_json::to_value(e)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn status_name(s: Status) -> String {
    serde_json::to_value(s)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn list_text(v: &[String]) -> String {
    json!(v).to_string()
}

fn map_text(v: &std::collections::BTreeMap<String, String>) -> String {
    json!(v).to_string()
}

/// `sameSet`: both null, or the same elements.
fn same_set(a: &Option<Vec<String>>, b: &Option<Vec<String>>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a.len() == b.len() && a.iter().all(|x| b.contains(x)),
        (None, None) => true,
        _ => false,
    }
}

fn string_list(text: &str) -> Vec<String> {
    serde_json::from_str(text).unwrap_or_default()
}

fn opt_string_list(text: &Option<String>) -> Option<Vec<String>> {
    text.as_deref().and_then(|t| {
        serde_json::from_str::<Option<Vec<String>>>(t)
            .ok()
            .flatten()
    })
}

/// Normalised text of a stored headers object (`null` = none), for `sameJson`.
fn headers_text(text: &Option<String>) -> Option<String> {
    let v: Value = serde_json::from_str(text.as_deref()?).ok()?;
    Some(v.to_string())
}

/// Whether the webhook subscribes to `row`: its type, and for `*.status_changed` the `payload.to` filter.
fn matches(hook: &WebhooksRow, row: &Activity) -> bool {
    let kind = serde_json::to_value(row.activity_type)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    if !string_list(&hook.events).contains(&kind) {
        return false;
    }
    if !WEBHOOK_STATUS_EVENTS.contains(&kind.as_str()) {
        return true;
    }
    match opt_string_list(&hook.to_statuses) {
        None => true,
        Some(allowed) => row
            .payload
            .get("to")
            .and_then(Value::as_str)
            .is_some_and(|to| allowed.iter().any(|a| a == to)),
    }
}

fn entity_row(r: Option<(String, String, bool)>) -> Option<EntityRow> {
    r.map(|(title, status, deleted)| EntityRow {
        title,
        status,
        deleted,
    })
}

fn changed_event(project_id: &str, webhook_id: &str) -> ServerEvent {
    ServerEvent {
        webhook_id: Some(webhook_id.to_string()),
        ..ServerEvent::new(ServerEventType::WebhookChanged, project_id)
    }
}

fn to_delivery(row: &WebhookDeliveriesRow) -> Result<WebhookDelivery, AwmError> {
    serde_json::from_value(json!({
        "id": row.id,
        "webhookId": row.webhook_id,
        "projectId": row.project_id,
        "activityId": row.activity_id,
        "event": row.event,
        "status": row.status,
        "attempts": row.attempts,
        "nextAttemptAt": row.next_attempt_at,
        "lastAttemptAt": row.last_attempt_at,
        "responseStatus": row.response_status,
        "responseSnippet": row.response_snippet,
        "error": row.error,
        "durationMs": row.duration_ms,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    }))
    .map_err(|e| internal("delivery", &row.id, e))
}

fn to_detail(row: &WebhookDeliveriesRow) -> Result<WebhookDeliveryDetail, AwmError> {
    let envelope: WebhookEnvelope =
        serde_json::from_str(&row.envelope).map_err(|e| internal("envelope", &row.id, e))?;
    Ok(WebhookDeliveryDetail {
        delivery: to_delivery(row)?,
        envelope,
    })
}

fn job_of(d: &WebhookDeliveriesRow, w: &WebhooksRow) -> Result<DeliveryJob, AwmError> {
    let envelope = serde_json::from_str::<Value>(&d.envelope)
        .ok()
        .and_then(|v| Envelope::from_value(&v))
        .ok_or_else(|| internal("envelope", &d.id, "not a version 1 envelope"))?;
    let headers = match &w.headers {
        None => None,
        Some(text) => {
            let m: Map<String, Value> =
                serde_json::from_str(text).map_err(|e| internal("headers", &w.id, e))?;
            Some(
                m.into_iter()
                    .map(|(k, v)| (k, v.as_str().unwrap_or_default().to_string()))
                    .collect(),
            )
        }
    };
    let format: WebhookFormat = serde_json::from_value(Value::String(w.format.clone()))
        .map_err(|e| internal("format", &w.id, e))?;
    Ok(DeliveryJob {
        delivery: JobDelivery {
            id: d.id.clone(),
            event: d.event.clone(),
            envelope,
        },
        webhook: JobWebhook {
            id: w.id.clone(),
            url: w.url.clone(),
            format,
            secret: w.secret.clone(),
            headers,
        },
    })
}

/// A new `pending` delivery, or a `failed` one ("queue full") when the webhook already has too many pending.
fn new_delivery(
    hook_id: &str,
    project_id: &str,
    activity_id: Option<String>,
    event: &str,
    envelope: &Envelope,
    full: bool,
    ts: &str,
) -> WebhookDeliveriesRow {
    WebhookDeliveriesRow {
        id: new_id(),
        webhook_id: hook_id.to_string(),
        project_id: project_id.to_string(),
        activity_id,
        event: event.to_string(),
        envelope: envelope.to_json(),
        status: if full { "failed" } else { "pending" }.into(),
        attempts: 0,
        next_attempt_at: (!full).then(|| ts.to_string()),
        lease_until: None,
        last_attempt_at: None,
        response_status: None,
        response_snippet: None,
        error: full.then(|| QUEUE_FULL_ERROR.to_string()),
        duration_ms: None,
        created_at: ts.to_string(),
        updated_at: ts.to_string(),
    }
}

impl WebhooksService {
    /// Changes the run-time settings (`self_port` / `public_url` once the server listens; tests flip `allow_private`).
    pub fn update_settings(&self, f: impl FnOnce(&mut WebhooksSettings)) {
        f(&mut self.settings.lock().unwrap_or_else(|p| p.into_inner()));
    }

    fn settings(&self) -> WebhooksSettings {
        self.settings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn assert_url(&self, url: &str) -> Result<(), AwmError> {
        let s = self.settings();
        let policy = WebhookPolicy {
            allow_private: s.allow_private,
            self_port: s.self_port,
        };
        match static_url_problem(url, &policy) {
            Some(problem) => Err(AwmError::InvalidInput(problem)),
            None => Ok(()),
        }
    }

    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    async fn must_get_row_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<WebhooksRow, AwmError> {
        repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook", id, None))
    }

    async fn must_get_delivery_in(
        tx: &mut Tx<ServerEvent>,
        id: &str,
    ) -> Result<WebhookDeliveriesRow, AwmError> {
        repo::get_delivery(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook delivery", id, None))
    }

    async fn project_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<IdName, AwmError> {
        repo::project_ref(tx.conn(), id)
            .await?
            .map(|(id, name)| IdName { id, name })
            .ok_or_else(|| AwmError::not_found("Project", id, None))
    }

    async fn to_webhook(
        conn: &mut sqlx::SqliteConnection,
        row: &WebhooksRow,
    ) -> Result<Webhook, AwmError> {
        let (url_display, url_host) = mask_webhook_url(&row.url);
        let headers: Option<Map<String, Value>> = match &row.headers {
            None => None,
            Some(t) => Some(serde_json::from_str(t).map_err(|e| internal("headers", &row.id, e))?),
        };
        let last_delivery = match repo::last_delivery(conn, &row.id).await? {
            None => None,
            Some((status, last_attempt_at, created_at, response_status)) => {
                Some(WebhookLastDelivery {
                    status: serde_json::from_value::<DeliveryStatus>(Value::String(status))
                        .map_err(|e| internal("delivery status", &row.id, e))?,
                    at: last_attempt_at.unwrap_or(created_at),
                    response_status,
                })
            }
        };
        let user_name = match &row.user_id {
            Some(id) => repo::user_name(conn, id).await?,
            None => None,
        };
        Ok(Webhook {
            id: row.id.clone(),
            project_id: row.project_id.clone(),
            name: row.name.clone(),
            url_display,
            url_host,
            format: serde_json::from_value(Value::String(row.format.clone()))
                .map_err(|e| internal("format", &row.id, e))?,
            events: serde_json::from_str(&row.events)
                .map_err(|e| internal("events", &row.id, e))?,
            to_statuses: match &row.to_statuses {
                None => None,
                Some(t) => {
                    serde_json::from_str(t).map_err(|e| internal("toStatuses", &row.id, e))?
                }
            },
            enabled: row.enabled,
            has_secret: row.secret.is_some(),
            header_names: headers
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default(),
            consecutive_failures: row.consecutive_failures,
            disabled_reason: row.disabled_reason.clone(),
            last_delivery,
            user_id: row.user_id.clone(),
            user_name,
            created_at: row.created_at.clone(),
            updated_at: row.updated_at.clone(),
        })
    }

    // --- reads

    /// Delivery rows by state for the metrics endpoint: `pending` (incl. `sending`) and `failed`.
    pub async fn queue_counts(&self) -> Result<QueueCounts, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let rows = repo::queue_counts(&mut c).await?;
        let n = |s: &str| {
            rows.iter()
                .find(|(status, _)| status == s)
                .map_or(0, |(_, n)| *n)
        };
        Ok(QueueCounts {
            pending: n("pending") + n("sending"),
            failed: n("failed"),
        })
    }

    /// Webhooks of the project by creation time; NotFound for an unknown project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<Webhook>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if repo::project_ref(&mut c, project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        let mut out = Vec::new();
        for row in repo::list_in_project(&mut c, project_id).await? {
            out.push(Self::to_webhook(&mut c, &row).await?);
        }
        Ok(out)
    }

    pub async fn must_get(&self, id: &str) -> Result<Webhook, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let row = repo::get(&mut c, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook", id, None))?;
        Self::to_webhook(&mut c, &row).await
    }

    /// Newest first; NotFound for an unknown webhook.
    pub async fn list_deliveries(
        &self,
        webhook_id: &str,
        q: &ListDeliveriesQuery,
    ) -> Result<Vec<WebhookDelivery>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if repo::get(&mut c, webhook_id).await?.is_none() {
            return Err(AwmError::not_found("Webhook", webhook_id, None));
        }
        let status = q.status.map(|s| {
            serde_json::to_value(s)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
        });
        repo::list_deliveries(&mut c, webhook_id, status.as_deref(), i64::from(q.limit))
            .await?
            .iter()
            .map(to_delivery)
            .collect()
    }

    pub async fn get_delivery(&self, id: &str) -> Result<WebhookDeliveryDetail, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let row = repo::get_delivery(&mut c, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook delivery", id, None))?;
        to_detail(&row)
    }

    pub async fn get_delivery_summary(&self, id: &str) -> Result<WebhookDelivery, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let row = repo::get_delivery(&mut c, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Webhook delivery", id, None))?;
        to_delivery(&row)
    }

    // --- config writes

    /// 404 unknown project, 409 over 20 per project (or a personal webhook without a signed-in user),
    /// InvalidInput (400) for a blocked URL. The input is validated (`validate_create_webhook`) by the caller.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateWebhookInput,
        actor: &Actor,
    ) -> Result<Webhook, AwmError> {
        // A personal webhook belongs to the signed-in user and only receives the notifications routed to them.
        let personal = input.personal == Some(true);
        let owner = if personal { current_user() } else { None };
        if personal && owner.is_none() {
            return Err(AwmError::Conflict(
                "Personal webhooks need a signed-in user".into(),
            ));
        }
        let (this, project_id, actor_id) =
            (self.clone(), project_id.to_string(), actor.agent_id.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project = Self::project_in(tx, &project_id).await?;
                    if repo::count_in_project(tx.conn(), &project.id).await?
                        >= i64::from(webhook_limits::MAX_PER_PROJECT)
                    {
                        return Err(AwmError::Conflict(format!(
                            "Too many webhooks (max {} per project)",
                            webhook_limits::MAX_PER_PROJECT
                        )));
                    }
                    this.assert_url(&input.url)?;
                    let ts = now();
                    let events: Vec<String> = if owner.is_some() {
                        vec![]
                    } else {
                        input.events.iter().map(|e| event_name(*e)).collect()
                    };
                    let to_statuses: Option<Vec<String>> = if owner.is_some() {
                        None
                    } else {
                        input
                            .to_statuses
                            .clone()
                            .flatten()
                            .map(|s| s.into_iter().map(status_name).collect())
                    };
                    let row = WebhooksRow {
                        id: new_id(),
                        project_id: project.id.clone(),
                        name: input.name.clone(),
                        url: input.url.clone(),
                        format: serde_json::to_value(input.format)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap_or_default(),
                        events: list_text(&events),
                        to_statuses: to_statuses.as_deref().map(list_text),
                        secret: input.secret.clone(),
                        headers: input
                            .headers
                            .as_ref()
                            .filter(|h| !h.is_empty())
                            .map(map_text),
                        enabled: input.enabled.unwrap_or(true),
                        consecutive_failures: 0,
                        disabled_reason: None,
                        created_at: ts.clone(),
                        updated_at: ts,
                        user_id: owner.as_ref().map(|u| u.id.clone()),
                    };
                    repo::insert(tx.conn(), &row).await?;
                    let mut payload = Map::new();
                    payload.insert("name".into(), json!(row.name));
                    payload.insert("host".into(), json!(mask_webhook_url(&row.url).1));
                    payload.insert("events".into(), json!(events));
                    payload.insert("format".into(), json!(row.format));
                    this.activity
                        .record(
                            tx,
                            RecordActivityInput {
                                agent_id: actor_id,
                                ..RecordActivityInput::new(
                                    project.id.clone(),
                                    ActivityType::WebhookCreated,
                                    payload,
                                )
                            },
                            Default::default(),
                        )
                        .await?;
                    tx.emit(changed_event(&project.id, &row.id));
                    Self::to_webhook(tx.conn(), &row).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Diffs the fields (a no-op writes no activity). Re-enabling resets `consecutive_failures` / `disabled_reason`;
    /// disabling cancels pending deliveries. Activity `webhook.updated {name, changed}` lists field names only.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateWebhookInput,
        actor: &Actor,
    ) -> Result<Webhook, AwmError> {
        let (this, id, actor_id) = (self.clone(), id.to_string(), actor.agent_id.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_row_in(tx, &id).await?;
                    let mut next = cur.clone();
                    let mut changed: Vec<&str> = Vec::new();
                    if let Some(name) = &input.name
                        && *name != cur.name
                    {
                        next.name = name.clone();
                        changed.push("name");
                    }
                    if let Some(url) = &input.url
                        && *url != cur.url
                    {
                        this.assert_url(url)?;
                        next.url = url.clone();
                        changed.push("url");
                    }
                    if let Some(format) = input.format {
                        let f = serde_json::to_value(format)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap_or_default();
                        if f != cur.format {
                            next.format = f;
                            changed.push("format");
                        }
                    }
                    if let Some(events) = &input.events {
                        let names: Vec<String> = events.iter().map(|e| event_name(*e)).collect();
                        if !same_set(&Some(names.clone()), &Some(string_list(&cur.events))) {
                            next.events = list_text(&names);
                            changed.push("events");
                        }
                    }
                    if let Some(to) = &input.to_statuses {
                        let names: Option<Vec<String>> = to
                            .as_ref()
                            .map(|s| s.iter().map(|x| status_name(*x)).collect());
                        if !same_set(&names, &opt_string_list(&cur.to_statuses)) {
                            next.to_statuses = names.as_deref().map(list_text);
                            changed.push("toStatuses");
                        }
                    }
                    if let Some(secret) = &input.secret
                        && *secret != cur.secret
                    {
                        next.secret = secret.clone();
                        changed.push("secret");
                    }
                    if let Some(headers) = &input.headers {
                        let text = headers.as_ref().filter(|h| !h.is_empty()).map(map_text);
                        if headers_text(&text) != headers_text(&cur.headers) {
                            next.headers = text;
                            changed.push("headers");
                        }
                    }
                    let ts = now();
                    if let Some(enabled) = input.enabled
                        && enabled != cur.enabled
                    {
                        next.enabled = enabled;
                        changed.push("enabled");
                        if enabled {
                            next.consecutive_failures = 0;
                            next.disabled_reason = None;
                        } else {
                            repo::cancel_pending(tx.conn(), &id, CANCELLED_ERROR, &ts).await?;
                        }
                    }
                    if changed.is_empty() {
                        return Self::to_webhook(tx.conn(), &cur).await;
                    }
                    next.updated_at = ts;
                    repo::update(tx.conn(), &next).await?;
                    let mut payload = Map::new();
                    payload.insert("name".into(), json!(next.name));
                    payload.insert("changed".into(), json!(changed));
                    this.activity
                        .record(
                            tx,
                            RecordActivityInput {
                                agent_id: actor_id,
                                ..RecordActivityInput::new(
                                    cur.project_id.clone(),
                                    ActivityType::WebhookUpdated,
                                    payload,
                                )
                            },
                            Default::default(),
                        )
                        .await?;
                    tx.emit(changed_event(&cur.project_id, &id));
                    Self::to_webhook(tx.conn(), &next).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Hard delete; deliveries cascade (an in-flight attempt result is then ignored).
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, id, actor_id) = (self.clone(), id.to_string(), actor.agent_id.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_row_in(tx, &id).await?;
                    // The digest schedule goes with its webhook (cascade): leave a notice that survives it until dismissed.
                    let digest_off = repo::has_digest(tx.conn(), &id).await?;
                    repo::delete(tx.conn(), &id).await?;
                    if digest_off {
                        repo::upsert_digest_notice(tx.conn(), &cur.project_id, &cur.name, &now())
                            .await?;
                        tx.emit(ServerEvent::new(
                            ServerEventType::ProjectChanged,
                            cur.project_id.clone(),
                        ));
                    }
                    let mut payload = Map::new();
                    payload.insert("name".into(), json!(cur.name));
                    payload.insert("host".into(), json!(mask_webhook_url(&cur.url).1));
                    this.activity
                        .record(
                            tx,
                            RecordActivityInput {
                                agent_id: actor_id,
                                ..RecordActivityInput::new(
                                    cur.project_id.clone(),
                                    ActivityType::WebhookDeleted,
                                    payload,
                                )
                            },
                            Default::default(),
                        )
                        .await?;
                    tx.emit(changed_event(&cur.project_id, &id));
                    Ok(())
                })
            })
            .await?;
        self.touch(actor).await
    }

    // --- outbox

    /// Whether `pending` deliveries of the webhook reached the queue limit.
    async fn queue_full(tx: &mut Tx<ServerEvent>, hook_id: &str) -> Result<bool, AwmError> {
        Ok(
            repo::count_pending(tx.conn(), hook_id).await?
                >= i64::from(webhook_limits::MAX_PENDING),
        )
    }

    /// Outbox writer, registered with `activity.on_recorded`: one `pending` delivery per enabled webhook of the
    /// row's project that subscribes to its type (and, for `*.status_changed`, whose `toStatuses` allows
    /// `payload.to`). Runs in a savepoint inside the caller's transaction, so a rollback of the change drops
    /// the deliveries too; any error here is logged and rolled back to the savepoint, never failing the change.
    pub async fn enqueue_for_activity(
        &self,
        tx: &mut Tx<ServerEvent>,
        row: &Activity,
    ) -> Result<(), AwmError> {
        let kind = serde_json::to_value(row.activity_type)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        if kind.starts_with("webhook.") {
            return Ok(());
        }
        // Mirror rows (`task.relations_changed` on the other task of a relation) are history only: one action, one delivery.
        if row.payload.get("mirror") == Some(&Value::Bool(true)) {
            return Ok(());
        }
        let (this, row) = (self.clone(), row.clone());
        let res: Result<(), AwmError> = tx
            .nested(|tx| {
                Box::pin(async move {
                    let hooks: Vec<WebhooksRow> = repo::enabled_shared(tx.conn(), &row.project_id)
                        .await?
                        .into_iter()
                        .filter(|h| matches(h, &row))
                        .collect();
                    if hooks.is_empty() {
                        return Ok(());
                    }
                    let project = Self::project_in(tx, &row.project_id).await?;
                    let task = match &row.task_id {
                        Some(id) => entity_row(repo::task_entity(tx.conn(), id).await?),
                        None => None,
                    };
                    let subtask = match &row.subtask_id {
                        Some(id) => entity_row(repo::subtask_entity(tx.conn(), id).await?),
                        None => None,
                    };
                    let public_url = this.settings().public_url;
                    let envelope = build_envelope(
                        &row,
                        &project,
                        public_url.as_deref(),
                        task.as_ref(),
                        subtask.as_ref(),
                    );
                    let ts = now();
                    for hook in &hooks {
                        let full = Self::queue_full(tx, &hook.id).await?;
                        let d = new_delivery(
                            &hook.id,
                            &row.project_id,
                            Some(row.id.clone()),
                            &envelope.event,
                            &envelope,
                            full,
                            &ts,
                        );
                        repo::insert_delivery(tx.conn(), &d).await?;
                        tx.emit(changed_event(&row.project_id, &hook.id));
                    }
                    Ok(())
                })
            })
            .await;
        if let Err(err) = res {
            self.log.error(
                "webhook enqueue failed (the change itself was saved)",
                json!({ "err": err.to_string() }),
            );
        }
        Ok(())
    }

    /// Queues a `ping` delivery ("Send test"); allowed while the webhook is disabled.
    pub async fn enqueue_test(&self, id: &str) -> Result<WebhookDelivery, AwmError> {
        let (this, id) = (self.clone(), id.to_string());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.enqueue_test_in(tx, &id).await }))
            .await
    }

    pub async fn enqueue_test_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
    ) -> Result<WebhookDelivery, AwmError> {
        let hook = Self::must_get_row_in(tx, id).await?;
        let project = Self::project_in(tx, &hook.project_id).await?;
        let ts = now();
        let public_url = self.settings().public_url;
        let envelope = ping_envelope(&project, public_url.as_deref(), &ts);
        let d = new_delivery(id, &hook.project_id, None, "ping", &envelope, false, &ts);
        repo::insert_delivery(tx.conn(), &d).await?;
        tx.emit(changed_event(&hook.project_id, id));
        to_delivery(&d)
    }

    /// The router's `webhook` channel: one `notification` delivery to each enabled personal webhook of the recipient in
    /// the event's project (CONTRACT "Watchers and notifications"). Runs in the router's savepoint, so a rolled-back
    /// producer drops it. A full queue stores the delivery as `failed` ("queue full"). Returns the number queued.
    pub async fn enqueue_notification_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        n: &NotificationInput,
    ) -> Result<usize, AwmError> {
        let hooks = repo::enabled_personal(tx.conn(), project_id, &n.recipient_user_id).await?;
        if hooks.is_empty() {
            return Ok(0);
        }
        let project = Self::project_in(tx, project_id).await?;
        let ts = now();
        let task = match &n.task_id {
            Some(id) => entity_row(repo::task_entity(tx.conn(), id).await?),
            None => None,
        };
        let subtask = match &n.subtask_id {
            Some(id) => entity_row(repo::subtask_entity(tx.conn(), id).await?),
            None => None,
        };
        let public_url = self.settings().public_url;
        let envelope = notification_envelope(
            &project,
            public_url.as_deref(),
            &ts,
            n,
            task.as_ref(),
            subtask.as_ref(),
        );
        for hook in &hooks {
            let full = Self::queue_full(tx, &hook.id).await?;
            let d = new_delivery(
                &hook.id,
                project_id,
                n.activity_id.clone(),
                "notification",
                &envelope,
                full,
                &ts,
            );
            repo::insert_delivery(tx.conn(), &d).await?;
            tx.emit(changed_event(project_id, &hook.id));
        }
        Ok(hooks.len())
    }

    pub async fn enqueue_notification(
        &self,
        project_id: &str,
        n: &NotificationInput,
    ) -> Result<usize, AwmError> {
        let (this, project_id, n) = (self.clone(), project_id.to_string(), n.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.enqueue_notification_in(tx, &project_id, &n).await })
            })
            .await
    }

    /// Queues a `project.digest` delivery to this one webhook (the project's digest setting names it; its `events`
    /// and `toStatuses` do not apply). Conflict while the webhook is disabled. A full queue stores the delivery
    /// as `failed` ("queue full"), like activity deliveries.
    pub async fn enqueue_digest_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        data: &DigestDeliveryData,
    ) -> Result<WebhookDelivery, AwmError> {
        let hook = Self::must_get_row_in(tx, id).await?;
        if !hook.enabled {
            return Err(AwmError::Conflict("Webhook is disabled".into()));
        }
        let project = Self::project_in(tx, &hook.project_id).await?;
        let ts = now();
        let full = Self::queue_full(tx, id).await?;
        let public_url = self.settings().public_url;
        let envelope = digest_envelope(&project, public_url.as_deref(), &ts, data);
        let d = new_delivery(
            id,
            &hook.project_id,
            None,
            "project.digest",
            &envelope,
            full,
            &ts,
        );
        repo::insert_delivery(tx.conn(), &d).await?;
        tx.emit(changed_event(&hook.project_id, id));
        to_delivery(&d)
    }

    pub async fn enqueue_digest(
        &self,
        id: &str,
        data: &DigestDeliveryData,
    ) -> Result<WebhookDelivery, AwmError> {
        let (this, id, data) = (self.clone(), id.to_string(), data.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.enqueue_digest_in(tx, &id, &data).await }))
            .await
    }

    /// `failed` -> `pending` with a fresh attempt budget; Conflict otherwise or while the webhook is disabled.
    pub async fn retry_delivery(&self, id: &str) -> Result<WebhookDelivery, AwmError> {
        let id = id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let d = Self::must_get_delivery_in(tx, &id).await?;
                    if d.status != "failed" {
                        return Err(AwmError::Conflict(format!(
                            "Only failed deliveries can be retried (status: {})",
                            d.status
                        )));
                    }
                    let hook = Self::must_get_row_in(tx, &d.webhook_id).await?;
                    if !hook.enabled && d.event != "ping" {
                        return Err(AwmError::Conflict("Webhook is disabled".into()));
                    }
                    repo::reset_for_retry(tx.conn(), &id, &now()).await?;
                    let row = Self::must_get_delivery_in(tx, &id).await?;
                    tx.emit(changed_event(&d.project_id, &d.webhook_id));
                    to_delivery(&row)
                })
            })
            .await
    }

    // --- dispatcher

    /// Wait before the next attempt after `attempts` failed ones (backoff +-20 % jitter, or Retry-After), in ms.
    pub fn retry_delay_ms(&self, attempts: u32, retry_after_ms: Option<u64>) -> u64 {
        if let Some(ra) = retry_after_ms {
            return ra.clamp(RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS);
        }
        let n = WEBHOOK_RETRY_DELAYS_MS.len();
        let base = match (attempts as usize).min(n) {
            0 => WEBHOOK_RETRY_DELAYS_MS[0],
            i => WEBHOOK_RETRY_DELAYS_MS[i - 1],
        };
        (base as f64 * (0.8 + 0.4 * (self.random)())).round() as u64
    }

    /// Leases the delivery and returns its job (the row is re-read: it carries the lease).
    async fn lease_in(
        tx: &mut Tx<ServerEvent>,
        d: &WebhookDeliveriesRow,
        hook: &WebhooksRow,
        now_ms: i64,
        lease_ms: i64,
    ) -> Result<DeliveryJob, AwmError> {
        repo::lease(
            tx.conn(),
            &d.id,
            &to_iso(now_ms + lease_ms),
            &to_iso(now_ms),
        )
        .await?;
        let leased = Self::must_get_delivery_in(tx, &d.id).await?;
        job_of(&leased, hook)
    }

    /// Dispatcher: leases up to `limit` due deliveries, at most one per webhook and none for a webhook that already
    /// has one `sending` (serial per webhook). Disabled webhooks only send `ping`. Atomic (IMMEDIATE transaction),
    /// so concurrent claimers never get the same row. Emits nothing. A row whose stored envelope cannot be read is
    /// not leased: it is failed ("invalid envelope") so it cannot block the queue.
    pub async fn claim_due(
        &self,
        now_ms: i64,
        limit: i64,
        lease_ms: i64,
    ) -> Result<Vec<DeliveryJob>, AwmError> {
        if limit <= 0 {
            return Ok(vec![]);
        }
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let ids = repo::claim_due_ids(tx.conn(), &to_iso(now_ms), limit).await?;
                    let mut jobs = Vec::new();
                    for id in ids {
                        let d = Self::must_get_delivery_in(tx, &id).await?;
                        let hook = Self::must_get_row_in(tx, &d.webhook_id).await?;
                        if job_of(&d, &hook).is_err() {
                            let ts = to_iso(now_ms);
                            repo::record_attempt(
                                tx.conn(),
                                &id,
                                &AttemptRow {
                                    status: "failed",
                                    attempts: d.attempts,
                                    next_attempt_at: None,
                                    last_attempt_at: &ts,
                                    response_status: None,
                                    response_snippet: None,
                                    error: Some("invalid envelope"),
                                    duration_ms: 0,
                                },
                            )
                            .await?;
                            continue;
                        }
                        jobs.push(Self::lease_in(tx, &d, &hook, now_ms, lease_ms).await?);
                    }
                    Ok(jobs)
                })
            })
            .await
    }

    /// Dispatcher (`/test`): leases this delivery now if it is pending (no serial check); `None` otherwise.
    pub async fn claim_by_id(
        &self,
        id: &str,
        now_ms: i64,
        lease_ms: i64,
    ) -> Result<Option<DeliveryJob>, AwmError> {
        let id = id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(d) = repo::get_delivery(tx.conn(), &id).await? else {
                        return Ok(None);
                    };
                    if d.status != "pending" {
                        return Ok(None);
                    }
                    let Some(hook) = repo::get(tx.conn(), &d.webhook_id).await? else {
                        return Ok(None);
                    };
                    if !hook.enabled && d.event != "ping" {
                        return Ok(None);
                    }
                    Self::lease_in(tx, &d, &hook, now_ms, lease_ms)
                        .await
                        .map(Some)
                })
            })
            .await
    }

    /// Dispatcher: stores the outcome of one attempt. Success resets the webhook's `consecutive_failures`; a
    /// retryable failure below `MAX_ATTEMPTS` goes back to `pending` with backoff (or Retry-After); otherwise the
    /// delivery is `failed` and counts towards auto-disable (activity `webhook.disabled`, pending deliveries
    /// cancelled). `ping` deliveries are tried once and never touch the failure counter. Unknown ids (webhook deleted
    /// mid-flight) are ignored.
    pub async fn record_attempt(
        &self,
        id: &str,
        r: &AttemptResult,
        now_ms: i64,
    ) -> Result<(), AwmError> {
        let (this, id, r) = (self.clone(), id.to_string(), r.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(d) = repo::get_delivery(tx.conn(), &id).await? else {
                        return Ok(());
                    };
                    let Some(hook) = repo::get(tx.conn(), &d.webhook_id).await? else {
                        return Ok(());
                    };
                    let ts = to_iso(now_ms);
                    let attempts = d.attempts + 1;
                    let is_ping = d.event == "ping";
                    let snippet = r
                        .snippet
                        .as_deref()
                        .map(|s| clip(s, webhook_limits::SNIPPET_MAX as usize));
                    let error = (!r.ok).then(|| {
                        clip(
                            r.error.as_deref().unwrap_or("failed"),
                            webhook_limits::ERROR_MAX as usize,
                        )
                    });
                    let mut row = AttemptRow {
                        status: "failed",
                        attempts,
                        next_attempt_at: None,
                        last_attempt_at: &ts,
                        response_status: r.response_status,
                        response_snippet: snippet.as_deref(),
                        error: error.as_deref(),
                        duration_ms: r.duration_ms as i64,
                    };
                    let retry_at;
                    if r.ok {
                        row.status = "success";
                        repo::record_attempt(tx.conn(), &id, &row).await?;
                        if !is_ping && hook.consecutive_failures > 0 {
                            repo::set_consecutive_failures(tx.conn(), &hook.id, 0).await?;
                        }
                    } else if r.retryable
                        && !is_ping
                        && attempts < i64::from(webhook_limits::MAX_ATTEMPTS)
                        && hook.enabled
                    {
                        let delay = this.retry_delay_ms(attempts as u32, r.retry_after_ms);
                        retry_at = to_iso(now_ms + delay as i64);
                        row.status = "pending";
                        row.next_attempt_at = Some(&retry_at);
                        repo::record_attempt(tx.conn(), &id, &row).await?;
                    } else {
                        repo::record_attempt(tx.conn(), &id, &row).await?;
                        if !is_ping {
                            let failures = hook.consecutive_failures + 1;
                            if hook.enabled
                                && failures >= i64::from(webhook_limits::AUTO_DISABLE_AFTER)
                            {
                                repo::auto_disable(
                                    tx.conn(),
                                    &hook.id,
                                    failures,
                                    AUTO_DISABLE_REASON,
                                    &ts,
                                )
                                .await?;
                                repo::cancel_pending(tx.conn(), &hook.id, CANCELLED_ERROR, &ts)
                                    .await?;
                                let mut payload = Map::new();
                                payload.insert("name".into(), json!(hook.name));
                                payload.insert("reason".into(), json!(AUTO_DISABLE_REASON));
                                this.activity
                                    .record(
                                        tx,
                                        RecordActivityInput::new(
                                            hook.project_id.clone(),
                                            ActivityType::WebhookDisabled,
                                            payload,
                                        ),
                                        Default::default(),
                                    )
                                    .await?;
                            } else {
                                repo::set_consecutive_failures(tx.conn(), &hook.id, failures)
                                    .await?;
                            }
                        }
                    }
                    tx.emit(changed_event(&d.project_id, &d.webhook_id));
                    Ok(())
                })
            })
            .await
    }

    /// `sending` rows whose lease expired (crash, `stop()`) -> `pending` (attempts unchanged); returns the count.
    pub async fn recover_expired_leases(&self, now_ms: i64) -> Result<u64, AwmError> {
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Ok(repo::recover_expired_leases(tx.conn(), &to_iso(now_ms)).await?)
                })
            })
            .await
    }

    /// Retention: drops finished (`success` / `failed`) deliveries older than `RETENTION_DAYS` and those beyond the
    /// newest `KEEP_PER_WEBHOOK` per webhook. Returns the number deleted.
    pub async fn prune(&self, now_ms: i64) -> Result<u64, AwmError> {
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cutoff =
                        to_iso(now_ms - i64::from(webhook_limits::RETENTION_DAYS) * 86_400_000);
                    let old = repo::prune_older_than(tx.conn(), &cutoff).await?;
                    let excess = repo::prune_beyond_newest(
                        tx.conn(),
                        i64::from(webhook_limits::KEEP_PER_WEBHOOK),
                    )
                    .await?;
                    Ok(old + excess)
                })
            })
            .await
    }

    /// Earliest time (ms) the dispatcher has work: a due pending delivery or an expiring lease; `None` = none.
    pub async fn next_wake_at(&self) -> Result<Option<i64>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::next_wake(&mut c).await?.and_then(|t| parse_ms(&t)))
    }
}

#[cfg(test)]
mod tests;
