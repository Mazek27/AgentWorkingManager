//! Port of `packages/server/src/mail/dispatcher.test.ts` (the Node test title is a comment above each test) against a
//! fake transport, plus the dispatcher driving the real SMTP transport into a throwaway receiver on a free
//! 127.0.0.1 port (no outside mail server is ever contacted).

mod smtp_receiver;

use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_core::services::mail::{
    EnqueueMessageInput, EnqueueNotificationOpts, MailService, MailServiceConfig, iso_ms,
};
use awm_db::BoxFut;
use awm_db::Db;
use awm_db::rows::MailDeliveriesRow;
use awm_integrations::mail::config::MailConfig;
use awm_integrations::mail::dispatcher::{MailDispatcher, MailDispatcherOptions};
use awm_integrations::mail::transport::{MailMessage, MailTransport, SendError, SmtpTransport};
use awm_shared::model_d::{
    MAIL_RETRY_DELAYS_MS, MailDeliveryStatus, MailNotificationItem, ProjectDigest, ServerEvent,
    mail_limits,
};
use serde_json::json;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

const T0: i64 = 1_791_885_600_000; // 2026-10-13T10:00:00.000Z

#[derive(Default)]
struct Fake {
    sent: Mutex<Vec<MailMessage>>,
    fail: Mutex<Option<SendError>>,
}

impl MailTransport for Fake {
    fn send<'a>(&'a self, msg: &'a MailMessage) -> BoxFut<'a, Result<String, SendError>> {
        Box::pin(async move {
            if let Some(e) = self.fail.lock().unwrap().clone() {
                return Err(e);
            }
            let mut sent = self.sent.lock().unwrap();
            sent.push(msg.clone());
            Ok(format!("<m{}@test>", sent.len()))
        })
    }
    fn verify(&self) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

struct Fx {
    ctx: ServiceContext,
    svc: Arc<MailService>,
    t: Arc<AtomicI64>,
    fake: Arc<Fake>,
    dispatcher: Option<MailDispatcher>,
}

impl Drop for Fx {
    fn drop(&mut self) {
        // The loop is aborted with the runtime of the test; nothing outlives it.
        if let Some(d) = self.dispatcher.take() {
            tokio::spawn(async move { d.stop().await });
        }
    }
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let t = Arc::new(AtomicI64::new(T0));
    let c = t.clone();
    let services = Services::new(ctx.clone())
        .with_config(MailServiceConfig {
            now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
            enabled: false,
        })
        .start();
    Fx {
        svc: services.get::<MailService>(),
        ctx,
        t,
        fake: Arc::default(),
        dispatcher: None,
    }
}

impl Fx {
    fn options(&self, transport: Arc<dyn MailTransport>) -> MailDispatcherOptions {
        let c = self.t.clone();
        let mut o = MailDispatcherOptions::new(
            transport,
            Arc::new(|| "https://awm.example.com".to_string()),
        );
        o.now = Arc::new(move || c.load(Ordering::SeqCst));
        o
    }

    fn start(&mut self) -> MailDispatcher {
        let d = MailDispatcher::new(self.svc.clone(), self.options(self.fake.clone()));
        d.start();
        self.dispatcher = Some(d.clone());
        d
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// A member with the address `<name>@example.com`.
    async fn user(&self, name: &str) -> String {
        let id = format!("u-{}", name.to_lowercase());
        self.sql(&format!(
            "INSERT INTO users (id, name, token_hash, role, created_at, email) VALUES ('{id}', '{name}', 'h-{id}', 'member', 't', '{}@example.com')",
            name.to_lowercase()
        ))
        .await;
        id
    }

    async fn row(&self, id: &str) -> Option<MailDeliveriesRow> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        awm_db::repo::mail::get(&mut c, id).await.unwrap()
    }

    fn sent(&self) -> Vec<MailMessage> {
        self.fake.sent.lock().unwrap().clone()
    }

    fn fail_with(&self, e: Option<SendError>) {
        *self.fake.fail.lock().unwrap() = e;
    }

    fn advance(&self, ms: i64) {
        self.t.fetch_add(ms, Ordering::SeqCst);
    }

    async fn notify(&self, user: &str, n: i64, immediate: bool) -> String {
        self.svc
            .enqueue_notification(
                user,
                &item(n),
                EnqueueNotificationOpts {
                    immediate,
                    project_id: None,
                },
            )
            .await
            .unwrap()
            .unwrap()
            .id
    }
}

fn item(n: i64) -> MailNotificationItem {
    serde_json::from_value(json!({
        "title": format!("Task {n}"), "body": format!("body {n}"), "url": format!("/tasks/t{n}"),
        "kind": "done", "reason": "watching", "projectName": "Proj", "actorName": "Ann"
    }))
    .unwrap()
}

fn smtp_error(code: u32) -> SendError {
    SendError {
        message: format!("{code} mailbox unavailable"),
        permanent: (500..600).contains(&code),
    }
}

// "merges due rows of one user into one mail, with links under the public URL"
#[tokio::test]
async fn merges_due_rows_of_one_user_into_one_mail() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let d = f.start();
    let mut ids = vec![];
    for n in 1..=3 {
        ids.push(f.notify(&ann, n, true).await);
    }
    d.idle().await;
    let sent = f.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].to, "ann@example.com");
    assert_eq!(sent[0].subject, "AWM: 3 updates");
    assert!(sent[0].text.contains("https://awm.example.com/tasks/t2"));
    for id in ids {
        let r = f.row(&id).await.unwrap();
        assert_eq!(r.status, "sent");
        assert_eq!(r.message_id.as_deref(), Some("<m1@test>"));
    }
}

// "holds a batched row for the window, sends an immediate one at once"
#[tokio::test]
async fn holds_a_batched_row_for_the_window() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let d = f.start();
    let later = f.notify(&ann, 1, false).await;
    d.idle().await;
    assert!(f.sent().is_empty());
    let now = f.notify(&ann, 2, true).await;
    d.idle().await;
    let subjects = |f: &Fx| f.sent().into_iter().map(|m| m.subject).collect::<Vec<_>>();
    assert_eq!(subjects(&f), ["AWM: Task 2"]);
    assert_eq!(f.row(&now).await.unwrap().status, "sent");
    f.advance(mail_limits::BATCH_WINDOW_MS as i64);
    d.kick();
    d.idle().await;
    assert_eq!(subjects(&f), ["AWM: Task 2", "AWM: Task 1"]);
    assert_eq!(f.row(&later).await.unwrap().status, "sent");
}

// "retries a temporary failure after the backoff"
#[tokio::test]
async fn retries_a_temporary_failure_after_the_backoff() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let d = f.start();
    f.fail_with(Some(SendError {
        message: "connect ECONNREFUSED".into(),
        permanent: false,
    }));
    let id = f.notify(&ann, 1, true).await;
    d.idle().await;
    let r = f.row(&id).await.unwrap();
    assert_eq!((r.status.as_str(), r.attempts), ("pending", 1));
    assert_eq!(r.error.as_deref(), Some("connect ECONNREFUSED"));
    assert_eq!(
        r.next_attempt_at,
        Some(iso_ms(
            f.t.load(Ordering::SeqCst) + MAIL_RETRY_DELAYS_MS[0] as i64
        ))
    );
    f.fail_with(None);
    d.kick();
    d.idle().await;
    assert!(f.sent().is_empty());
    f.advance(MAIL_RETRY_DELAYS_MS[0] as i64);
    d.kick();
    d.idle().await;
    assert_eq!(f.sent().len(), 1);
    let r = f.row(&id).await.unwrap();
    assert_eq!((r.status.as_str(), r.attempts, r.error), ("sent", 2, None));
}

// "fails at once on a permanent (5xx) SMTP error or a payload that does not render"
#[tokio::test]
async fn fails_at_once_on_a_permanent_error_or_an_unrenderable_payload() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let d = f.start();
    f.fail_with(Some(smtp_error(550)));
    let n = f.notify(&ann, 1, true).await;
    d.idle().await;
    let r = f.row(&n).await.unwrap();
    assert_eq!((r.status.as_str(), r.attempts), ("failed", 1));
    assert_eq!(r.error.as_deref(), Some("550 mailbox unavailable"));

    f.fail_with(None);
    let partial: ProjectDigest = serde_json::from_value(digest_json()).unwrap();
    let bad = f
        .svc
        .enqueue_digest(&ann, "p", &partial)
        .await
        .unwrap()
        .unwrap()
        .id;
    // The stored payload is not a digest (a producer of an older version, a hand edit).
    f.sql(&format!(
        "UPDATE mail_deliveries SET payload = '{{\"project\":{{\"id\":\"p\",\"name\":\"Proj\"}}}}' WHERE id = '{bad}'"
    ))
    .await;
    d.kick();
    d.idle().await;
    let r = f.row(&bad).await.unwrap();
    assert_eq!((r.status.as_str(), r.attempts), ("failed", 1));
    assert!(r.error.unwrap().starts_with("render failed: "));
    assert!(f.sent().is_empty());
}

fn digest_json() -> serde_json::Value {
    let sec = json!({"total": 0, "items": []});
    json!({
        "project": {"id": "p", "name": "Proj"},
        "since": "2026-10-12T10:00:00.000Z", "until": "2026-10-13T10:00:00.000Z",
        "generatedAt": "2026-10-13T10:00:00.000Z",
        "statusCounts": {"todo": 1, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 2},
        "closed": sec, "opened": sec, "blocked": sec, "questions": sec, "inReview": sec,
        "orphaned": sec, "overdue": sec, "agents": sec, "completedSprints": sec, "activeSprint": null
    })
}

// "resends rows whose lease expired (crashed instance)"
#[tokio::test]
async fn resends_rows_whose_lease_expired() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let id = f.notify(&ann, 1, true).await;
    // Another instance claimed it and died.
    assert_eq!(
        f.svc
            .claim_due(f.t.load(Ordering::SeqCst), 5, 60_000)
            .await
            .unwrap()
            .len(),
        1
    );
    let d = f.start();
    d.idle().await;
    assert!(f.sent().is_empty());
    f.advance(60_001);
    d.kick();
    d.idle().await;
    assert_eq!(f.sent().len(), 1);
    assert_eq!(f.row(&id).await.unwrap().status, "sent");
}

// "prunes old finished rows on its first pass"
#[tokio::test]
async fn prunes_old_finished_rows_on_its_first_pass() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let old = f.notify(&ann, 1, true).await;
    let created = iso_ms(T0 - (i64::from(mail_limits::RETENTION_DAYS) + 1) * 86_400_000);
    f.sql(&format!(
        "UPDATE mail_deliveries SET status = 'sent', created_at = '{created}' WHERE id = '{old}'"
    ))
    .await;
    let d = f.start();
    d.idle().await;
    assert!(f.row(&old).await.is_none());
}

// "deliverNow sends the test mail and answers with the row after the attempt; not running = row as it is"
#[tokio::test]
async fn deliver_now_sends_the_test_mail() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let not_running = MailDispatcher::new(f.svc.clone(), f.options(f.fake.clone()));
    let queued = f.svc.enqueue_test(&ann).await.unwrap();
    let res = not_running.deliver_now(&queued.id).await.unwrap();
    assert_eq!((res.status, res.attempts), (MailDeliveryStatus::Pending, 0));
    assert!(f.sent().is_empty());

    let d = f.start();
    let res = d.deliver_now(&queued.id).await.unwrap();
    assert_eq!(res.id, queued.id);
    assert_eq!((res.status, res.attempts), (MailDeliveryStatus::Sent, 1));
    assert_eq!(f.sent().len(), 1);
    assert_eq!(f.sent()[0].subject, "AWM: test mail");
}

// "sends a message row to a non-user as its producer rendered it; an unrenderable payload fails at once"
#[tokio::test]
async fn sends_a_message_row_as_its_producer_rendered_it() {
    let mut f = fx().await;
    let d = f.start();
    let m = f
        .svc
        .enqueue_message(&EnqueueMessageInput {
            to: "Guest@Example.com".into(),
            subject: "You are invited".into(),
            text: "plain body".into(),
            html: "<p>html body</p>".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    d.idle().await;
    assert_eq!(
        f.sent(),
        vec![MailMessage {
            to: "guest@example.com".into(),
            subject: "You are invited".into(),
            text: "plain body".into(),
            html: "<p>html body</p>".into(),
        }]
    );
    let r = f.row(&m.id).await.unwrap();
    assert_eq!(r.status, "sent");
    assert_eq!(r.message_id.as_deref(), Some("<m1@test>"));
    assert_eq!(r.user_id, None);

    let broken = f
        .svc
        .enqueue_message(&EnqueueMessageInput {
            to: "guest@example.com".into(),
            subject: "x".into(),
            text: "t".into(),
            html: "h".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    f.sql(&format!(
        "UPDATE mail_deliveries SET payload = '{{}}' WHERE id = '{}'",
        broken.id
    ))
    .await;
    d.kick();
    d.idle().await;
    let r = f.row(&broken.id).await.unwrap();
    assert_eq!((r.status.as_str(), r.attempts), ("failed", 1));
    assert!(r.error.unwrap().starts_with("render failed"));
    assert_eq!(f.sent().len(), 1);
}

// "after stop() nothing is claimed any more"
#[tokio::test]
async fn after_stop_nothing_is_claimed_any_more() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let d = f.start();
    d.stop().await;
    f.notify(&ann, 1, true).await;
    d.kick();
    d.idle().await;
    assert!(f.sent().is_empty());
}

// The real transport: a test mail goes out over SMTP and the row records the Message-ID.
#[tokio::test]
async fn delivers_through_the_smtp_transport_to_a_local_receiver() {
    let mut f = fx().await;
    let ann = f.user("Ann").await;
    let r = smtp_receiver::receiver(Some(("board", "s3cret")), smtp_receiver::Reply::Ok).await;
    let transport = SmtpTransport::new(&MailConfig {
        host: "127.0.0.1".into(),
        port: r.port,
        secure: false,
        user: Some("board".into()),
        pass: Some("s3cret".into()),
        from: "AWM <awm@localhost>".into(),
    })
    .unwrap();
    let d = MailDispatcher::new(f.svc.clone(), f.options(Arc::new(transport)));
    d.start();
    f.dispatcher = Some(d.clone());
    let queued = f.svc.enqueue_test(&ann).await.unwrap();
    let res = d.deliver_now(&queued.id).await.unwrap();
    assert_eq!(res.status, MailDeliveryStatus::Sent);
    let got = r.mails();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].rcpt, ["ann@example.com"]);
    assert_eq!(got[0].auth.as_deref(), Some("board"));
    let row = f.row(&queued.id).await.unwrap();
    assert!(
        got[0]
            .data
            .contains(&format!("Message-ID: {}", row.message_id.unwrap()))
    );
    assert!(got[0].data.contains("This is a test mail from AWM"));
}
