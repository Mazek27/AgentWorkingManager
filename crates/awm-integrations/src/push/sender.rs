//! `push/sender.ts`: the Web Push sender (CONTRACT "Web Push"). On every committed `activity.added` event of this
//! process it classifies the event with the shared notification rules and sends the payload to every anonymous
//! subscription that wants its kind; a signed-in user's subscriptions get what the notification router sends them
//! ([`PushChannel`]). Fire and forget: nothing is queued or retried (the push service holds a message for an offline
//! browser up to [`PUSH_TTL_SECONDS`]); 404 / 410 deletes the subscription.
//!
//! Transport: `web-push-native` builds the encrypted request (aes128gcm, VAPID `Authorization`); it is sent through
//! the SSRF-guarded client of the webhooks (as Node: `guardedLookup` + a literal-address check). Push services are
//! public hosts, so [`PUSH_POLICY`] refuses loopback / private targets.

use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use awm_core::errors::AwmError;
use awm_core::events::{EventBus, Subscription};
use awm_core::services::Services;
use awm_core::services::access::AccessService;
use awm_core::services::notifications::{
    NotificationChannelAdapter, NotificationEvent, NotificationsService, Recipient, Unregister,
};
use awm_core::services::projects::ProjectsService;
use awm_core::services::push::{PushService, PushTarget};
use awm_core::webhooks::ssrf::{BlockedAddressError, WebhookPolicy};
use awm_db::{BoxFut, Db, Tx};
use awm_shared::helpers::notify::{NotificationChannel, PushPayload, classify};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use url::Url;
use web_push_native::jwt_simple::algorithms::ES256KeyPair;
use web_push_native::{WebPushBuilder, p256};

use super::vapid::VapidKeys;
use crate::ssrf::{LookupAll, blocked_error, guarded_client, system_lookup};

/// Push request deadline.
pub const PUSH_TIMEOUT_MS: u64 = 10_000;
/// How long a push service keeps an undelivered message (the browser is offline): one day.
pub const PUSH_TTL_SECONDS: u64 = 24 * 60 * 60;
/// Lifetime of the VAPID JWT (`web-push` default: 12 hours).
const VAPID_EXPIRY: Duration = Duration::from_secs(12 * 60 * 60);

/// Push services are public hosts: loopback / private targets are always refused (no `allow_private`).
pub const PUSH_POLICY: WebhookPolicy = WebhookPolicy {
    allow_private: false,
    self_port: None,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Urgency {
    Normal,
    High,
}

impl Urgency {
    fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::High => "high",
        }
    }
}

/// A failed send: `status` is the HTTP status the push service answered, `None` for network, DNS and blocked-address
/// errors (Node's `WebPushError.statusCode`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushError {
    pub status: Option<u16>,
    pub message: String,
}

impl fmt::Display for PushError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PushError {}

impl PushError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            status: None,
            message: message.into(),
        }
    }

    /// Short, credential-free description of a failed send (`describePushError`).
    pub fn describe(&self) -> String {
        match self.status {
            Some(s) => format!("HTTP {s}: {}", self.message),
            None => self.message.clone(),
        }
    }

    /// 404 / 410 from the push service: the subscription expired or was revoked.
    pub fn is_gone(&self) -> bool {
        matches!(self.status, Some(404 | 410))
    }
}

/// Transport (tests inject a fake): sends one encrypted push message.
pub type PushSendFn = Arc<
    dyn Fn(PushTarget, String, Urgency) -> BoxFut<'static, Result<(), PushError>> + Send + Sync,
>;

fn url_b64(s: &str) -> Result<Vec<u8>, PushError> {
    // Browsers hand out base64url without padding; `web-push` also takes the standard alphabet.
    let t: String = s
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            c => c,
        })
        .collect();
    B64.decode(t).map_err(|e| PushError::other(e.to_string()))
}

/// The real transport: `web-push-native` over a client whose DNS lookup refuses private addresses.
pub fn web_push_send(vapid: VapidKeys, policy: WebhookPolicy, lookup: LookupAll) -> PushSendFn {
    let vapid = Arc::new(vapid);
    Arc::new(move |target, payload, urgency| {
        let (vapid, lookup) = (vapid.clone(), lookup.clone());
        Box::pin(async move {
            let url = Url::parse(&target.endpoint).map_err(|_| PushError::other("Invalid URL"))?;
            let client = guarded_client(&url, policy, lookup).map_err(|e| match e
                .downcast::<BlockedAddressError>(
            ) {
                Ok(b) => PushError::other(b.0),
                Err(e) => PushError::other(e.to_string()),
            })?;
            let key = ES256KeyPair::from_bytes(&url_b64(&vapid.private_key)?)
                .map_err(|e| PushError::other(format!("Invalid VAPID private key: {e}")))?;
            let ua_public = p256::PublicKey::from_sec1_bytes(&url_b64(&target.p256dh)?)
                .map_err(|_| PushError::other("The subscription's p256dh key is invalid"))?;
            let auth: [u8; 16] = url_b64(&target.auth)?
                .try_into()
                .map_err(|_| PushError::other("The subscription's auth secret must be 16 bytes"))?;
            let uri = target
                .endpoint
                .parse()
                .map_err(|_| PushError::other("Invalid URL"))?;
            let request = WebPushBuilder::new(uri, ua_public, auth)
                .with_valid_duration(VAPID_EXPIRY)
                .with_vapid(&key, &vapid.subject)
                .build(payload)
                .map_err(|e| PushError::other(e.to_string()))?;
            let (mut parts, body) = request.into_parts();
            // The crate ties TTL to the JWT lifetime; Node sends TTL = one day with a 12 h JWT.
            parts.headers.insert("TTL", PUSH_TTL_SECONDS.into());
            parts
                .headers
                .insert("Urgency", urgency.as_str().parse().expect("static value"));
            let send = client.post(url).headers(parts.headers).body(body).send();
            let res = tokio::time::timeout(Duration::from_millis(PUSH_TIMEOUT_MS), send)
                .await
                .map_err(|_| PushError::other(format!("timeout after {PUSH_TIMEOUT_MS} ms")))?
                .map_err(|e| match blocked_error(&e) {
                    Some(b) => PushError::other(b.0.clone()),
                    None => PushError::other(innermost(&e)),
                })?;
            let status = res.status().as_u16();
            if (200..300).contains(&status) {
                Ok(())
            } else {
                Err(PushError {
                    status: Some(status),
                    message: "Received unexpected response code".into(),
                })
            }
        })
    })
}

/// The `web_push_send` of the server: system DNS, [`PUSH_POLICY`].
pub fn default_send(vapid: VapidKeys) -> PushSendFn {
    web_push_send(vapid, PUSH_POLICY, system_lookup())
}

/// The innermost message of an error chain (the outer `reqwest` text names the endpoint URL, which is a capability).
fn innermost(e: &reqwest::Error) -> String {
    let mut message = e.to_string();
    let mut cur = std::error::Error::source(e);
    while let Some(err) = cur {
        message = err.to_string();
        cur = err.source();
    }
    message
}

struct Inner {
    push: Arc<PushService>,
    projects: Arc<ProjectsService>,
    access: Arc<AccessService>,
    db: Db<ServerEvent>,
    bus: EventBus,
    send: PushSendFn,
    handle: Handle,
    subscription: Mutex<Option<Subscription>>,
    in_flight: Mutex<Vec<JoinHandle<()>>>,
}

/// Sends push messages; cheap to clone.
#[derive(Clone)]
pub struct PushSender(Arc<Inner>);

fn payload_of(kind: &str, title: &str, body: &str, tag: &str, url: &str) -> PushPayload {
    PushPayload {
        kind: kind.into(),
        title: title.into(),
        body: body.into(),
        tag: tag.into(),
        url: url.into(),
    }
}

fn log_error(err: impl fmt::Display) {
    awm_core::log::logger("push").error(
        "push sender failed",
        serde_json::json!({ "err": err.to_string() }),
    );
}

impl PushSender {
    /// Must be called inside the tokio runtime that serves the board.
    pub fn new(svc: &Services, send: PushSendFn) -> Self {
        Self(Arc::new(Inner {
            push: svc.get::<PushService>(),
            projects: svc.get::<ProjectsService>(),
            access: svc.get::<AccessService>(),
            db: svc.ctx().db.clone(),
            bus: svc.ctx().bus.clone(),
            send,
            handle: Handle::current(),
            subscription: Mutex::new(None),
            in_flight: Mutex::new(Vec::new()),
        }))
    }

    fn track(&self, fut: impl Future<Output = ()> + Send + 'static) {
        let h = self.0.handle.spawn(fut);
        let mut v = self.0.in_flight.lock().unwrap();
        v.retain(|h| !h.is_finished());
        v.push(h);
    }

    async fn deliver(&self, target: &PushTarget, payload: &PushPayload) -> Result<(), AwmError> {
        let urgency = if matches!(payload.kind.as_str(), "needsInput" | "device") {
            Urgency::High
        } else {
            Urgency::Normal
        };
        let body = serde_json::to_string(payload).map_err(|e| AwmError::Internal(e.to_string()))?;
        match (self.0.send)(target.clone(), body, urgency).await {
            Ok(()) => self.0.push.record_success(&target.id).await,
            Err(e) => {
                self.0
                    .push
                    .record_failure(&target.id, &e.describe(), e.is_gone())
                    .await
            }
        }
    }

    /// Sends to every target in parallel and waits for all of them. `project_id`: the legacy path's project, checked
    /// against the subscription's user (the router checks access itself).
    async fn fan_out(
        &self,
        targets: Vec<PushTarget>,
        payload: PushPayload,
        project_id: Option<&str>,
    ) {
        let mut sends = Vec::new();
        for target in targets {
            if let Some(pid) = project_id {
                let seen = async {
                    let mut c = self.0.db.pool().acquire().await?;
                    self.0
                        .access
                        .user_can_see(&mut c, target.user_id.as_deref(), pid)
                        .await
                };
                match seen.await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(e) => {
                        log_error(e);
                        continue;
                    }
                }
            }
            let (this, payload) = (self.clone(), payload.clone());
            sends.push(self.0.handle.spawn(async move {
                if let Err(e) = this.deliver(&target, &payload).await {
                    log_error(e);
                }
            }));
        }
        for s in sends {
            let _ = s.await;
        }
    }

    /// Starts listening for committed `activity.added` events.
    pub fn start(&self) {
        let mut sub = self.0.subscription.lock().unwrap();
        if sub.is_some() {
            return;
        }
        let this = self.clone();
        *sub = Some(self.0.bus.subscribe(
            move |ev: &ServerEvent| {
                if ev.r#type != ServerEventType::ActivityAdded || ev.activity.is_none() {
                    return;
                }
                let (this, ev) = (this.clone(), ev.clone());
                this.clone().track(async move {
                    let name = match this.0.projects.get(&ev.project_id).await {
                        Ok(p) => p.map(|p| p.name),
                        Err(e) => return log_error(e),
                    };
                    // `classify` reads a minimal view of the event; the JSON shape is the same.
                    let Some(spec) = serde_json::to_value(&ev)
                        .and_then(serde_json::from_value)
                        .ok()
                        .and_then(|ev| classify(&ev, name.as_deref()))
                    else {
                        return;
                    };
                    match this.0.push.recipients(spec.kind).await {
                        Ok(targets) => {
                            let payload = payload_of(
                                spec.kind.as_str(),
                                &spec.title,
                                &spec.body,
                                &spec.tag,
                                &spec.url,
                            );
                            this.fan_out(targets, payload, Some(&ev.project_id)).await;
                        }
                        Err(e) => log_error(e),
                    }
                });
            },
            false,
        ));
    }

    /// Stops listening and waits for the sends in flight.
    pub async fn stop(&self) {
        let sub = self.0.subscription.lock().unwrap().take();
        if let Some(sub) = sub {
            sub.unsubscribe(); // dropping a `Subscription` keeps the listener
        }
        self.idle().await;
    }

    /// Sends `payload` to every subscription of the user (the router's push channel); fire and forget.
    pub fn send_to_user(&self, user_id: &str, payload: PushPayload) {
        let (this, user_id) = (self.clone(), user_id.to_string());
        self.track(async move {
            match this.0.push.for_user(&user_id).await {
                Ok(targets) => this.fan_out(targets, payload, None).await,
                Err(e) => log_error(e),
            }
        });
    }

    /// Sends `payload` to the admins' subscriptions (a new device request); fire and forget.
    pub fn send_to_admins(&self, payload: PushPayload) {
        let this = self.clone();
        self.track(async move {
            match this.0.push.admin_targets().await {
                Ok(targets) => this.fan_out(targets, payload, None).await,
                Err(e) => log_error(e),
            }
        });
    }

    /// Sends a test message to one subscription; fails with the push service's error.
    pub async fn send_test(&self, target: &PushTarget) -> Result<(), PushError> {
        let payload = payload_of(
            "test",
            "AWM test notification",
            "Push notifications are working.",
            "awm-test",
            "/",
        );
        let body = serde_json::to_string(&payload).map_err(|e| PushError::other(e.to_string()))?;
        match (self.0.send)(target.clone(), body, Urgency::Normal).await {
            Ok(()) => {
                if let Err(e) = self.0.push.record_success(&target.id).await {
                    log_error(e);
                }
                Ok(())
            }
            Err(e) => {
                if let Err(db) = self
                    .0
                    .push
                    .record_failure(&target.id, &e.describe(), e.is_gone())
                    .await
                {
                    log_error(db);
                }
                Err(e)
            }
        }
    }

    /// Resolves once nothing is in flight (tests).
    pub async fn idle(&self) {
        loop {
            let handles = std::mem::take(&mut *self.0.in_flight.lock().unwrap());
            if handles.is_empty() {
                return;
            }
            for h in handles {
                let _ = h.await;
            }
        }
    }
}

/// The notification router's `push` channel (`pushChannelAdapter`): sends the routed notification to every
/// subscription of the recipient once the producer's transaction commits, never on rollback.
pub struct PushChannel(pub PushSender);

impl NotificationChannelAdapter for PushChannel {
    fn channel(&self) -> NotificationChannel {
        NotificationChannel::Push
    }

    fn deliver<'a>(
        &'a self,
        tx: &'a mut Tx<ServerEvent>,
        recipient: &'a Recipient,
        event: &'a NotificationEvent,
        _notification_id: Option<&'a str>,
    ) -> BoxFut<'a, Result<(), AwmError>> {
        Box::pin(async move {
            let payload = payload_of(
                event.kind.as_str(),
                &event.title,
                &event.body,
                &event.tag,
                &event.url,
            );
            let (sender, user_id) = (self.0.clone(), recipient.user_id.clone());
            tx.after_commit(move || sender.send_to_user(&user_id, payload));
            Ok(())
        })
    }
}

/// What `server.ts` does when Web Push is on: builds the sender, starts it, registers the router's `push` channel
/// and the admin notification of a new device request. The caller keeps the returned sender (`stop()` on shutdown)
/// and the unregister hook.
pub fn start_push(svc: &Services, send: PushSendFn) -> Result<(PushSender, Unregister), String> {
    let sender = PushSender::new(svc, send);
    sender.start();
    let unregister = svc
        .get::<NotificationsService>()
        .register_channel(Arc::new(PushChannel(sender.clone())))?;
    let s = sender.clone();
    // The hook lives as long as the process (Node never removes it either).
    let _ = svc
        .get::<awm_core::services::devices::DevicesService>()
        .on_request(move |device| {
            s.send_to_admins(payload_of(
                "device",
                "New device request",
                &device.name,
                &format!("awm-device-{}", device.id),
                "/devices",
            ));
        });
    Ok((sender, unregister))
}
