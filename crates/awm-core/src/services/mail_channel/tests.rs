//! Ported from `mail-channel.test.ts` (the adapter cases; the Node mock of `enqueueNotification` is replaced by
//! reading the outbox row) and from `notifications.test.ts` "notification router: email channel" "with mail on".

use super::*;
use crate::events::EventBus;
use crate::services::container::Services;
use crate::services::mail::{MailService, MailServiceConfig};
use crate::services::notifications::{NotificationActor, NotificationsService};
use awm_db::Db;
use awm_shared::helpers::notify::NotificationReason;
use serde_json::{Value, json};

struct Fx {
    ctx: crate::services::context::ServiceContext,
    s: Arc<Services>,
    adapter: MailChannel,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = crate::services::context::ServiceContext::new(db, EventBus::new());
    let s = Services::new(ctx.clone())
        .with_config(MailServiceConfig {
            now: None,
            enabled: true,
        })
        .start();
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bot', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't')",
        "INSERT INTO users (id, name, token_hash, role, created_at, email) VALUES ('u1', 'Ola', 'h1', 'member', 't', 'ola@example.com'), ('bo', 'Bo', 'h2', 'member', 't', NULL)",
    ] {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(ctx.db.pool())
            .await
            .unwrap();
    }
    Fx {
        adapter: MailChannel(s.get::<MailService>()),
        s,
        ctx,
    }
}

fn recipient(reason: NotificationReason) -> Recipient {
    Recipient {
        user_id: "u1".into(),
        user_name: "Ola".into(),
        reason,
        channels: vec![NotificationChannel::InApp, NotificationChannel::Email],
    }
}

fn event(kind: NotifyKind, project: &str, actor: NotificationActor) -> NotificationEvent {
    NotificationEvent {
        kind,
        project_id: project.into(),
        task_id: Some("t1".into()),
        subtask_id: None,
        activity_id: None,
        actor,
        direct_user_ids: Vec::new(),
        title: "Blocked: Fix login".into(),
        body: "waiting for the DBA".into(),
        url: "/projects/p1/tasks/t1".into(),
        tag: "awm-x".into(),
        status: None,
    }
}

fn bot() -> NotificationActor {
    NotificationActor {
        agent_id: Some("a1".into()),
        agent_name: Some("bot".into()),
        user_id: None,
        user_name: None,
    }
}

impl Fx {
    async fn deliver(&self, r: Recipient, e: NotificationEvent) {
        let mail = self.s.get::<MailService>();
        let adapter = MailChannel(mail);
        self.ctx
            .mutate(|tx| Box::pin(async move { adapter.deliver(tx, &r, &e, None).await }))
            .await
            .unwrap();
    }

    /// `(user_id, to_email, kind, project_id, payload, send_after, created_at)` in insertion order.
    #[allow(clippy::type_complexity)]
    async fn rows(
        &self,
    ) -> Vec<(
        String,
        String,
        String,
        Option<String>,
        Value,
        String,
        String,
    )> {
        #[allow(clippy::type_complexity)]
        let r: Vec<(String, String, String, Option<String>, String, String, String)> =
            awm_db::query_as(
                "SELECT user_id, to_email, kind, project_id, payload, send_after, created_at FROM mail_deliveries ORDER BY rowid",
            )
            .fetch_all(self.ctx.db.pool())
            .await
            .unwrap();
        r.into_iter()
            .map(|(u, e, k, p, pl, s, c)| (u, e, k, p, serde_json::from_str(&pl).unwrap(), s, c))
            .collect()
    }
}

// Ported from mail-channel.test.ts "is the email channel and queues the notification item, batched for ordinary kinds"
#[tokio::test]
async fn is_the_email_channel_and_queues_the_item_batched_for_ordinary_kinds() {
    let f = fx().await;
    assert_eq!(f.adapter.channel(), NotificationChannel::Email);
    f.deliver(
        recipient(NotificationReason::Watching),
        event(NotifyKind::Blocked, "p1", bot()),
    )
    .await;
    let rows = f.rows().await;
    assert_eq!(rows.len(), 1);
    let (user, to, kind, project, payload, send_after, created) = &rows[0];
    assert_eq!(
        (
            user.as_str(),
            to.as_str(),
            kind.as_str(),
            project.as_deref()
        ),
        ("u1", "ola@example.com", "notification", Some("p1"))
    );
    assert_eq!(
        *payload,
        json!({
            "title": "Blocked: Fix login", "body": "waiting for the DBA", "url": "/projects/p1/tasks/t1",
            "kind": "blocked", "reason": "watching", "projectName": "demo", "actorName": "bot"
        })
    );
    // immediate: false
    assert_ne!(send_after, created);
}

// Ported from mail-channel.test.ts "needsInput (and mentioned) are immediate; the user is the actor without an agent; unknown project = null"
#[tokio::test]
async fn needs_input_is_immediate_the_user_is_the_actor_and_an_unknown_project_is_null() {
    let f = fx().await;
    assert_eq!(
        IMMEDIATE_MAIL_KINDS
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>(),
        ["mentioned", "needsInput"].into()
    );
    let actor = NotificationActor {
        agent_id: None,
        agent_name: None,
        user_id: Some("u2".into()),
        user_name: Some("Bo".into()),
    };
    f.deliver(
        recipient(NotificationReason::Direct),
        event(NotifyKind::NeedsInput, "p2", actor),
    )
    .await;
    let rows = f.rows().await;
    assert_eq!(rows.len(), 1);
    let (_, _, _, project, payload, send_after, created) = &rows[0];
    assert_eq!(project.as_deref(), Some("p2"));
    assert_eq!(payload["kind"], "needsInput");
    assert_eq!(payload["reason"], "direct");
    assert_eq!(payload["projectName"], Value::Null);
    assert_eq!(payload["actorName"], "Bo");
    assert_eq!(send_after, created);
}

// Ported from mail-channel.test.ts "never mails the projectDigest pseudo-kind (the digest queues its own mail)"
#[tokio::test]
async fn never_mails_the_project_digest_pseudo_kind() {
    let f = fx().await;
    let mut e = event(NotifyKind::ProjectDigest, "p1", bot());
    e.task_id = None;
    f.deliver(recipient(NotificationReason::Watching), e).await;
    assert!(f.rows().await.is_empty());
}

// Ported from notifications.test.ts "with mail on: one row per recipient with an address (batched, needsInput immediate), others skipped"
#[tokio::test]
async fn with_mail_on_one_row_per_recipient_with_an_address() {
    let f = fx().await;
    let n = f.s.get::<NotificationsService>();
    // The eager `email` channel is registered because `MailServiceConfig::enabled` is on.
    let again = n.register_channel(Arc::new(MailChannel(f.s.get::<MailService>())));
    assert!(again.err().unwrap().contains("already registered"));
    for u in ["u1", "bo"] {
        let s = serde_json::from_value(json!({"kinds": {
            "blocked": {"channels": ["email"], "scope": "all"},
            "needsInput": {"channels": ["inApp", "email"], "scope": "all"}
        }}))
        .unwrap();
        n.set_global(u, &s).await.unwrap();
    }
    let notify = |e: NotificationEvent| {
        let n = n.clone();
        let ctx = f.ctx.clone();
        async move {
            ctx.mutate(|tx| Box::pin(async move { Ok(n.notify(tx, &e).await) }))
                .await
                .unwrap()
        }
    };
    let mut blocked = event(NotifyKind::Blocked, "p1", bot());
    blocked.body = "b".into();
    blocked.url = "/x".into();
    notify(blocked).await;
    let mut ask = event(NotifyKind::NeedsInput, "p1", bot());
    ask.title = "Question".into();
    notify(ask).await;
    let rows = f.rows().await;
    // Bo has no address: skipped silently.
    assert_eq!(
        rows.iter()
            .map(|r| (r.0.as_str(), r.1.as_str(), r.2.as_str(), r.3.as_deref()))
            .collect::<Vec<_>>(),
        vec![("u1", "ola@example.com", "notification", Some("p1")); 2]
    );
    assert_eq!(rows[0].4["title"], "Blocked: Fix login");
    assert_eq!(rows[0].4["body"], "b");
    assert_eq!(rows[0].4["url"], "/x");
    assert_eq!(rows[0].4["kind"], "blocked");
    assert_eq!(rows[0].4["reason"], "subscribed");
    assert_eq!(rows[0].4["projectName"], "demo");
    assert_eq!(rows[0].4["actorName"], "bot");
    let ms = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .timestamp_millis()
    };
    assert_eq!(
        ms(&rows[0].5) - ms(&rows[0].6),
        awm_shared::model_d::mail_limits::BATCH_WINDOW_MS as i64
    );
    assert_eq!(rows[1].5, rows[1].6);
    // Email only for blocked: no in-app row; needsInput goes in-app too.
    let feed = n
        .feed("u1", &Default::default())
        .await
        .unwrap()
        .notifications;
    assert_eq!(
        feed.iter().map(|x| x.kind).collect::<Vec<_>>(),
        vec![NotifyKind::NeedsInput]
    );
}
