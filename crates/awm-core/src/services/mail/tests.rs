//! Ported from `mail.test.ts` (the five describe blocks). Users are plain rows (`INSERT` + `UPDATE users SET email`,
//! `deactivated_at` instead of `users.update({active: false})`); a raw outer transaction cannot be opened over the
//! service context, so the "only an insert inside a producer transaction" cases roll back a `ctx.mutate` instead.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::MailDeliveryStatus;
use std::sync::atomic::{AtomicI64, Ordering};

const T0: &str = "2026-10-13T10:00:00.000Z";

fn t0() -> i64 {
    parse_ms(T0).unwrap()
}

struct Fx {
    ctx: ServiceContext,
    svc: Arc<MailService>,
    t: Arc<AtomicI64>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let t = Arc::new(AtomicI64::new(t0()));
    let c = t.clone();
    let s = Services::new(ctx.clone())
        .with_config(MailServiceConfig {
            now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
            enabled: false,
        })
        .start();
    Fx {
        svc: s.get::<MailService>(),
        ctx,
        t,
    }
}

fn item(n: i64) -> MailNotificationItem {
    serde_json::from_value(json!({
        "title": format!("Task {n}"), "body": format!("body {n}"), "url": format!("/tasks/t{n}"),
        "kind": "done", "reason": "watching", "projectName": "Proj", "actorName": "Ann"
    }))
    .unwrap()
}

fn digest() -> ProjectDigest {
    let sec = json!({"total": 0, "items": []});
    serde_json::from_value(json!({
        "project": {"id": "p", "name": "Proj"},
        "since": "2026-10-12T10:00:00.000Z",
        "until": "2026-10-13T10:00:00.000Z",
        "generatedAt": "2026-10-13T10:00:00.000Z",
        "statusCounts": {"todo": 1, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 2},
        "closed": sec, "opened": sec, "blocked": sec, "questions": sec, "inReview": sec,
        "orphaned": sec, "overdue": sec, "agents": sec, "completedSprints": sec, "activeSprint": null
    }))
    .unwrap()
}

const NOW_OPTS: EnqueueNotificationOpts<'static> = EnqueueNotificationOpts {
    immediate: true,
    project_id: None,
};

fn lim(limit: u32) -> MailDeliveriesQuery {
    serde_json::from_value(json!({"limit": limit})).unwrap()
}

fn msg(over: impl FnOnce(&mut EnqueueMessageInput)) -> EnqueueMessageInput {
    let mut m = EnqueueMessageInput {
        to: "guest@example.com".into(),
        subject: "You are invited".into(),
        text: "Join: https://awm.example.com/invite/x".into(),
        html: "<p>Join</p>".into(),
        ..Default::default()
    };
    over(&mut m);
    m
}

impl Fx {
    fn t(&self) -> i64 {
        self.t.load(Ordering::SeqCst)
    }

    fn add(&self, ms: i64) {
        self.t.fetch_add(ms, Ordering::SeqCst);
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// A member with the address `<name>@example.com` (or none).
    async fn user(&self, name: &str, email: Option<&str>) -> String {
        let id = format!("u-{}", name.to_lowercase());
        let e = email.map_or("NULL".to_string(), |e| format!("'{e}'"));
        self.sql(&format!(
            "INSERT INTO users (id, name, token_hash, role, created_at, email) VALUES ('{id}', '{name}', 'h-{id}', 'member', 't', {e})"
        ))
        .await;
        id
    }

    async fn ann(&self) -> String {
        self.user("Ann", Some("ann@example.com")).await
    }

    async fn deactivate(&self, id: &str) {
        self.sql(&format!(
            "UPDATE users SET deactivated_at = 't' WHERE id = '{id}'"
        ))
        .await;
    }

    async fn row(&self, id: &str) -> Option<MailDeliveriesRow> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        repo::get(&mut c, id).await.unwrap()
    }

    async fn enq(&self, user: &str, n: i64) -> MailDelivery {
        self.svc
            .enqueue_notification(user, &item(n), Default::default())
            .await
            .unwrap()
            .unwrap()
    }

    async fn enq_now(&self, user: &str, n: i64) -> MailDelivery {
        self.svc
            .enqueue_notification(user, &item(n), NOW_OPTS)
            .await
            .unwrap()
            .unwrap()
    }

    async fn claim(&self, limit: usize) -> Vec<MailJob> {
        self.svc.claim_due(self.t(), limit, 60_000).await.unwrap()
    }

    async fn fail_permanently(&self, job: &MailJob) {
        let r = MailAttemptResult {
            permanent: true,
            error: Some("550".into()),
            ..Default::default()
        };
        self.svc
            .record_attempt(&job.batch_id, &r, Some(self.t()))
            .await
            .unwrap();
    }
}

fn ids(job: &MailJob) -> Vec<String> {
    job.rows.iter().map(|r| r.id.clone()).collect()
}

fn kicks(f: &Fx) -> Arc<Mutex<usize>> {
    let n = Arc::new(Mutex::new(0));
    let k = n.clone();
    std::mem::forget(f.svc.on_enqueued(move || *k.lock().unwrap() += 1));
    n
}

// --- mail service: enqueue

// Ported from mail.test.ts "queues a notification after the batch window (immediate: now) and skips users without address or deactivated"
#[tokio::test]
async fn queues_a_notification_after_the_batch_window_and_skips_unreachable_users() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq(&ann, 1).await;
    assert_eq!(d.user_id.as_deref(), Some(ann.as_str()));
    assert_eq!(d.user_name.as_deref(), Some("Ann"));
    assert_eq!(d.to_email, "ann@example.com");
    assert_eq!(d.kind, MailKind::Notification);
    assert_eq!(d.status, MailDeliveryStatus::Pending);
    assert_eq!(d.subject, "AWM: Task 1");
    assert_eq!(d.attempts, 0);
    assert_eq!(
        f.row(&d.id).await.unwrap().send_after,
        iso_ms(t0() + mail_limits::BATCH_WINDOW_MS as i64)
    );
    let now = f
        .svc
        .enqueue_notification(
            &ann,
            &item(2),
            EnqueueNotificationOpts {
                immediate: true,
                project_id: Some("p1"),
            },
        )
        .await
        .unwrap()
        .unwrap();
    let r = f.row(&now.id).await.unwrap();
    assert_eq!(r.send_after, iso_ms(t0()));
    assert_eq!(r.next_attempt_at, Some(iso_ms(t0())));
    assert_eq!(r.project_id.as_deref(), Some("p1"));

    let bob = f.user("Bob", None).await;
    assert!(
        f.svc
            .enqueue_notification(&bob, &item(3), Default::default())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        f.svc
            .enqueue_digest(&bob, "p", &digest())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        f.svc
            .enqueue_notification("nope", &item(3), Default::default())
            .await
            .unwrap()
            .is_none()
    );
    let cid = f.user("Cid", Some("cid@example.com")).await;
    f.deactivate(&cid).await;
    assert!(
        f.svc
            .enqueue_notification(&cid, &item(4), Default::default())
            .await
            .unwrap()
            .is_none()
    );
}

// Ported from mail.test.ts "reads the clock once per row: sendAfter - createdAt is exactly the batch window even when the clock ticks"
#[tokio::test]
async fn reads_the_clock_once_per_row() {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let tick = Arc::new(AtomicI64::new(t0()));
    let c = tick.clone();
    let s = Services::new(ctx.clone())
        .with_config(MailServiceConfig {
            now: Some(Arc::new(move || c.fetch_add(1, Ordering::SeqCst))),
            enabled: false,
        })
        .start();
    awm_db::query("INSERT INTO users (id, name, token_hash, role, created_at, email) VALUES ('u', 'Tick', 'h', 'member', 't', 'tick@example.com')")
        .execute(ctx.db.pool())
        .await
        .unwrap();
    let mail = s.get::<MailService>();
    let at = |id: String| {
        let pool = ctx.db.pool().clone();
        async move {
            awm_db::query_as::<_, (String, String)>(
                "SELECT created_at, send_after FROM mail_deliveries WHERE id = ?",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let b = mail
        .enqueue_notification("u", &item(1), Default::default())
        .await
        .unwrap()
        .unwrap();
    let (created, send) = at(b.id).await;
    assert_eq!(
        parse_ms(&send).unwrap() - parse_ms(&created).unwrap(),
        mail_limits::BATCH_WINDOW_MS as i64
    );
    let i = mail
        .enqueue_notification("u", &item(2), NOW_OPTS)
        .await
        .unwrap()
        .unwrap();
    let (created, send) = at(i.id).await;
    assert_eq!(send, created);
}

// Ported from mail.test.ts "is only an insert inside a producer transaction (rolled back with it); wakes the dispatcher hook"
#[tokio::test]
async fn enqueue_is_only_an_insert_in_a_producer_transaction_and_wakes_the_dispatcher() {
    let f = fx().await;
    let ann = f.ann().await;
    let (svc, u) = (f.svc.clone(), ann.clone());
    let kicked = kicks(&f);
    let r: Result<(), AwmError> = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                svc.enqueue_notification_in(tx, &u, &item(1), Default::default())
                    .await?;
                Err(AwmError::Internal("rollback".into()))
            })
        })
        .await;
    assert!(r.is_err());
    assert!(f.svc.list(&lim(50)).await.unwrap().deliveries.is_empty());
    assert_eq!(
        *kicked.lock().unwrap(),
        0,
        "a rolled back enqueue does not wake"
    );
    // `onEnqueued` returns the unsubscribe function.
    let n = Arc::new(Mutex::new(0));
    let k = n.clone();
    let off = f.svc.on_enqueued(move || *k.lock().unwrap() += 1);
    f.enq(&ann, 1).await;
    off();
    f.enq(&ann, 2).await;
    assert_eq!(*n.lock().unwrap(), 1);
}

// Ported from mail.test.ts "queueCounts counts pending and failed rows"
#[tokio::test]
async fn queue_counts_counts_pending_and_failed_rows() {
    let f = fx().await;
    assert_eq!(
        f.svc.queue_counts().await.unwrap(),
        MailQueueCounts {
            pending: 0,
            failed: 0
        }
    );
    let ann = f.ann().await;
    let d = f.svc.enqueue_test(&ann).await.unwrap();
    assert_eq!(
        f.svc.queue_counts().await.unwrap(),
        MailQueueCounts {
            pending: 1,
            failed: 0
        }
    );
    f.sql(&format!(
        "UPDATE mail_deliveries SET status = 'failed' WHERE id = '{}'",
        d.id
    ))
    .await;
    assert_eq!(
        f.svc.queue_counts().await.unwrap(),
        MailQueueCounts {
            pending: 0,
            failed: 1
        }
    );
}

// Ported from mail.test.ts "enqueueTest: 409 without address or deactivated, 404 unknown, 429 within the cooldown"
#[tokio::test]
async fn enqueue_test_conflicts_not_found_and_cooldown() {
    let f = fx().await;
    let ann = f.ann().await;
    let bob = f.user("Bob", None).await;
    assert!(matches!(
        f.svc.enqueue_test(&bob).await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        f.svc.enqueue_test("nope").await,
        Err(AwmError::NotFound(_))
    ));
    let d = f.svc.enqueue_test(&ann).await.unwrap();
    assert_eq!(d.kind, MailKind::Test);
    assert_eq!(d.subject, "AWM: test mail");
    assert_eq!(d.status, MailDeliveryStatus::Pending);
    f.add(mail_limits::TEST_COOLDOWN_MS as i64 - 1000);
    match f.svc.enqueue_test(&ann).await {
        Err(AwmError::RateLimited {
            retry_after_sec, ..
        }) => assert_eq!(retry_after_sec, 1),
        other => panic!("expected RateLimited, got {other:?}"),
    }
    f.add(1000);
    assert_eq!(f.svc.enqueue_test(&ann).await.unwrap().kind, MailKind::Test);
}

// --- mail service: claim / record

// Ported from mail.test.ts "merges due notification rows of one user into one mail; digest and test rows are their own; not-yet-due rows wait"
#[tokio::test]
async fn merges_due_notification_rows_of_one_user_into_one_mail() {
    let f = fx().await;
    let ann = f.ann().await;
    let bob = f.user("Bob", Some("bob@example.com")).await;
    let a1 = f.enq_now(&ann, 1).await;
    let a2 = f.enq_now(&ann, 2).await;
    let later = f.enq(&ann, 3).await;
    let b1 = f.enq_now(&bob, 4).await;
    let dg = f
        .svc
        .enqueue_digest(&ann, "p", &digest())
        .await
        .unwrap()
        .unwrap();
    let tst = f.svc.enqueue_test(&ann).await.unwrap();

    let jobs = f.claim(10).await;
    let got: Vec<_> = jobs
        .iter()
        .map(|j| (j.user_id.clone(), j.kind, ids(j)))
        .collect();
    assert_eq!(
        got,
        vec![
            (
                Some(ann.clone()),
                MailKind::Notification,
                vec![a1.id, a2.id]
            ),
            (Some(bob.clone()), MailKind::Notification, vec![b1.id]),
            (Some(ann.clone()), MailKind::Digest, vec![dg.id]),
            (Some(ann.clone()), MailKind::Test, vec![tst.id]),
        ]
    );
    assert_eq!(f.row(&later.id).await.unwrap().batch_id, None);
    // Leased rows are not claimed again.
    assert!(f.claim(10).await.is_empty());
    assert_eq!(f.svc.next_wake_at().await.unwrap(), Some(f.t() + 60_000));
}

// Ported from mail.test.ts "caps a mail at maxItemsPerMail rows and honours the job limit"
#[tokio::test]
async fn caps_a_mail_at_max_items_per_mail_and_honours_the_job_limit() {
    let f = fx().await;
    let ann = f.ann().await;
    for i in 0..(mail_limits::MAX_ITEMS_PER_MAIL as i64 + 3) {
        f.enq_now(&ann, i).await;
    }
    let first = f.claim(1).await;
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].rows.len(), mail_limits::MAX_ITEMS_PER_MAIL);
    let rest = f.claim(5).await;
    assert_eq!(
        rest.iter().map(|j| j.rows.len()).collect::<Vec<_>>(),
        vec![3]
    );
}

// Ported from mail.test.ts "success marks every row of the batch sent"
#[tokio::test]
async fn success_marks_every_row_of_the_batch_sent() {
    let f = fx().await;
    let ann = f.ann().await;
    f.enq_now(&ann, 1).await;
    f.enq_now(&ann, 2).await;
    let job = f.claim(5).await.remove(0);
    let ok = MailAttemptResult {
        ok: true,
        message_id: Some("<m1@x>".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&job.batch_id, &ok, Some(f.t() + 10))
        .await
        .unwrap();
    for r in &job.rows {
        let row = f.row(&r.id).await.unwrap();
        assert_eq!(row.status, "sent");
        assert_eq!(row.attempts, 1);
        assert_eq!(row.message_id.as_deref(), Some("<m1@x>"));
        assert_eq!(row.lease_until, None);
        assert_eq!(row.sent_at, Some(iso_ms(f.t() + 10)));
    }
    assert_eq!(f.svc.next_wake_at().await.unwrap(), None);
}

// Ported from mail.test.ts "temporary failures back off 1 min, 5 min, 30 min, 2 h and fail after maxAttempts"
#[tokio::test]
async fn temporary_failures_back_off_and_fail_after_max_attempts() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq_now(&ann, 1).await;
    for attempt in 1..=mail_limits::MAX_ATTEMPTS {
        let jobs = f.claim(5).await;
        assert_eq!(jobs.len(), 1);
        let bad = MailAttemptResult {
            error: Some("connection refused".into()),
            ..Default::default()
        };
        f.svc
            .record_attempt(&jobs[0].batch_id, &bad, Some(f.t()))
            .await
            .unwrap();
        let r = f.row(&d.id).await.unwrap();
        assert_eq!(r.attempts, i64::from(attempt));
        if attempt < mail_limits::MAX_ATTEMPTS {
            let delay = MAIL_RETRY_DELAYS_MS[attempt as usize - 1] as i64;
            assert_eq!(r.status, "pending");
            assert_eq!(r.next_attempt_at, Some(iso_ms(f.t() + delay)));
            assert_eq!(r.error.as_deref(), Some("connection refused"));
            assert!(
                f.svc
                    .claim_due(f.t() + delay - 1, 5, 60_000)
                    .await
                    .unwrap()
                    .is_empty()
            );
            f.add(delay);
        } else {
            assert_eq!(r.status, "failed");
            assert_eq!(r.next_attempt_at, None);
        }
    }
}

// Ported from mail.test.ts "a permanent error fails at once; a failed test mail is not retried"
#[tokio::test]
async fn a_permanent_error_fails_at_once_and_a_failed_test_mail_is_not_retried() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq_now(&ann, 1).await;
    let job = f.claim(5).await.remove(0);
    let perm = MailAttemptResult {
        permanent: true,
        error: Some("550 no such user".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&job.batch_id, &perm, Some(f.t()))
        .await
        .unwrap();
    let r = f.row(&d.id).await.unwrap();
    assert_eq!(
        (r.status.as_str(), r.attempts, r.error.as_deref()),
        ("failed", 1, Some("550 no such user"))
    );

    let tst = f.svc.enqueue_test(&ann).await.unwrap();
    let tj = f.claim(5).await.remove(0);
    let timeout = MailAttemptResult {
        error: Some("timeout".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&tj.batch_id, &timeout, Some(f.t()))
        .await
        .unwrap();
    assert_eq!(f.row(&tst.id).await.unwrap().status, "failed");
}

// Ported from mail.test.ts "an expired lease makes the rows claimable again (recoverExpiredLeases clears it)"
#[tokio::test]
async fn an_expired_lease_makes_the_rows_claimable_again() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq_now(&ann, 1).await;
    let job = f.claim(5).await.remove(0);
    assert!(
        f.svc
            .claim_by_id(&d.id, f.t() + 1000, 60_000)
            .await
            .unwrap()
            .is_none()
    );
    f.add(60_001);
    assert_eq!(f.svc.recover_expired_leases(Some(f.t())).await.unwrap(), 1);
    let r = f.row(&d.id).await.unwrap();
    assert_eq!(
        (r.lease_until, r.batch_id, r.status.as_str(), r.attempts),
        (None, None, "pending", 0)
    );
    let again = f.claim(5).await;
    assert_eq!(again[0].rows[0].id, d.id);
    // A late result of the old batch changes nothing.
    let late = MailAttemptResult {
        ok: true,
        message_id: Some("late".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&job.batch_id, &late, Some(f.t()))
        .await
        .unwrap();
    assert_eq!(f.row(&d.id).await.unwrap().status, "pending");
}

// Ported from mail.test.ts "due rows of a deactivated user fail instead of being sent"
#[tokio::test]
async fn due_rows_of_a_deactivated_user_fail_instead_of_being_sent() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq_now(&ann, 1).await;
    f.deactivate(&ann).await;
    assert!(f.claim(5).await.is_empty());
    let r = f.row(&d.id).await.unwrap();
    assert_eq!(
        (r.status.as_str(), r.error.as_deref()),
        ("failed", Some(USER_DEACTIVATED_ERROR))
    );
}

// Ported from mail.test.ts "prune drops sent / failed rows older than retentionDays, keeps pending ones"
#[tokio::test]
async fn prune_drops_old_sent_and_failed_rows_but_keeps_pending_ones() {
    let f = fx().await;
    let ann = f.ann().await;
    let sent = f.enq_now(&ann, 1).await;
    let job = f.claim(5).await.remove(0);
    let ok = MailAttemptResult {
        ok: true,
        message_id: Some("x".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&job.batch_id, &ok, Some(f.t()))
        .await
        .unwrap();
    let pending = f.enq(&ann, 2).await;
    let keep = i64::from(mail_limits::RETENTION_DAYS) * 86_400_000;
    assert_eq!(f.svc.prune(Some(f.t() + keep - 1)).await.unwrap(), 0);
    assert_eq!(f.svc.prune(Some(f.t() + keep + 1)).await.unwrap(), 1);
    assert!(f.row(&sent.id).await.is_none());
    assert_eq!(f.row(&pending.id).await.unwrap().status, "pending");
}

// --- mail service: status, list, retry

// Ported from mail.test.ts "status counts pending and failed in the last 24 h; never credentials"
#[tokio::test]
async fn status_counts_pending_and_failed_in_the_last_24_h() {
    let f = fx().await;
    let ann = f.ann().await;
    f.enq(&ann, 1).await;
    let failed = f.enq_now(&ann, 2).await;
    let job = f.claim(5).await.remove(0);
    assert_eq!(job.rows[0].id, failed.id);
    f.fail_permanently(&job).await;
    let cfg = MailSmtpSummary {
        from: "AWM <awm@example.com>".into(),
        host: "smtp.example.com".into(),
        port: 587,
        secure: false,
    };
    let st = f.svc.status(Some(&cfg)).await.unwrap();
    assert_eq!(
        serde_json::to_value(&st).unwrap(),
        json!({"enabled": true, "from": "AWM <awm@example.com>", "host": "smtp.example.com", "port": 587,
               "secure": false, "pending": 1, "failedLast24h": 1})
    );
    let off = f.svc.status(None).await.unwrap();
    assert_eq!(
        (off.enabled, off.from, off.host, off.port, off.pending),
        (false, None, None, None, 1)
    );
    f.add(86_400_001);
    assert_eq!(f.svc.status(None).await.unwrap().failed_last24h, 0);
}

// Ported from mail.test.ts "lists newest first with status filter and before-cursor pages"
#[tokio::test]
async fn lists_newest_first_with_status_filter_and_before_cursor_pages() {
    let f = fx().await;
    let ann = f.ann().await;
    let mut all = Vec::new();
    for i in 0..5 {
        all.push(f.enq(&ann, i).await.id);
        f.add(1000);
    }
    let p1 = f.svc.list(&lim(2)).await.unwrap();
    assert_eq!(
        p1.deliveries
            .iter()
            .map(|d| d.id.clone())
            .collect::<Vec<_>>(),
        vec![all[4].clone(), all[3].clone()]
    );
    assert_eq!(p1.next_before, Some(all[3].clone()));
    let mut q = lim(2);
    q.before = p1.next_before;
    let p2 = f.svc.list(&q).await.unwrap();
    assert_eq!(
        p2.deliveries
            .iter()
            .map(|d| d.id.clone())
            .collect::<Vec<_>>(),
        vec![all[2].clone(), all[1].clone()]
    );
    q.before = p2.next_before;
    let p3 = f.svc.list(&q).await.unwrap();
    assert_eq!(p3.next_before, None);
    assert_eq!(
        p3.deliveries
            .iter()
            .map(|d| d.id.clone())
            .collect::<Vec<_>>(),
        vec![all[0].clone()]
    );
    let mut sent = lim(50);
    sent.status = Some(MailDeliveryStatus::Sent);
    assert!(f.svc.list(&sent).await.unwrap().deliveries.is_empty());
    q.before = Some("nope".into());
    assert!(matches!(
        f.svc.list(&q).await,
        Err(AwmError::InvalidInput(_))
    ));
}

// Ported from mail.test.ts "retry: failed only (409 otherwise, 404 unknown), fresh attempts, current address, wakes the dispatcher"
#[tokio::test]
async fn retry_failed_only_with_fresh_attempts_and_current_address() {
    let f = fx().await;
    let ann = f.ann().await;
    let d = f.enq_now(&ann, 1).await;
    assert!(matches!(
        f.svc.retry(&d.id).await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        f.svc.retry("nope").await,
        Err(AwmError::NotFound(_))
    ));
    let job = f.claim(5).await.remove(0);
    f.fail_permanently(&job).await;
    f.sql(&format!(
        "UPDATE users SET email = 'ann@fixed.example.com' WHERE id = '{ann}'"
    ))
    .await;
    let kicked = kicks(&f);
    let r = f.svc.retry(&d.id).await.unwrap();
    assert_eq!(r.status, MailDeliveryStatus::Pending);
    assert_eq!(
        (r.attempts, r.error, r.to_email.as_str()),
        (0, None, "ann@fixed.example.com")
    );
    assert_eq!(*kicked.lock().unwrap(), 1);
    assert_eq!(f.claim(5).await.len(), 1);
    assert_eq!(f.svc.get(&d.id).await.unwrap().id, d.id);
    assert!(matches!(
        f.svc.get("nope").await,
        Err(AwmError::NotFound(_))
    ));
}

// --- mail service: enqueueMessage (pre-rendered mail to any address)

// Ported from mail.test.ts "queues a message to a non-user due at once, normalising address and subject; payload as given"
#[tokio::test]
async fn queues_a_message_to_a_non_user_normalising_address_and_subject() {
    let f = fx().await;
    let d = f
        .svc
        .enqueue_message(&msg(|m| {
            m.to = "  Guest@Example.COM ".into();
            m.subject = "  You are\n invited  ".into();
            m.project_id = Some("p1".into());
        }))
        .await
        .unwrap();
    assert_eq!((d.user_id.clone(), d.user_name.clone()), (None, None));
    assert_eq!(d.to_email, "guest@example.com");
    assert_eq!(d.kind, MailKind::Message);
    assert_eq!(d.project_id.as_deref(), Some("p1"));
    assert_eq!(d.subject, "You are invited");
    assert_eq!((d.status, d.attempts), (MailDeliveryStatus::Pending, 0));
    let r = f.row(&d.id).await.unwrap();
    assert_eq!(r.user_id, None);
    assert_eq!(r.send_after, iso_ms(t0()));
    assert_eq!(r.next_attempt_at, Some(iso_ms(t0())));
    // Key order of the stored payload is subject, text, html.
    assert_eq!(
        r.payload,
        r#"{"subject":"You are invited","text":"Join: https://awm.example.com/invite/x","html":"<p>Join</p>"}"#
    );
    let long = f
        .svc
        .enqueue_message(&msg(|m| m.subject = "x".repeat(300)))
        .await
        .unwrap();
    assert_eq!(long.subject.len(), 200);
    let g = f.svc.get(&d.id).await.unwrap();
    assert_eq!((g.user_id, g.user_name), (None, None));
    let names: Vec<_> = f
        .svc
        .list(&lim(50))
        .await
        .unwrap()
        .deliveries
        .into_iter()
        .map(|x| x.user_name)
        .collect();
    assert_eq!(names, vec![None, None]);
}

// Ported from mail.test.ts "InvalidInputError for a bad address or an empty subject, NotFoundError for an unknown user; a known user is named"
#[tokio::test]
async fn message_rejects_bad_address_empty_subject_and_unknown_user() {
    let f = fx().await;
    for m in [
        msg(|m| m.to = "not-an-address".into()),
        msg(|m| m.to = String::new()),
        msg(|m| m.subject = " \n ".into()),
    ] {
        assert!(matches!(
            f.svc.enqueue_message(&m).await,
            Err(AwmError::InvalidInput(_))
        ));
    }
    match f
        .svc
        .enqueue_message(&msg(|m| m.to = "not-an-address".into()))
        .await
    {
        Err(e) => assert_eq!(e.to_string(), "Invalid email address: not-an-address"),
        Ok(_) => panic!("accepted"),
    }
    assert!(matches!(
        f.svc
            .enqueue_message(&msg(|m| m.user_id = Some("nope".into())))
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert!(f.svc.list(&lim(50)).await.unwrap().deliveries.is_empty());
    let ann = f.ann().await;
    let d = f
        .svc
        .enqueue_message(&msg(|m| {
            m.user_id = Some(ann.clone());
            m.to = "other@example.com".into();
        }))
        .await
        .unwrap();
    assert_eq!(d.user_id.as_deref(), Some(ann.as_str()));
    assert_eq!(d.user_name.as_deref(), Some("Ann"));
    assert_eq!(d.to_email, "other@example.com");
}

// Ported from mail.test.ts "is only an insert inside a producer transaction (rolled back with it); wakes the dispatcher once queued"
#[tokio::test]
async fn message_is_only_an_insert_in_a_producer_transaction_and_wakes_once_queued() {
    let f = fx().await;
    let kicked = kicks(&f);
    let (svc, input) = (f.svc.clone(), msg(|_| {}));
    let r: Result<(), AwmError> = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                svc.enqueue_message_in(tx, &input).await?;
                Err(AwmError::Internal("rollback".into()))
            })
        })
        .await;
    assert!(r.is_err());
    assert!(f.svc.list(&lim(50)).await.unwrap().deliveries.is_empty());
    assert_eq!(*kicked.lock().unwrap(), 0);
    f.svc.enqueue_message(&msg(|_| {})).await.unwrap();
    assert_eq!(*kicked.lock().unwrap(), 1);
}

// Ported from mail.test.ts "is always a mail of its own (never merged), claimed without a user; a deactivated user only fails rows that name it"
#[tokio::test]
async fn a_message_is_always_a_mail_of_its_own() {
    let f = fx().await;
    let m1 = f.svc.enqueue_message(&msg(|_| {})).await.unwrap();
    let m2 = f.svc.enqueue_message(&msg(|_| {})).await.unwrap();
    let ann = f.ann().await;
    let m3 = f
        .svc
        .enqueue_message(&msg(|m| m.user_id = Some(ann.clone())))
        .await
        .unwrap();
    f.deactivate(&ann).await;
    let jobs = f.claim(10).await;
    let got: Vec<_> = jobs
        .iter()
        .map(|j| (j.user_id.clone(), j.kind, j.to_email.clone(), ids(j)))
        .collect();
    assert_eq!(
        got,
        vec![
            (
                None,
                MailKind::Message,
                "guest@example.com".to_string(),
                vec![m1.id.clone()]
            ),
            (
                None,
                MailKind::Message,
                "guest@example.com".to_string(),
                vec![m2.id.clone()]
            ),
        ]
    );
    let r3 = f.row(&m3.id).await.unwrap();
    assert_eq!(
        (r3.status.as_str(), r3.error.as_deref()),
        ("failed", Some(USER_DEACTIVATED_ERROR))
    );
    let ok = MailAttemptResult {
        ok: true,
        message_id: Some("<x@test>".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&jobs[0].batch_id, &ok, Some(f.t()))
        .await
        .unwrap();
    let g = f.svc.get(&m1.id).await.unwrap();
    assert_eq!((g.status, g.user_name), (MailDeliveryStatus::Sent, None));
    // Retried like every row (not tried once like a test mail).
    let bad = MailAttemptResult {
        error: Some("timeout".into()),
        ..Default::default()
    };
    f.svc
        .record_attempt(&jobs[1].batch_id, &bad, Some(f.t()))
        .await
        .unwrap();
    let r2 = f.row(&m2.id).await.unwrap();
    assert_eq!((r2.status.as_str(), r2.attempts), ("pending", 1));
}

// Ported from mail.test.ts "retry keeps the address (also when the message names a user); 409 for a deactivated user"
#[tokio::test]
async fn retry_keeps_the_address_of_a_message() {
    let f = fx().await;
    let m = f.svc.enqueue_message(&msg(|_| {})).await.unwrap();
    let ann = f.ann().await;
    let mine = f
        .svc
        .enqueue_message(&msg(|m| {
            m.user_id = Some(ann.clone());
            m.to = "invitee@example.com".into();
        }))
        .await
        .unwrap();
    for job in f.claim(5).await {
        f.fail_permanently(&job).await;
    }
    let r = f.svc.retry(&m.id).await.unwrap();
    assert_eq!(
        (
            r.status,
            r.attempts,
            r.error,
            r.to_email.as_str(),
            r.user_name
        ),
        (
            MailDeliveryStatus::Pending,
            0,
            None,
            "guest@example.com",
            None
        )
    );
    let r = f.svc.retry(&mine.id).await.unwrap();
    assert_eq!(
        (r.status, r.to_email.as_str(), r.user_name.as_deref()),
        (
            MailDeliveryStatus::Pending,
            "invitee@example.com",
            Some("Ann")
        )
    );
    for job in f.claim(5).await {
        f.fail_permanently(&job).await;
    }
    f.deactivate(&ann).await;
    assert!(matches!(
        f.svc.retry(&mine.id).await,
        Err(AwmError::Conflict(_))
    ));
}
