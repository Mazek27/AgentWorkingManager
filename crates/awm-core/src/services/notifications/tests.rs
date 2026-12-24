//! Ported from `notifications.test.ts`. The parent rows (project, agent, task, users) are plain `INSERT`s; the
//! producers (tasks, questions, comments, access, webhooks) are the ported services. The `email channel` case
//! "with mail on" is ported in `mail_channel/tests.rs`; only the "mail is off" one needs no channel and lives here. `watchers.test.ts` is ported in `watchers/tests.rs`.

use super::*;
use crate::events::EventBus;
use crate::services::container::Services;
use crate::services::context::Actor;
use crate::services::request_user::run_as_user;
use awm_db::Db;
use awm_shared::model_d::UserRole;
use std::sync::atomic::{AtomicBool, Ordering};

fn j_settings(v: Value) -> NotificationSettings {
    serde_json::from_value(v).unwrap()
}

macro_rules! j {
    ($v:expr) => {
        serde_json::from_value($v).unwrap()
    };
}

struct Fx {
    ctx: ServiceContext,
    s: Arc<Services>,
    svc: Arc<NotificationsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

fn user(id: &str, name: &str) -> Option<RequestUser> {
    Some(RequestUser {
        id: id.into(),
        name: name.into(),
        role: UserRole::Member,
        project_scope: None,
    })
}
fn ola() -> Option<RequestUser> {
    user("ola", "Ola")
}
fn bo() -> Option<RequestUser> {
    user("bo", "Bo")
}

fn bot() -> Actor {
    Actor::agent("a1")
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let s = Services::new(ctx.clone()).start();
    let f = Fx {
        svc: s.get::<NotificationsService>(),
        s,
        ctx,
        events,
    };
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bot', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't')",
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('ola', 'Ola', 'h1', 'member', 't'), ('bo', 'Bo', 'h2', 'member', 't'), ('eve', 'Eve', 'h3', 'member', 't')",
    ] {
        f.sql(sql).await;
    }
    f
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn int(&self, q: &str) -> i64 {
        awm_db::query_scalar::<_, i64>(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn watch(&self, who: Option<RequestUser>, task: &str) {
        let w = self.s.get::<WatchersService>();
        let task = task.to_string();
        run_as_user(who, async move { w.watch(&task).await.unwrap() }).await;
    }

    async fn status(&self, task: &str, status: &str, actor: &Actor) {
        let t = self.s.get::<crate::services::tasks::TasksService>();
        t.update(task, j!(json!({ "status": status })), actor)
            .await
            .unwrap();
    }

    async fn feed(&self, user: &str) -> Vec<InAppNotification> {
        self.svc
            .feed(user, &FeedQuery::default())
            .await
            .unwrap()
            .notifications
    }

    async fn kinds(&self, user: &str) -> Vec<NotifyKind> {
        self.feed(user).await.iter().map(|n| n.kind).collect()
    }

    async fn resolve(&self, e: &NotificationEvent) -> Vec<Recipient> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        self.svc.resolve(&mut c, e).await.unwrap()
    }

    async fn notify(&self, e: &NotificationEvent) -> Vec<Recipient> {
        let (svc, e) = (self.svc.clone(), e.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { Ok(svc.notify(tx, &e).await) }))
            .await
            .unwrap()
    }

    async fn set_global(&self, user: &str, settings: Value) -> MyNotificationSettings {
        self.svc.set_global(user, &j!(settings)).await.unwrap()
    }

    async fn ids(&self, e: &NotificationEvent) -> Vec<String> {
        let mut v: Vec<String> = self
            .resolve(e)
            .await
            .into_iter()
            .map(|r| r.user_id)
            .collect();
        v.sort();
        v
    }

    fn changed_events(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::NotificationChanged)
            .cloned()
            .collect()
    }
}

fn changed_ev(user: &str) -> ServerEvent {
    changed("p1", user)
}

fn event(task: Option<&str>) -> NotificationEvent {
    NotificationEvent {
        kind: NotifyKind::Blocked,
        project_id: "p1".into(),
        task_id: task.map(str::to_string),
        subtask_id: None,
        activity_id: None,
        actor: NotificationActor {
            agent_name: Some("bot".into()),
            ..Default::default()
        },
        direct_user_ids: Vec::new(),
        title: "t".into(),
        body: "b".into(),
        url: "/x".into(),
        tag: "awm-x".into(),
        status: None,
    }
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

// --- notification router: resolution

// Ported from notifications.test.ts "an agent status change notifies the watcher (in-app row + notification.changed after commit), not others"
#[tokio::test]
async fn agent_status_change_notifies_the_watcher_not_others() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    f.events.lock().unwrap().clear();
    f.status("t1", "in_progress", &bot()).await;
    let feed = f.feed("ola").await;
    assert_eq!(feed.len(), 1);
    let n = &feed[0];
    assert_eq!(n.kind, NotifyKind::StatusChanged);
    assert_eq!(n.reason, NotificationReason::Watching);
    assert_eq!(n.task_id.as_deref(), Some("t1"));
    assert_eq!(n.actor_name.as_deref(), Some("bot"));
    assert_eq!(n.read_at, None);
    assert_eq!(n.url, "/projects/p1/tasks/t1");
    assert!(f.kinds("bo").await.is_empty());
    let ev = f.changed_events();
    assert!(ev.contains(&changed_ev("ola")));
    assert!(!ev.iter().any(|e| e.user_id.as_deref() == Some("bo")));
}

#[tokio::test]
async fn a_burst_of_questions_from_one_agent_notifies_once() {
    let f = fx().await;
    let q = f.s.get::<crate::services::questions::QuestionsService>();
    for text in ["first?", "second?", "third?"] {
        q.ask("t1", j!(json!({ "question": text })), &bot())
            .await
            .unwrap();
    }
    let feed = f.feed("ola").await;
    assert_eq!(feed.len(), 1);
    assert!(feed[0].body.contains("first?"));
    // None of them is lost: all three are open questions.
    f.sql("UPDATE questions SET created_at = '2000-01-01T00:00:00.000Z'")
        .await;
    assert_eq!(f.kinds("ola").await.len(), 1);
    // After the window the next one notifies again.
    let late = q
        .ask("t1", j!(json!({"question": "fourth?"})), &bot())
        .await
        .unwrap();
    assert!(!late.duplicate);
    assert_eq!(f.kinds("ola").await.len(), 2);
}

// Ported from notifications.test.ts "kinds with scope all reach every user (subscribed); a direct question reaches its user; the acting user is skipped"
#[tokio::test]
async fn scope_all_subscribed_direct_question_and_the_actor_is_skipped() {
    let f = fx().await;
    let q = f.s.get::<crate::services::questions::QuestionsService>();
    // needsInput defaults to all tasks.
    q.ask("t1", j!(json!({"question": "A or B?"})), &bot())
        .await
        .unwrap();
    for u in ["ola", "bo"] {
        let feed = f.feed(u).await;
        assert_eq!(feed.len(), 1);
        assert_eq!(
            (feed[0].kind, feed[0].reason),
            (NotifyKind::NeedsInput, NotificationReason::Subscribed)
        );
    }

    // Bo narrows needsInput to watched tasks; a question addressed to him still reaches him (direct).
    f.set_global(
        "bo",
        json!({"kinds": {"needsInput": {"channels": ["inApp"], "scope": "watched"}}}),
    )
    .await;
    q.ask("t1", j!(json!({"question": "C?", "toUser": "Bo"})), &bot())
        .await
        .unwrap();
    let first = &f.feed("bo").await[0];
    assert_eq!(
        (first.kind, first.reason),
        (NotifyKind::NeedsInput, NotificationReason::Direct)
    );

    // A user's own change in the UI does not notify them, but notifies the other watchers.
    f.watch(ola(), "t1").await;
    f.watch(bo(), "t1").await;
    let t = f.s.get::<crate::services::tasks::TasksService>();
    run_as_user(ola(), async {
        t.update("t1", j!(json!({"status": "blocked"})), &Actor::default())
            .await
            .unwrap()
    })
    .await;
    assert!(!f.kinds("ola").await.contains(&NotifyKind::Blocked));
    let first = &f.feed("bo").await[0];
    assert_eq!(
        (first.kind, first.reason, first.actor_name.as_deref()),
        (
            NotifyKind::Blocked,
            NotificationReason::Watching,
            Some("Ola")
        )
    );
    let mut e = event(Some("t1"));
    e.actor = NotificationActor {
        user_id: Some("bo".into()),
        user_name: Some("Bo".into()),
        ..Default::default()
    };
    let r = f.resolve(&e).await;
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].user_id, "ola");
}

// Ported from notifications.test.ts "override replaces global per kind; muted projects, deactivated users, no channels and trashed tasks drop out"
#[tokio::test]
async fn override_replaces_global_and_muted_deactivated_trashed_drop_out() {
    let f = fx().await;
    f.sql("UPDATE users SET deactivated_at = 't' WHERE id = 'eve'")
        .await;
    f.watch(ola(), "t1").await;
    f.watch(bo(), "t1").await;
    let e = event(Some("t1"));
    assert_eq!(f.ids(&e).await, vec!["bo".to_string(), "ola".to_string()]);

    f.set_global("ola", json!({"kinds": {"blocked": {"channels": []}}}))
        .await;
    assert_eq!(f.ids(&e).await, vec!["bo".to_string()]);
    f.svc
        .set_project_override(
            "ola",
            "p1",
            &j!(json!({"kinds": {"blocked": {"channels": ["push"]}}, "muted": false})),
        )
        .await
        .unwrap();
    let r = f.resolve(&e).await;
    assert_eq!(
        r.iter().find(|r| r.user_id == "ola").unwrap().channels,
        vec![NotificationChannel::Push]
    );
    f.svc
        .set_project_override("ola", "p1", &j!(json!({"kinds": {}, "muted": true})))
        .await
        .unwrap();
    assert_eq!(f.ids(&e).await, vec!["bo".to_string()]);
    f.svc.delete_project_override("ola", "p1").await.unwrap();
    assert_eq!(f.ids(&e).await, vec!["bo".to_string()]); // global (no channels) applies again

    f.sql("UPDATE users SET deactivated_at = 't' WHERE id = 'bo'")
        .await;
    assert!(f.ids(&e).await.is_empty());
    f.sql("UPDATE users SET deactivated_at = NULL WHERE id = 'bo'")
        .await;
    f.s.get::<crate::services::tasks::TasksService>()
        .delete("t1", &bot())
        .await
        .unwrap();
    assert!(f.ids(&e).await.is_empty());
}

// Ported from notifications.test.ts "users who cannot see a restricted project are not notified (project access)"
#[tokio::test]
async fn users_who_cannot_see_a_restricted_project_are_not_notified() {
    let f = fx().await;
    let access = f.s.get::<AccessService>();
    access
        .add_member("p1", "ola", j!(json!("owner")), &Actor::default())
        .await
        .unwrap();
    access
        .set_visibility("p1", j!(json!("restricted")), &Actor::default())
        .await
        .unwrap();
    f.s.get::<crate::services::questions::QuestionsService>()
        .ask("t1", j!(json!({"question": "A or B?"})), &bot())
        .await
        .unwrap();
    assert_eq!(f.kinds("ola").await, vec![NotifyKind::NeedsInput]);
    assert!(f.kinds("bo").await.is_empty());
}

// Ported from notifications.test.ts "a stored unknown kind or channel is ignored (lenient read)"
#[tokio::test]
async fn a_stored_unknown_kind_or_channel_is_ignored() {
    let f = fx().await;
    f.sql("UPDATE users SET deactivated_at = 't' WHERE id IN ('bo', 'eve')")
        .await;
    f.watch(ola(), "t1").await;
    f.sql(
        r#"INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES ('ola', '*', '{"kinds":{"future":{"channels":["inApp"]},"blocked":{"channels":["sms","push"]}}}', 'x')"#,
    )
    .await;
    let r = f.resolve(&event(Some("t1"))).await;
    assert_eq!(r.len(), 1);
    assert_eq!(
        (r[0].user_id.as_str(), r[0].channels.clone()),
        ("ola", vec![NotificationChannel::Push])
    );
    assert_eq!(
        f.svc.get_settings("ola").await.unwrap().global,
        j_settings(json!({"kinds": {"blocked": {"channels": ["push"]}}}))
    );
}

// Ported from notifications.test.ts "projectDigest: nobody by default, only the email channel of opted-in users (stored other channels dropped)"
#[tokio::test]
async fn project_digest_only_the_email_channel_of_opted_in_users() {
    let f = fx().await;
    let mut digest = event(None);
    digest.kind = NotifyKind::ProjectDigest;
    assert!(f.resolve(&digest).await.is_empty());
    f.sql(
        r#"INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES ('ola', '*', '{"kinds":{"projectDigest":{"channels":["inApp","email","push"]}}}', 'x')"#,
    )
    .await;
    f.sql(
        r#"INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES ('bo', '*', '{"kinds":{"projectDigest":{"channels":["inApp"]}}}', 'x')"#,
    )
    .await;
    assert_eq!(
        f.resolve(&digest).await,
        vec![Recipient {
            user_id: "ola".into(),
            user_name: "Ola".into(),
            reason: NotificationReason::Subscribed,
            channels: vec![NotificationChannel::Email],
        }]
    );
    assert_eq!(
        f.svc.get_settings("ola").await.unwrap().global,
        j_settings(json!({"kinds": {"projectDigest": {"channels": ["email"]}}}))
    );
}

// --- notification router: mentions

// Ported from notifications.test.ts "a mention notifies only the mentioned users (direct), not watchers, all-scope subscribers or the author"
#[tokio::test]
async fn a_mention_notifies_only_the_mentioned_users() {
    let f = fx().await;
    f.watch(bo(), "t1").await;
    f.set_global(
        "eve",
        json!({"kinds": {"mentioned": {"channels": ["inApp"], "scope": "all"}}}),
    )
    .await;
    let comments = f.s.get::<crate::services::comments::CommentsService>();
    let added = run_as_user(ola(), async {
        comments
            .add(
                "t1",
                &j!(json!({"body": "ping @Eve please look"})),
                &Actor::default(),
            )
            .await
            .unwrap()
    })
    .await;
    let feed = f.feed("eve").await;
    assert_eq!(feed.len(), 1);
    assert_eq!(
        (feed[0].kind, feed[0].reason, feed[0].task_id.as_deref()),
        (
            NotifyKind::Mentioned,
            NotificationReason::Direct,
            Some("t1")
        )
    );
    assert_eq!(feed[0].actor_name.as_deref(), Some("Ola"));
    assert_eq!(
        feed[0].url,
        format!("/projects/p1/tasks/t1#comment-{}", added.comment.id)
    );
    assert!(feed[0].body.contains("Ola: "));
    assert!(!f.kinds("bo").await.contains(&NotifyKind::Mentioned));
    assert!(!f.kinds("ola").await.contains(&NotifyKind::Mentioned));
    // Channels: the defaults are inApp + push.
    let mut e = event(Some("t1"));
    e.kind = NotifyKind::Mentioned;
    e.direct_user_ids = vec!["bo".into()];
    let r = f.resolve(&e).await;
    assert_eq!(r.len(), 1);
    assert_eq!(
        (r[0].user_id.as_str(), r[0].reason, r[0].channels.clone()),
        (
            "bo",
            NotificationReason::Direct,
            vec![NotificationChannel::InApp, NotificationChannel::Push]
        )
    );
    e.direct_user_ids = Vec::new();
    assert!(f.resolve(&e).await.is_empty());
}

// Ported from notifications.test.ts "the feed filters by kind while unreadCount stays global"
#[tokio::test]
async fn the_feed_filters_by_kind_while_unread_count_stays_global() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    f.notify(&event(Some("t1"))).await;
    let mut m = event(Some("t1"));
    m.kind = NotifyKind::Mentioned;
    m.direct_user_ids = vec!["ola".into()];
    m.title = "m".into();
    f.notify(&m).await;
    let feed = f
        .svc
        .feed(
            "ola",
            &FeedQuery {
                kind: Some(NotifyKind::Mentioned),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let titles: Vec<_> = feed
        .notifications
        .iter()
        .map(|n| n.title.as_str())
        .collect();
    assert_eq!(titles, vec!["m"]);
    assert_eq!(feed.unread_count, 2);
}

// --- notification router: delivery

struct Probe {
    channel: NotificationChannel,
    sent: Arc<Mutex<Vec<String>>>,
    fail: Arc<AtomicBool>,
}

impl NotificationChannelAdapter for Probe {
    fn channel(&self) -> NotificationChannel {
        self.channel
    }
    fn deliver<'a>(
        &'a self,
        _tx: &'a mut Tx<ServerEvent>,
        r: &'a Recipient,
        e: &'a NotificationEvent,
        id: Option<&'a str>,
    ) -> BoxFut<'a, Result<(), AwmError>> {
        Box::pin(async move {
            self.sent.lock().unwrap().push(format!(
                "push:{}:{}:{}",
                r.user_id,
                e.kind.as_str(),
                if id.is_some() { "row" } else { "none" }
            ));
            if self.fail.load(Ordering::SeqCst) {
                return Err(AwmError::Internal("boom".into()));
            }
            Ok(())
        })
    }
}

// Ported from notifications.test.ts "calls the adapters of the recipient channels; a failing adapter is isolated; afterCommit work is dropped on rollback"
#[tokio::test]
async fn adapters_are_called_a_failing_one_is_isolated_and_a_rollback_drops_the_row() {
    let f = fx().await;
    f.sql("UPDATE users SET deactivated_at = 't' WHERE id IN ('bo', 'eve')")
        .await;
    f.watch(ola(), "t1").await;
    f.set_global(
        "ola",
        json!({"kinds": {"blocked": {"channels": ["inApp", "push"]}}}),
    )
    .await;
    let sent = Arc::new(Mutex::new(Vec::new()));
    let fail = Arc::new(AtomicBool::new(false));
    let probe = |channel| {
        Arc::new(Probe {
            channel,
            sent: sent.clone(),
            fail: fail.clone(),
        })
    };
    let unregister = f
        .svc
        .register_channel(probe(NotificationChannel::Push))
        .unwrap();
    for (channel, text) in [
        (NotificationChannel::Push, "already registered"),
        (NotificationChannel::Webhook, "already registered"),
        (NotificationChannel::InApp, "built in"),
    ] {
        let err = f.svc.register_channel(probe(channel)).err().unwrap();
        assert!(err.contains(text), "{err}");
    }

    let recipients = f.notify(&event(Some("t1"))).await;
    assert_eq!(recipients.len(), 1);
    assert_eq!(
        (recipients[0].user_id.as_str(), recipients[0].reason),
        ("ola", NotificationReason::Watching)
    );
    assert_eq!(*sent.lock().unwrap(), vec!["push:ola:blocked:row"]);
    assert_eq!(f.feed("ola").await.len(), 1);

    // A failing adapter is isolated: the in-app row and the other recipients stay.
    fail.store(true, Ordering::SeqCst);
    assert_eq!(f.notify(&event(Some("t1"))).await.len(), 1);
    assert_eq!(f.feed("ola").await.len(), 2);
    fail.store(false, Ordering::SeqCst);

    // The producer's transaction rolls back: no row.
    f.events.lock().unwrap().clear();
    let (svc, e) = (f.svc.clone(), event(Some("t1")));
    let res: Result<(), AwmError> = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                svc.notify(tx, &e).await;
                Err(AwmError::Conflict("producer failed".into()))
            })
        })
        .await;
    assert!(res.is_err());
    assert_eq!(f.feed("ola").await.len(), 2);
    assert!(f.changed_events().is_empty());

    unregister();
    sent.lock().unwrap().clear();
    f.status("t1", "blocked", &bot()).await;
    assert!(sent.lock().unwrap().is_empty());
    assert_eq!(f.feed("ola").await.len(), 3);
}

// Ported from notifications.test.ts "a routing error never fails the producer write"
#[tokio::test]
async fn a_routing_error_never_fails_the_producer_write() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    f.sql("DROP TABLE notifications").await;
    let t = f.s.get::<crate::services::tasks::TasksService>();
    let out = t
        .update("t1", j!(json!({"status": "blocked"})), &bot())
        .await
        .unwrap();
    assert_eq!(out.task.status, awm_shared::model_a::Status::Blocked);
}

// --- notification router: email channel

// Ported from notifications.test.ts "is not registered while mail is off: email settings stay, no mail rows"
#[tokio::test]
async fn email_is_not_registered_while_mail_is_off() {
    let f = fx().await;
    f.sql("UPDATE users SET email = 'ola@example.com' WHERE id = 'ola'")
        .await;
    f.sql("UPDATE users SET deactivated_at = 't' WHERE id IN ('bo', 'eve')")
        .await;
    f.set_global(
        "ola",
        json!({"kinds": {"blocked": {"channels": ["inApp", "email"], "scope": "all"}}}),
    )
    .await;
    let r = f.notify(&event(Some("t1"))).await;
    assert_eq!(r.len(), 1);
    assert_eq!(
        r[0].channels,
        vec![NotificationChannel::InApp, NotificationChannel::Email]
    );
    assert_eq!(f.feed("ola").await.len(), 1);
    assert_eq!(f.int("SELECT count(*) FROM mail_deliveries").await, 0);
}

// --- notification feed and settings

// Ported from notifications.test.ts "pages newest first with nextBefore, filters unread, marks read by id or all"
#[tokio::test]
async fn pages_newest_first_filters_unread_and_marks_read() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    for i in 0..5 {
        let mut e = event(Some("t1"));
        e.title = format!("n{i}");
        f.notify(&e).await;
    }
    let titles = |p: &NotificationFeed| -> Vec<String> {
        p.notifications.iter().map(|n| n.title.clone()).collect()
    };
    let page = |limit, before: Option<String>| FeedQuery {
        limit: Some(limit),
        before,
        ..Default::default()
    };
    let first = f.svc.feed("ola", &page(2, None)).await.unwrap();
    assert_eq!(titles(&first), vec!["n4", "n3"]);
    assert_eq!(first.unread_count, 5);
    let second = f
        .svc
        .feed("ola", &page(2, first.next_before.clone()))
        .await
        .unwrap();
    assert_eq!(titles(&second), vec!["n2", "n1"]);
    let last = f
        .svc
        .feed("ola", &page(2, second.next_before.clone()))
        .await
        .unwrap();
    assert_eq!(last.next_before, None);
    assert_eq!(titles(&last), vec!["n0"]);

    f.events.lock().unwrap().clear();
    let id = first.notifications[0].id.clone();
    let r = f
        .svc
        .mark_read("ola", &MarkNotificationsReadInput::Ids { ids: vec![id] })
        .await
        .unwrap();
    assert_eq!(r.unread_count, 4);
    assert_eq!(f.changed_events(), vec![changed_ev("ola")]);
    let unread = f
        .svc
        .feed(
            "ola",
            &FeedQuery {
                unread: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(unread.notifications.len(), 4);
    let all = MarkNotificationsReadInput::All { all: true };
    assert_eq!(f.svc.mark_read("ola", &all).await.unwrap().unread_count, 0);
    f.events.lock().unwrap().clear();
    assert_eq!(f.svc.mark_read("ola", &all).await.unwrap().unread_count, 0);
    assert!(f.events.lock().unwrap().is_empty());
    let err = f
        .svc
        .feed("ola", &page(50, Some("nope".into())))
        .await
        .unwrap_err();
    assert!(err.message().contains("Unknown notification id"));
}

// Ported from notifications.test.ts "feed and unreadCount hide projects the user no longer sees; rows return with access"
#[tokio::test]
async fn feed_and_unread_count_hide_projects_the_user_no_longer_sees() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    f.notify(&event(Some("t1"))).await;
    f.notify(&event(Some("t1"))).await;
    assert_eq!(
        f.svc
            .feed("ola", &FeedQuery::default())
            .await
            .unwrap()
            .unread_count,
        2
    );

    let access = f.s.get::<AccessService>();
    let admin = Actor::default();
    access
        .add_member("p1", "bo", j!(json!("owner")), &admin)
        .await
        .unwrap();
    access
        .set_visibility("p1", j!(json!("restricted")), &admin)
        .await
        .unwrap();
    let hidden = f.svc.feed("ola", &FeedQuery::default()).await.unwrap();
    assert!(hidden.notifications.is_empty());
    assert_eq!(hidden.unread_count, 0);
    assert_eq!(f.svc.unread_count("ola").await.unwrap(), 0);
    let all = MarkNotificationsReadInput::All { all: true };
    assert_eq!(f.svc.mark_read("ola", &all).await.unwrap().unread_count, 0);

    access
        .add_member("p1", "ola", j!(json!("member")), &admin)
        .await
        .unwrap();
    let back = f.svc.feed("ola", &FeedQuery::default()).await.unwrap();
    assert_eq!(back.notifications.len(), 2);
    assert_eq!(back.unread_count, 0); // marked read while hidden
}

// Ported from notifications.test.ts "hidden rows stay out while still unread, and come back unread"
#[tokio::test]
async fn hidden_rows_stay_out_while_unread_and_come_back_unread() {
    let f = fx().await;
    f.watch(ola(), "t1").await;
    f.notify(&event(Some("t1"))).await;
    let access = f.s.get::<AccessService>();
    let admin = Actor::default();
    access
        .add_member("p1", "bo", j!(json!("owner")), &admin)
        .await
        .unwrap();
    access
        .set_visibility("p1", j!(json!("restricted")), &admin)
        .await
        .unwrap();
    let unread = FeedQuery {
        unread: true,
        ..Default::default()
    };
    assert!(
        f.svc
            .feed("ola", &unread)
            .await
            .unwrap()
            .notifications
            .is_empty()
    );
    access
        .add_member("p1", "ola", j!(json!("member")), &admin)
        .await
        .unwrap();
    assert_eq!(
        f.svc
            .feed("ola", &FeedQuery::default())
            .await
            .unwrap()
            .unread_count,
        1
    );
}

// Ported from notifications.test.ts "settings round trip: global, project override (404 unknown project), defaults"
#[tokio::test]
async fn settings_round_trip_global_override_defaults() {
    let f = fx().await;
    let empty = f.svc.get_settings("ola").await.unwrap();
    assert_eq!(empty.global, NotificationSettings::default());
    assert!(empty.projects.is_empty());
    assert_eq!(
        empty.defaults.kinds[&NotifyKind::NeedsInput],
        j!(json!({"channels": ["inApp", "push"], "scope": "all"}))
    );
    f.set_global(
        "ola",
        json!({"kinds": {"done": {"channels": ["inApp", "push"], "scope": "all"}}}),
    )
    .await;
    let with = f
        .svc
        .set_project_override("ola", "p1", &j!(json!({"kinds": {}, "muted": true})))
        .await
        .unwrap();
    assert_eq!(
        with.global.kinds[&NotifyKind::Done],
        j!(json!({"channels": ["inApp", "push"], "scope": "all"}))
    );
    assert_eq!(
        with.projects,
        vec![ProjectOverrideEntry {
            project_id: "p1".into(),
            override_: j!(json!({"kinds": {}, "muted": true})),
        }]
    );
    let err = f
        .svc
        .set_project_override("ola", "nope", &j!(json!({"kinds": {}, "muted": false})))
        .await
        .unwrap_err();
    assert!(err.message().contains("Project not found"));
    assert!(
        f.svc
            .delete_project_override("ola", "p1")
            .await
            .unwrap()
            .projects
            .is_empty()
    );
}

// Ported from notifications.test.ts "personalWebhookProjectIds lists enabled personal webhooks of visible projects only"
#[tokio::test]
async fn personal_webhook_project_ids_list_enabled_personal_hooks_of_visible_projects() {
    let f = fx().await;
    f.sql("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('other', 'other', 't', 't'), ('hidden', 'hidden', 't', 't')")
        .await;
    let hooks = f.s.get::<WebhooksService>();
    let admin = Actor::default();
    let mk = |project: &'static str, personal: bool| {
        let hooks = hooks.clone();
        let admin = admin.clone();
        async move {
            let v = if personal {
                json!({"name": "h", "url": "https://example.com/h", "personal": true})
            } else {
                json!({"name": "h", "url": "https://example.com/h", "events": ["task.status_changed"]})
            };
            hooks.create(project, j!(v), &admin).await.unwrap()
        }
    };
    let ids = |f: &Fx| {
        let svc = f.svc.clone();
        async move {
            svc.get_settings("ola")
                .await
                .unwrap()
                .personal_webhook_project_ids
                .unwrap()
        }
    };
    assert!(ids(&f).await.is_empty());

    mk("p1", false).await; // project-wide webhook: does not count
    run_as_user(bo(), mk("other", true)).await; // somebody else's
    assert!(ids(&f).await.is_empty());

    let mine = run_as_user(ola(), mk("p1", true)).await;
    run_as_user(ola(), mk("p1", true)).await; // second one in the same project: listed once
    let off = run_as_user(ola(), mk("other", true)).await;
    hooks
        .update(&off.id, j!(json!({"enabled": false})), &admin)
        .await
        .unwrap();
    run_as_user(ola(), mk("hidden", true)).await;
    assert_eq!(
        ids(&f).await,
        sorted(vec!["p1".to_string(), "hidden".to_string()])
    );

    let access = f.s.get::<AccessService>();
    access
        .add_member("hidden", "bo", j!(json!("owner")), &admin)
        .await
        .unwrap();
    access
        .set_visibility("hidden", j!(json!("restricted")), &admin)
        .await
        .unwrap();
    let after_global = f
        .svc
        .set_global("ola", &NotificationSettings::default())
        .await
        .unwrap();
    assert_eq!(
        after_global.personal_webhook_project_ids,
        Some(vec!["p1".to_string()])
    );
    let after_delete = f.svc.delete_project_override("ola", "p1").await.unwrap();
    assert_eq!(
        after_delete.personal_webhook_project_ids,
        Some(vec!["p1".to_string()])
    );

    hooks
        .update(&mine.id, j!(json!({"enabled": false})), &admin)
        .await
        .unwrap();
    assert_eq!(ids(&f).await, vec!["p1".to_string()]); // the second one is still on
}

// Ported from notifications.test.ts "prune drops read rows older than 30 days and keeps the newest 500 per user"
#[tokio::test]
async fn prune_drops_old_read_rows_and_keeps_the_newest_500_per_user() {
    let f = fx().await;
    let insert = |id: String, at: String, read: Option<&str>| {
        let read = read.map_or("NULL".to_string(), |r| format!("'{r}'"));
        format!(
            "INSERT INTO notifications (id, user_id, project_id, kind, reason, title, body, url, created_at, read_at) VALUES ('{id}', 'ola', 'p1', 'blocked', 'watching', 't', 'b', '/', '{at}', {read})"
        )
    };
    let now_ms = chrono::DateTime::parse_from_rfc3339("2026-06-01T00:00:00.000Z")
        .unwrap()
        .timestamp_millis();
    f.sql(&insert(
        "old-read".into(),
        "2026-04-01T00:00:00.000Z".into(),
        Some("2026-04-02T00:00:00.000Z"),
    ))
    .await;
    f.sql(&insert(
        "old-unread".into(),
        "2026-04-01T00:00:00.000Z".into(),
        None,
    ))
    .await;
    for i in 0..501 {
        f.sql(&insert(
            format!("n{i:03}"),
            format!("2026-05-30T00:00:00.{i:03}Z"),
            None,
        ))
        .await;
    }
    // old-read by age, then old-unread + n000 over the cap
    assert_eq!(f.svc.prune(now_ms).await.unwrap(), 3);
    assert_eq!(f.int("SELECT count(*) FROM notifications").await, 500);
    assert_eq!(
        f.int("SELECT count(*) FROM notifications WHERE id IN ('old-unread', 'n000')")
            .await,
        0
    );
}
