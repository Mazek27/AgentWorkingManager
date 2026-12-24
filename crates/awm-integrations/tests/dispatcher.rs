//! Port of `packages/server/src/webhooks/dispatcher.test.ts` (Node test title in a comment above each test), plus
//! end-to-end tests against a throwaway receiver on a free 127.0.0.1 port (activity -> outbox -> dispatcher -> signed
//! request -> delivery row). The Node tests write activity through `tasks.addNote`; the tasks service is not ported
//! yet, so the same `note.added` activity rows are recorded with `ActivityService::record` (the outbox hook cannot
//! tell the difference).

use std::future::Future;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::activity::{ActivityService, RecordActivityInput};
use awm_core::services::context::ServiceContext;
use awm_core::services::webhooks::{WebhooksConfig, WebhooksService, WebhooksSettings};
use awm_core::webhooks::ssrf::{BlockedAddressError, WebhookPolicy};
use awm_db::Db;
use awm_integrations::dispatcher::{DispatcherOptions, PolicyHandle, SendFn, WebhookDispatcher};
use awm_integrations::send::{OutgoingRequest, SendError, TransportResponse};
use awm_shared::model_d::{CreateWebhookInput, ServerEvent, Webhook, webhook_limits};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

type Calls = Arc<Mutex<Vec<OutgoingRequest>>>;

struct Fx {
    ctx: ServiceContext,
    bus: EventBus,
    svc: Arc<WebhooksService>,
    activity: Arc<ActivityService>,
    clock: Arc<AtomicI64>,
    errors: Arc<Mutex<Vec<String>>>,
    policy: PolicyHandle,
    dispatcher: Option<WebhookDispatcher>,
}

async fn fx_with(allow_private_service: bool) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let bus = EventBus::new();
    let ctx = ServiceContext::new(db, bus.clone());
    let services = Services::new(ctx.clone())
        .with_config(WebhooksConfig {
            settings: WebhooksSettings {
                allow_private: allow_private_service,
                ..Default::default()
            },
            random: Some(Arc::new(|| 0.5)),
            logger: None,
        })
        .start();
    let f = Fx {
        svc: services.get::<WebhooksService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        bus,
        // Ahead of the real clock: deliveries are queued with the wall-clock time and must be due at `clock`.
        clock: Arc::new(AtomicI64::new(
            chrono::Utc::now().timestamp_millis() + 60_000,
        )),
        errors: Arc::default(),
        policy: Arc::new(Mutex::new(WebhookPolicy {
            allow_private: false,
            self_port: None,
        })),
        dispatcher: None,
    };
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't')",
    ] {
        f.sql(sql).await;
    }
    f
}

async fn fx() -> Fx {
    fx_with(false).await
}

impl Fx {
    async fn sql(&self, sql: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }

    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    fn start(&mut self, send: SendFn, concurrency: usize) -> WebhookDispatcher {
        let clock = self.clock.clone();
        let errors = self.errors.clone();
        let mut opts = DispatcherOptions::new(self.policy.clone());
        opts.concurrency = concurrency;
        opts.send = Some(send);
        opts.now = Some(Arc::new(move || clock.load(Ordering::SeqCst)));
        opts.on_error = Some(Arc::new(move |e| {
            errors.lock().unwrap().push(e.to_string())
        }));
        let d = WebhookDispatcher::new(self.svc.clone(), self.bus.clone(), opts);
        d.start();
        self.dispatcher = Some(d.clone());
        d
    }

    /// `setup([...])`: a webhook per override (events `note.added`, url `https://example.com/hook/<i>`).
    async fn setup(&self, overrides: Vec<Value>) -> Vec<Webhook> {
        let mut out = Vec::new();
        for (i, over) in overrides.into_iter().enumerate() {
            let mut v = json!({"name": format!("h{i}"), "url": format!("https://example.com/hook/{i}"), "events": ["note.added"]});
            v.as_object_mut()
                .unwrap()
                .extend(over.as_object().unwrap().clone());
            let input: CreateWebhookInput = serde_json::from_value(v).unwrap();
            out.push(
                self.svc
                    .create("p1", input, &Default::default())
                    .await
                    .unwrap(),
            );
        }
        out
    }

    /// `tasks.addNote`.
    async fn note(&self, text: &str) {
        let svc = self.activity.clone();
        let payload = json!({"text": text}).as_object().unwrap().clone();
        let input = RecordActivityInput {
            task_id: Some("t1".into()),
            ..RecordActivityInput::new(
                "p1",
                serde_json::from_value(json!("note.added")).unwrap(),
                payload,
            )
        };
        self.ctx
            .mutate(|tx| Box::pin(async move { svc.record(tx, input, Default::default()).await }))
            .await
            .unwrap();
    }

    async fn deliveries(&self) -> Vec<Row> {
        let rows: Vec<RawRow> = awm_db::query_as(
            "SELECT id, webhook_id, status, attempts, next_attempt_at, error FROM webhook_deliveries ORDER BY rowid",
        )
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(
                |(id, _webhook_id, status, attempts, next_attempt_at, error)| Row {
                    id,
                    status,
                    attempts,
                    next_attempt_at: next_attempt_at.map(|t| ms(&t)),
                    error,
                },
            )
            .collect()
    }

    async fn activity_types(&self) -> Vec<String> {
        self.activity
            .list_for_project("p1", 50, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }

    fn assert_no_errors(&self) {
        assert_eq!(*self.errors.lock().unwrap(), Vec::<String>::new());
    }
}

type RawRow = (String, String, String, i64, Option<String>, Option<String>);

#[derive(Debug)]
struct Row {
    id: String,
    status: String,
    attempts: i64,
    next_attempt_at: Option<i64>,
    error: Option<String>,
}

fn ms(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

fn reply(
    status: u16,
    retry_after: Option<&str>,
    snippet: &str,
) -> Result<TransportResponse, SendError> {
    Ok(TransportResponse {
        status,
        retry_after: retry_after.map(Into::into),
        snippet: snippet.into(),
    })
}

fn ok() -> Result<TransportResponse, SendError> {
    reply(200, None, "ok")
}

/// Fake transport: records requests; `f(request, call number)` decides the outcome per request.
fn fake<F, Fut>(f: F) -> (SendFn, Calls)
where
    F: Fn(OutgoingRequest, usize) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<TransportResponse, SendError>> + Send + 'static,
{
    let calls: Calls = Arc::default();
    let c = calls.clone();
    let send: SendFn = Arc::new(move |req, _opts| {
        let n = {
            let mut g = c.lock().unwrap();
            g.push(req.clone());
            g.len()
        };
        Box::pin(f(req, n))
    });
    (send, calls)
}

fn header<'a>(r: &'a OutgoingRequest, name: &str) -> &'a str {
    r.headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
        .unwrap_or("")
}

fn body(r: &OutgoingRequest) -> Value {
    serde_json::from_str(&r.body).unwrap()
}

/// Polls until `cond` holds (state, not a fixed sleep: slow machines stretch timings).
async fn wait_for<F, Fut>(what: &str, mut cond: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let start = Instant::now();
    while !cond().await {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn gated() -> (
    SendFn,
    Calls,
    Arc<Mutex<Vec<tokio::sync::oneshot::Sender<()>>>>,
) {
    let gates: Arc<Mutex<Vec<tokio::sync::oneshot::Sender<()>>>> = Arc::default();
    let g = gates.clone();
    let (send, calls) = fake(move |_r, _n| {
        let (tx, rx) = tokio::sync::oneshot::channel();
        g.lock().unwrap().push(tx);
        async move {
            let _ = rx.await;
            ok()
        }
    });
    (send, calls, gates)
}

fn open_gate(gates: &Arc<Mutex<Vec<tokio::sync::oneshot::Sender<()>>>>) {
    let tx = gates.lock().unwrap().remove(0);
    let _ = tx.send(());
}

// 'delivers after an activity.added kick, with the rendered request'
#[tokio::test]
async fn delivers_after_an_activity_added_kick_with_the_rendered_request() {
    let mut f = fx().await;
    let hooks = f.setup(vec![json!({"secret": "k".repeat(16)})]).await;
    let (send, calls) = fake(|_, _| async { ok() });
    let d = f.start(send, 4);
    f.note("hello").await;
    d.idle().await;
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].url, "https://example.com/hook/0");
    assert_eq!(header(&calls[0], "X-AWM-Event"), "note.added");
    let sig = header(&calls[0], "X-AWM-Signature");
    assert!(
        sig.starts_with("sha256=")
            && sig.len() == 7 + 64
            && sig[7..].bytes().all(|b| b.is_ascii_hexdigit())
    );
    assert_eq!(body(&calls[0])["event"], "note.added");
    assert_eq!(body(&calls[0])["data"]["text"], "hello");
    let rows = f.deliveries().await;
    assert_eq!((rows[0].status.as_str(), rows[0].attempts), ("success", 1));
    let last = f
        .svc
        .must_get(&hooks[0].id)
        .await
        .unwrap()
        .last_delivery
        .unwrap();
    assert_eq!(last.response_status, Some(200));
    assert_eq!(serde_json::to_value(last.status).unwrap(), "success");
    f.assert_no_errors();
}

// 'retries a 500 on the backoff schedule, then succeeds'
#[tokio::test]
async fn retries_a_500_on_the_backoff_schedule_then_succeeds() {
    let mut f = fx().await;
    f.setup(vec![json!({})]).await;
    let (send, calls) = fake(|_, n| async move {
        if n == 1 {
            reply(500, None, "down")
        } else {
            ok()
        }
    });
    let d = f.start(send, 4);
    f.note("x").await;
    d.idle().await;
    let first = &f.deliveries().await[0];
    assert_eq!(
        (
            first.status.as_str(),
            first.attempts,
            first.error.as_deref()
        ),
        ("pending", 1, Some("HTTP 500"))
    );
    assert_eq!(first.next_attempt_at.unwrap() - f.now(), 10_000);
    // Not due yet.
    d.kick();
    d.idle().await;
    assert_eq!(calls.lock().unwrap().len(), 1);
    f.advance(10_000);
    d.kick();
    d.idle().await;
    assert_eq!(calls.lock().unwrap().len(), 2);
    let row = &f.deliveries().await[0];
    assert_eq!(
        (row.status.as_str(), row.attempts, row.error.as_deref()),
        ("success", 2, None)
    );
    f.assert_no_errors();
}

// 'honours Retry-After on 429'
#[tokio::test]
async fn honours_retry_after_on_429() {
    let mut f = fx().await;
    f.setup(vec![json!({})]).await;
    let (send, _) = fake(|_, _| async { reply(429, Some("120"), "") });
    let d = f.start(send, 4);
    f.note("x").await;
    d.idle().await;
    assert_eq!(
        f.deliveries().await[0].next_attempt_at.unwrap() - f.now(),
        120_000
    );
    f.assert_no_errors();
}

// 'a final failure after max attempts counts towards auto-disable'
#[tokio::test]
async fn a_final_failure_after_max_attempts_counts_towards_auto_disable() {
    let mut f = fx().await;
    let hooks = f.setup(vec![json!({})]).await;
    let (send, calls) = fake(|_, _| async { reply(503, None, "") });
    let d = f.start(send, 4);
    f.note("x").await;
    for _ in 0..webhook_limits::MAX_ATTEMPTS {
        d.idle().await;
        f.advance(3_600_000);
        d.kick();
    }
    d.idle().await;
    assert_eq!(
        calls.lock().unwrap().len(),
        webhook_limits::MAX_ATTEMPTS as usize
    );
    let row = &f.deliveries().await[0];
    assert_eq!(
        (row.status.as_str(), row.attempts),
        ("failed", i64::from(webhook_limits::MAX_ATTEMPTS))
    );
    assert_eq!(
        f.svc
            .must_get(&hooks[0].id)
            .await
            .unwrap()
            .consecutive_failures,
        1
    );
    f.assert_no_errors();
}

// 'auto-disables after 10 consecutive non-retryable failures'
#[tokio::test]
async fn auto_disables_after_10_consecutive_non_retryable_failures() {
    let mut f = fx().await;
    let hooks = f.setup(vec![json!({})]).await;
    let (send, calls) = fake(|_, _| async { reply(404, None, "gone") });
    let d = f.start(send, 4);
    for i in 0..webhook_limits::AUTO_DISABLE_AFTER + 2 {
        f.note(&format!("n{i}")).await;
    }
    d.idle().await;
    assert_eq!(
        calls.lock().unwrap().len(),
        webhook_limits::AUTO_DISABLE_AFTER as usize
    );
    let hook = f.svc.must_get(&hooks[0].id).await.unwrap();
    assert!(!hook.enabled);
    assert!(hook.disabled_reason.unwrap().contains("consecutive"));
    let cancelled = f
        .deliveries()
        .await
        .iter()
        .filter(|r| r.error.as_deref() == Some("cancelled: webhook disabled"))
        .count();
    assert_eq!(cancelled, 2);
    assert!(
        f.activity_types()
            .await
            .contains(&"webhook.disabled".to_string())
    );
    f.assert_no_errors();
}

// 'a blocked address fails at once without retry'
#[tokio::test]
async fn a_blocked_address_fails_at_once_without_retry() {
    let mut f = fx().await;
    f.setup(vec![json!({})]).await;
    let (send, _) = fake(|_, _| async {
        Err(SendError::Blocked(BlockedAddressError(
            "blocked address 10.0.0.1 (resolved from x.nip.io)".into(),
        )))
    });
    let d = f.start(send, 4);
    f.note("x").await;
    d.idle().await;
    let row = &f.deliveries().await[0];
    assert_eq!((row.status.as_str(), row.attempts), ("failed", 1));
    assert_eq!(
        row.error.as_deref(),
        Some("blocked address 10.0.0.1 (resolved from x.nip.io)")
    );
    f.assert_no_errors();
}

// 'sends serially per webhook and in parallel across webhooks'
#[tokio::test]
async fn sends_serially_per_webhook_and_in_parallel_across_webhooks() {
    let mut f = fx().await;
    f.setup(vec![json!({}), json!({})]).await;
    let (send, calls, gates) = gated();
    let d = f.start(send, 4);
    f.note("a").await;
    f.note("b").await;
    wait_for("2 requests in flight", || async {
        calls.lock().unwrap().len() >= 2
    })
    .await;
    tokio::time::sleep(Duration::from_millis(20)).await; // grace: a wrongly parallel 3rd request would show up
    let seen: Vec<(char, String)> = calls
        .lock()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c.url.chars().last().unwrap(),
                body(c)["data"]["text"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    // One per webhook in flight: hook 0 and hook 1, first note each.
    assert_eq!(seen, vec![('0', "a".to_string()), ('1', "a".to_string())]);
    open_gate(&gates);
    wait_for("the 3rd request", || async {
        calls.lock().unwrap().len() >= 3
    })
    .await;
    assert_eq!(calls.lock().unwrap().len(), 3);
    assert!(calls.lock().unwrap()[2].url.ends_with("/0"));
    while !gates.lock().unwrap().is_empty() {
        let before = f
            .deliveries()
            .await
            .iter()
            .filter(|r| r.status == "success")
            .count();
        open_gate(&gates);
        wait_for("a delivery to complete", || async {
            f.deliveries()
                .await
                .iter()
                .filter(|r| r.status == "success")
                .count()
                > before
        })
        .await;
    }
    d.idle().await;
    assert!(f.deliveries().await.iter().all(|r| r.status == "success"));
    f.assert_no_errors();
}

// 'respects the global concurrency cap'
#[tokio::test]
async fn respects_the_global_concurrency_cap() {
    let mut f = fx().await;
    f.setup(vec![json!({}), json!({}), json!({})]).await;
    let (send, calls, gates) = gated();
    let d = f.start(send, 2);
    f.note("a").await;
    wait_for("2 requests in flight", || async {
        calls.lock().unwrap().len() >= 2
    })
    .await;
    tokio::time::sleep(Duration::from_millis(20)).await; // grace: a 3rd request would exceed the cap
    assert_eq!(calls.lock().unwrap().len(), 2);
    open_gate(&gates);
    wait_for("the 3rd request", || async {
        calls.lock().unwrap().len() >= 3
    })
    .await;
    assert_eq!(calls.lock().unwrap().len(), 3);
    while !gates.lock().unwrap().is_empty() {
        open_gate(&gates);
    }
    d.idle().await;
    f.assert_no_errors();
}

// 'stop() aborts in-flight requests and leaves the lease to expire'
#[tokio::test]
async fn stop_aborts_in_flight_requests_and_leaves_the_lease_to_expire() {
    let mut f = fx().await;
    f.setup(vec![json!({})]).await;
    // Never answers; stop() drops this future.
    let (send, _) = fake(|_, _| std::future::pending::<Result<TransportResponse, SendError>>());
    let d = f.start(send, 4);
    f.note("x").await;
    wait_for("the delivery to be leased", || async {
        f.deliveries()
            .await
            .first()
            .is_some_and(|r| r.status == "sending")
    })
    .await;
    d.stop().await;
    let row = &f.deliveries().await[0];
    assert_eq!((row.status.as_str(), row.attempts), ("sending", 0));
    assert_eq!(
        f.svc
            .recover_expired_leases(f.now() + 31_000)
            .await
            .unwrap(),
        1
    );
    f.assert_no_errors();
}

// 'deliverNow sends a test ping at once and returns the result (also for a disabled webhook)'
#[tokio::test]
async fn deliver_now_sends_a_test_ping_at_once_and_returns_the_result_also_for_a_disabled_webhook()
{
    let mut f = fx().await;
    let hooks = f.setup(vec![json!({"enabled": false})]).await;
    let (send, calls) = fake(|_, _| async { reply(204, None, "") });
    let d = f.start(send, 4);
    let ping = f.svc.enqueue_test(&hooks[0].id).await.unwrap();
    let result = d.deliver_now(&ping.id).await.unwrap();
    assert_eq!(result.id, ping.id);
    assert_eq!(serde_json::to_value(result.event).unwrap(), "ping");
    assert_eq!(serde_json::to_value(result.status).unwrap(), "success");
    assert_eq!((result.response_status, result.attempts), (Some(204), 1));
    assert_eq!(header(&calls.lock().unwrap()[0], "X-AWM-Event"), "ping");
    f.assert_no_errors();
}

// 'deliverNow without a running dispatcher returns the pending delivery'
#[tokio::test]
async fn deliver_now_without_a_running_dispatcher_returns_the_pending_delivery() {
    let f = fx().await;
    let hooks = f.setup(vec![json!({})]).await;
    let (send, _) = fake(|_, _| async { ok() });
    let mut opts = DispatcherOptions::new(f.policy.clone());
    opts.send = Some(send);
    let d = WebhookDispatcher::new(f.svc.clone(), f.bus.clone(), opts);
    let ping = f.svc.enqueue_test(&hooks[0].id).await.unwrap();
    let r = d.deliver_now(&ping.id).await.unwrap();
    assert_eq!(
        (serde_json::to_value(r.status).unwrap(), r.attempts),
        (json!("pending"), 0)
    );
}

// --- end to end against a real local receiver (no Node counterpart)

struct Receiver {
    port: u16,
    status: Arc<AtomicU16>,
    hits: Arc<Mutex<Vec<(String, String)>>>,
}

/// Minimal HTTP/1.1 server: records (head, body) of every request and answers with `status`.
fn receiver(status: u16) -> Receiver {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (st, hits) = (
        Arc::new(AtomicU16::new(status)),
        Arc::new(Mutex::new(Vec::new())),
    );
    let (s2, h2) = (st.clone(), hits.clone());
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            let (head, body_start) = loop {
                let n = s.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break (String::new(), 0);
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break (String::from_utf8_lossy(&buf[..p]).into_owned(), p + 4);
                }
            };
            let len: usize = head
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|v| v.trim().parse().unwrap())
                })
                .unwrap_or(0);
            while buf.len() < body_start + len {
                let n = s.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let body = String::from_utf8_lossy(&buf[body_start.min(buf.len())..]).into_owned();
            h2.lock().unwrap().push((head, body));
            let code = s2.load(Ordering::SeqCst);
            let _ = s.write_all(
                format!("HTTP/1.1 {code} X\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .as_bytes(),
            );
        }
    });
    Receiver {
        port,
        status: st,
        hits,
    }
}

/// A fixture whose dispatcher uses the real transport and may reach loopback.
async fn real_fx(r: &Receiver, secret: &str) -> (Fx, Vec<Webhook>) {
    let mut f = fx_with(true).await;
    *f.policy.lock().unwrap() = WebhookPolicy {
        allow_private: true,
        self_port: None,
    };
    let hooks = f
        .setup(vec![
            json!({"url": format!("http://127.0.0.1:{}/hook", r.port), "secret": secret}),
        ])
        .await;
    let clock = f.clock.clone();
    let errors = f.errors.clone();
    let mut opts = DispatcherOptions::new(f.policy.clone());
    opts.now = Some(Arc::new(move || clock.load(Ordering::SeqCst)));
    opts.on_error = Some(Arc::new(move |e| {
        errors.lock().unwrap().push(e.to_string())
    }));
    let d = WebhookDispatcher::new(f.svc.clone(), f.bus.clone(), opts);
    d.start();
    f.dispatcher = Some(d);
    (f, hooks)
}

#[tokio::test]
async fn end_to_end_activity_to_signed_request_to_success_row() {
    let r = receiver(200);
    let secret = "s".repeat(16);
    let (f, hooks) = real_fx(&r, &secret).await;
    let d = f.dispatcher.clone().unwrap();
    f.note("hello").await;
    wait_for("the request", || async {
        !r.hits.lock().unwrap().is_empty()
    })
    .await;
    d.idle().await;
    let (head, body) = r.hits.lock().unwrap()[0].clone();
    let h = |name: &str| {
        head.lines()
            .find_map(|l| {
                l.strip_prefix(&format!("{name}: "))
                    .or_else(|| l.strip_prefix(&format!("{}: ", name.to_lowercase())))
            })
            .unwrap_or("")
            .to_string()
    };
    assert!(head.starts_with("POST /hook "));
    assert_eq!(h("x-awm-event"), "note.added");
    assert!(h("user-agent").starts_with("AWM-Webhook/"));
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{}.{body}", h("x-awm-timestamp")).as_bytes());
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(h("x-awm-signature"), format!("sha256={hex}"));
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        (v["event"].as_str(), v["data"]["text"].as_str()),
        (Some("note.added"), Some("hello"))
    );
    assert_eq!(h("x-awm-delivery"), f.deliveries().await[0].id);
    let row = &f.deliveries().await[0];
    assert_eq!((row.status.as_str(), row.attempts), ("success", 1));
    assert_eq!(
        f.svc
            .must_get(&hooks[0].id)
            .await
            .unwrap()
            .last_delivery
            .unwrap()
            .response_status,
        Some(200)
    );
    f.assert_no_errors();
    f.dispatcher.as_ref().unwrap().stop().await;
}

#[tokio::test]
async fn end_to_end_500_schedules_a_retry_and_ten_404s_auto_disable() {
    let r = receiver(500);
    let (f, hooks) = real_fx(&r, "").await;
    let d = f.dispatcher.clone().unwrap();
    f.note("x").await;
    wait_for("the first attempt", || async {
        f.deliveries()
            .await
            .first()
            .is_some_and(|r| r.attempts == 1)
    })
    .await;
    d.idle().await;
    let row = &f.deliveries().await[0];
    assert_eq!(
        (row.status.as_str(), row.error.as_deref()),
        ("pending", Some("HTTP 500"))
    );
    assert_eq!(row.next_attempt_at.unwrap() - f.now(), 10_000);
    // Receiver recovers; the retry is due after the backoff.
    r.status.store(404, Ordering::SeqCst);
    f.advance(10_000);
    d.kick();
    wait_for("the retry to fail", || async {
        f.deliveries().await[0].status == "failed"
    })
    .await;
    for i in 0..webhook_limits::AUTO_DISABLE_AFTER {
        f.note(&format!("n{i}")).await;
        d.idle().await;
    }
    wait_for("auto-disable", || async {
        !f.svc.must_get(&hooks[0].id).await.unwrap().enabled
    })
    .await;
    assert!(
        f.activity_types()
            .await
            .contains(&"webhook.disabled".to_string())
    );
    f.assert_no_errors();
    d.stop().await;
}

#[tokio::test]
async fn end_to_end_blocked_address_is_never_retried() {
    let r = receiver(200);
    let (f, _) = real_fx(&r, "").await;
    // The webhook was accepted with `allow_private`; the dispatcher's policy (read on every send) now forbids it.
    *f.policy.lock().unwrap() = WebhookPolicy {
        allow_private: false,
        self_port: None,
    };
    let d = f.dispatcher.clone().unwrap();
    f.note("x").await;
    wait_for("the delivery to fail", || async {
        f.deliveries()
            .await
            .first()
            .is_some_and(|r| r.status == "failed")
    })
    .await;
    d.idle().await;
    f.advance(3_600_000);
    d.kick();
    d.idle().await;
    let row = &f.deliveries().await[0];
    assert_eq!((row.status.as_str(), row.attempts), ("failed", 1));
    assert!(row.error.as_deref().unwrap().starts_with("blocked address"));
    assert!(r.hits.lock().unwrap().is_empty());
    f.assert_no_errors();
    d.stop().await;
}
