//! `packages/server/src/webhooks/dispatcher.ts`: the background sender of the webhook outbox (CONTRACT "Webhooks"),
//! started by the leader only. Wakes on committed `activity.added` / `webhook.changed` events and on a timer at the
//! earliest due delivery (capped at 30 s, so rows written by another process are picked up). Network I/O never runs
//! inside a transaction: `claim_due` (tx) -> send (async) -> `record_attempt` (tx). Prunes the delivery log hourly.
//!
//! Differences from Node (no `AbortSignal` in Rust): an in-flight delivery is a spawned task; `stop()` aborts the
//! task, which drops the send future (and with it the connection), and the lease expires as in Node.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use awm_core::errors::AwmError;
use awm_core::events::{EventBus, Subscription};
use awm_core::log::logger;
use awm_core::services::webhooks::WebhooksService;
use awm_core::util::SERVER_VERSION;
use awm_core::webhooks::DeliveryJob;
use awm_core::webhooks::ssrf::WebhookPolicy;
use awm_shared::model_d::{DeliveryStatus, ServerEventType, WebhookDelivery, webhook_limits};
use serde_json::json;
use tokio::sync::{Notify, watch};
use tokio::task::{AbortHandle, JoinHandle};

use crate::send::{
    OutgoingRequest, SendError, TransportOptions, TransportResponse, build_request, classify_error,
    classify_response, http_send,
};

pub const DISPATCH_MAX_IDLE_MS: u64 = 30_000;
pub const DELIVERY_LEASE_MS: i64 = 30_000;
pub const PRUNE_INTERVAL_MS: i64 = 60 * 60 * 1000;

/// Shared, read on every send (the server fills `self_port` once it listens).
pub type PolicyHandle = Arc<Mutex<WebhookPolicy>>;
pub type SendFuture = Pin<Box<dyn Future<Output = Result<TransportResponse, SendError>> + Send>>;
/// Transport (tests inject a fake); the request deadline and policy travel in the options.
pub type SendFn = Arc<dyn Fn(OutgoingRequest, TransportOptions) -> SendFuture + Send + Sync>;
/// Clock in ms (tests).
pub type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;
pub type ErrorFn = Arc<dyn Fn(&AwmError) + Send + Sync>;

#[derive(Clone)]
pub struct DispatcherOptions {
    pub policy: PolicyHandle,
    /// Deliveries in flight across all webhooks (default 4; always at most one per webhook, enforced by `claim_due`).
    pub concurrency: usize,
    /// Request deadline (default `WEBHOOK_LIMITS.timeoutMs`).
    pub timeout_ms: u64,
    /// Lease of a claimed delivery; an expired lease (crash, stop) sends it again.
    pub lease_ms: i64,
    pub send: Option<SendFn>,
    pub now: Option<ClockFn>,
    /// Error sink (default: the `webhooks` logger).
    pub on_error: Option<ErrorFn>,
}

impl DispatcherOptions {
    pub fn new(policy: PolicyHandle) -> Self {
        Self {
            policy,
            concurrency: 4,
            timeout_ms: webhook_limits::TIMEOUT_MS,
            lease_ms: DELIVERY_LEASE_MS,
            send: None,
            now: None,
            on_error: None,
        }
    }
}

struct InFlight {
    abort: AbortHandle,
    /// Closes (`changed()` errs) when the task ends or is aborted.
    done: watch::Receiver<()>,
}

#[derive(Default)]
struct State {
    in_flight: HashMap<String, InFlight>,
    main: Option<JoinHandle<()>>,
    subscription: Option<Subscription>,
}

struct Shared {
    svc: Arc<WebhooksService>,
    bus: EventBus,
    opts: DispatcherOptions,
    send: SendFn,
    clock: ClockFn,
    user_agent: String,
    running: AtomicBool,
    /// A kick is queued and the loop has not started its pass yet (Node `scheduled`).
    scheduled: AtomicBool,
    /// A pass is between its start and the launch of its claims (`idle` must not see that gap as idle).
    passing: AtomicBool,
    wake: Notify,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct WebhookDispatcher(Arc<Shared>);

fn lock(m: &Mutex<State>) -> MutexGuard<'_, State> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Shared {
    fn report(&self, e: &AwmError) {
        match &self.opts.on_error {
            Some(f) => f(e),
            None => {
                logger("webhooks").error("webhook dispatcher failed", json!({"err": e.to_string()}))
            }
        }
    }

    fn kick(&self) {
        if self.running.load(Ordering::SeqCst) && !self.scheduled.swap(true, Ordering::SeqCst) {
            self.wake.notify_one();
        }
    }

    /// One delivery: build, send, classify, record. A dropped (aborted) future records nothing.
    async fn run(&self, job: DeliveryJob) {
        let started = (self.clock)();
        let elapsed = |s: &Shared| u64::try_from((s.clock)() - started).unwrap_or(0);
        let result = match build_request(&job, started, &self.user_agent) {
            Ok(req) => {
                let policy = *self.opts.policy.lock().unwrap_or_else(|p| p.into_inner());
                let topts = TransportOptions::new(self.opts.timeout_ms, policy);
                match (self.send)(req, topts).await {
                    Ok(res) => classify_response(&res, elapsed(self), (self.clock)()),
                    Err(e) => classify_error(&e, elapsed(self)),
                }
            }
            Err(e) => classify_error(&e, elapsed(self)),
        };
        if !self.running.load(Ordering::SeqCst) {
            return;
        }
        if let Err(e) = self
            .svc
            .record_attempt(&job.delivery.id, &result, (self.clock)())
            .await
        {
            self.report(&e);
        }
    }
}

/// Spawns the delivery task; the entry is in the map before the task can finish (it removes itself under the lock).
fn launch(shared: &Arc<Shared>, job: DeliveryJob) -> watch::Receiver<()> {
    let id = job.delivery.id.clone();
    let (tx, rx) = watch::channel(());
    let s = shared.clone();
    let task_id = id.clone();
    let mut st = lock(&shared.state);
    let handle = tokio::spawn(async move {
        s.run(job).await;
        lock(&s.state).in_flight.remove(&task_id);
        s.kick();
        drop(tx);
    });
    st.in_flight.insert(
        id,
        InFlight {
            abort: handle.abort_handle(),
            done: rx.clone(),
        },
    );
    rx
}

async fn tick(shared: &Arc<Shared>, last_prune: &mut i64) {
    shared.passing.store(true, Ordering::SeqCst);
    shared.scheduled.store(false, Ordering::SeqCst);
    pass(shared, last_prune).await;
    shared.passing.store(false, Ordering::SeqCst);
}

async fn pass(shared: &Arc<Shared>, last_prune: &mut i64) {
    if !shared.running.load(Ordering::SeqCst) {
        return;
    }
    let svc = &shared.svc;
    let now = (shared.clock)();
    if now - *last_prune >= PRUNE_INTERVAL_MS {
        *last_prune = now;
        if let Err(e) = svc.prune(now).await {
            shared.report(&e);
        }
    }
    let free = shared
        .opts
        .concurrency
        .saturating_sub(lock(&shared.state).in_flight.len());
    let claimed = async {
        svc.recover_expired_leases(now).await?;
        if free > 0 {
            return svc
                .claim_due(
                    now,
                    i64::try_from(free).unwrap_or(i64::MAX),
                    shared.opts.lease_ms,
                )
                .await;
        }
        Ok(vec![])
    }
    .await;
    match claimed {
        Ok(jobs) => {
            for job in jobs {
                launch(shared, job);
            }
        }
        Err(e) => shared.report(&e),
    }
}

/// Milliseconds until the next pass: the earliest due row (+5 ms), at most `DISPATCH_MAX_IDLE_MS`.
async fn next_wait(shared: &Shared) -> Duration {
    let next = match shared.svc.next_wake_at().await {
        Ok(n) => n,
        Err(e) => {
            shared.report(&e);
            None
        }
    };
    let ms = match next {
        None => DISPATCH_MAX_IDLE_MS,
        Some(t) => u64::try_from((t - (shared.clock)()).max(0) + 5)
            .unwrap_or(0)
            .min(DISPATCH_MAX_IDLE_MS),
    };
    Duration::from_millis(ms)
}

impl WebhookDispatcher {
    pub fn new(webhooks: Arc<WebhooksService>, bus: EventBus, opts: DispatcherOptions) -> Self {
        let send = opts.send.clone().unwrap_or_else(|| {
            Arc::new(|req, o| Box::pin(async move { http_send(&req, &o).await }))
        });
        let clock = opts
            .now
            .clone()
            .unwrap_or_else(|| Arc::new(|| chrono::Utc::now().timestamp_millis()));
        Self(Arc::new(Shared {
            svc: webhooks,
            bus,
            opts,
            send,
            clock,
            user_agent: format!("AWM-Webhook/{SERVER_VERSION}"),
            running: AtomicBool::new(false),
            scheduled: AtomicBool::new(false),
            passing: AtomicBool::new(false),
            wake: Notify::new(),
            state: Mutex::new(State::default()),
        }))
    }

    /// Starts the loop on the current tokio runtime; no-op when running.
    pub fn start(&self) {
        let shared = &self.0;
        if shared.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let s = shared.clone();
        let sub = shared.bus.subscribe(
            move |e| {
                if matches!(
                    e.r#type,
                    ServerEventType::ActivityAdded | ServerEventType::WebhookChanged
                ) {
                    s.kick();
                }
            },
            true,
        );
        let s = shared.clone();
        let main = tokio::spawn(async move {
            let mut last_prune = 0;
            loop {
                tick(&s, &mut last_prune).await;
                let wait = next_wait(&s).await;
                tokio::select! {
                    () = s.wake.notified() => {}
                    () = tokio::time::sleep(wait) => {}
                }
            }
        });
        let mut st = lock(&shared.state);
        st.subscription = Some(sub);
        st.main = Some(main);
        drop(st);
        shared.kick();
    }

    /// Stops claiming and aborts in-flight requests (their leases expire, so they are resent after a restart).
    pub async fn stop(&self) {
        let shared = &self.0;
        if !shared.running.swap(false, Ordering::SeqCst) {
            return;
        }
        let (sub, main, flights) = {
            let mut st = lock(&shared.state);
            (
                st.subscription.take(),
                st.main.take(),
                std::mem::take(&mut st.in_flight),
            )
        };
        if let Some(s) = sub {
            s.unsubscribe();
        }
        if let Some(m) = main {
            m.abort();
            let _ = m.await;
        }
        for f in flights.values() {
            f.abort.abort();
        }
        for mut f in flights.into_values() {
            while f.done.changed().await.is_ok() {}
        }
    }

    /// Schedules a claim pass.
    pub fn kick(&self) {
        self.0.kick();
    }

    /// Sends this pending delivery now (`/test`) and returns its state after the first attempt, or as it is when the
    /// dispatcher is not running or the attempt takes longer than `timeout_ms + 1 s`.
    pub async fn deliver_now(&self, delivery_id: &str) -> Result<WebhookDelivery, AwmError> {
        let shared = &self.0;
        if shared.running.load(Ordering::SeqCst) {
            let existing = lock(&shared.state)
                .in_flight
                .get(delivery_id)
                .map(|f| f.done.clone());
            let rx = match existing {
                Some(rx) => Some(rx),
                None => shared
                    .svc
                    .claim_by_id(delivery_id, (shared.clock)(), shared.opts.lease_ms)
                    .await?
                    .map(|job| launch(shared, job)),
            };
            let deadline = Duration::from_millis(shared.opts.timeout_ms + 1000);
            if let Some(mut rx) = rx {
                let wait = async { while rx.changed().await.is_ok() {} };
                let _ = tokio::time::timeout(deadline, wait).await;
            } else {
                // A pass claimed it first and has not registered it in flight yet (Node claims and launches in one
                // synchronous step): wait for that attempt the same way.
                let wait = async {
                    loop {
                        let pending = lock(&shared.state)
                            .in_flight
                            .get(delivery_id)
                            .map(|f| f.done.clone());
                        if let Some(mut rx) = pending {
                            while rx.changed().await.is_ok() {}
                            return;
                        }
                        match shared.svc.get_delivery_summary(delivery_id).await {
                            Ok(d) if d.status == DeliveryStatus::Sending => {}
                            _ => return,
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                };
                let _ = tokio::time::timeout(deadline, wait).await;
            }
        }
        shared.svc.get_delivery_summary(delivery_id).await
    }

    /// Resolves once nothing is in flight and no pass is queued (tests).
    pub async fn idle(&self) {
        let shared = &self.0;
        loop {
            let pending: Vec<_> = lock(&shared.state)
                .in_flight
                .values()
                .map(|f| f.done.clone())
                .collect();
            if pending.is_empty()
                && !shared.scheduled.load(Ordering::SeqCst)
                && !shared.passing.load(Ordering::SeqCst)
            {
                return;
            }
            for mut rx in pending {
                while rx.changed().await.is_ok() {}
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
}
