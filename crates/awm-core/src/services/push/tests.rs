//! Ported from `push/push.test.ts` "push service" (the three service cases). The sender, `/api/push` routes, VAPID
//! and service-worker cases are the transport / route tickets; "push through the notification router" needs the
//! sender's channel adapter. Added: the user-bound and admin-target reads that the sender and devices use.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::{ServerEvent, UserRole};

struct Fx {
    ctx: ServiceContext,
    svc: std::sync::Arc<PushService>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let s = Services::new(ctx.clone()).start();
    Fx {
        svc: s.get::<PushService>(),
        ctx,
    }
}

fn sub(n: i64, kinds: &[&str]) -> PushSubscribeInput {
    serde_json::from_value(serde_json::json!({
        "endpoint": format!("https://fcm.googleapis.com/fcm/send/endpoint-{n}"),
        "keys": {"p256dh": format!("p256dh-{n}"), "auth": format!("auth-{n}")},
        "kinds": kinds,
    }))
    .unwrap()
}

fn ep(n: i64) -> String {
    sub(n, &[]).endpoint
}

fn endpoints(v: Vec<PushTarget>) -> Vec<String> {
    let mut e: Vec<_> = v.into_iter().map(|t| t.endpoint).collect();
    e.sort();
    e
}

// Ported from push.test.ts "upserts by endpoint, dedupes kinds and never returns the keys"
#[tokio::test]
async fn upserts_by_endpoint_dedupes_kinds_and_never_returns_the_keys() {
    let f = fx().await;
    let first = f.svc.subscribe(&sub(1, &["done", "done"])).await.unwrap();
    assert_eq!(first.kinds, vec![NotifyKind::Done]);
    assert_eq!(first.last_error, None);
    let json = serde_json::to_value(&first).unwrap();
    assert!(json.get("p256dh").is_none() && json.get("keys").is_none());
    let mut again = sub(1, &["blocked"]);
    again.keys.p256dh = "new".into();
    again.keys.auth = "new".into();
    let again = f.svc.subscribe(&again).await.unwrap();
    assert_eq!(again.id, first.id);
    let t = f.svc.target(&ep(1)).await.unwrap();
    assert_eq!(t.p256dh, "new");
    assert_eq!(t.kinds, r#"["blocked"]"#);
}

// Ported from push.test.ts "selects recipients by kind"
#[tokio::test]
async fn selects_recipients_by_kind() {
    let f = fx().await;
    f.svc.subscribe(&sub(1, &["done"])).await.unwrap();
    f.svc
        .subscribe(&sub(2, &["blocked", "done"]))
        .await
        .unwrap();
    f.svc.subscribe(&sub(3, &["blocked"])).await.unwrap();
    assert_eq!(
        endpoints(f.svc.recipients(NotifyKind::Done).await.unwrap()),
        vec![ep(1), ep(2)]
    );
    assert!(
        f.svc
            .recipients(NotifyKind::NeedsInput)
            .await
            .unwrap()
            .is_empty()
    );
}

// Ported from push.test.ts "records failures and deletes gone subscriptions"
#[tokio::test]
async fn records_failures_and_deletes_gone_subscriptions() {
    let f = fx().await;
    let id = f
        .svc
        .subscribe(&sub(1, &["needsInput", "done"]))
        .await
        .unwrap()
        .id;
    f.svc
        .record_failure(&id, "HTTP 500: boom", false)
        .await
        .unwrap();
    f.svc
        .record_failure(&id, "HTTP 500: boom", false)
        .await
        .unwrap();
    let t = f.svc.target(&ep(1)).await.unwrap();
    assert_eq!(
        (t.last_error.as_deref(), t.consecutive_failures),
        (Some("HTTP 500: boom"), 2)
    );
    f.svc.record_success(&id).await.unwrap();
    let t = f.svc.target(&ep(1)).await.unwrap();
    assert_eq!((t.last_error, t.consecutive_failures), (None, 0));
    assert!(t.last_success_at.is_some());
    f.svc
        .record_failure(&id, "HTTP 410: gone", true)
        .await
        .unwrap();
    assert!(f.svc.get(&ep(1)).await.unwrap().is_none());
}

fn user(id: &str) -> Option<RequestUser> {
    Some(RequestUser {
        id: id.into(),
        name: id.into(),
        role: UserRole::Member,
        project_scope: None,
    })
}

// Ported from push.test.ts "push through the notification router" (the subscription part: kinds ignored for a user,
// anonymous subscriptions keep their kinds) plus unsubscribe, the long-error cap and the admin targets.
#[tokio::test]
async fn user_subscriptions_are_separate_from_anonymous_ones() {
    let f = fx().await;
    for sql in [
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('ola', 'Ola', 'h1', 'member', 't'), ('ada', 'Ada', 'h2', 'admin', 't')",
    ] {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(f.ctx.db.pool())
            .await
            .unwrap();
    }
    let (svc, input) = (f.svc.clone(), sub(1, &["done"]));
    run_as_user(
        user("ola"),
        async move { svc.subscribe(&input).await.unwrap() },
    )
    .await;
    let (svc, input) = (f.svc.clone(), sub(4, &["done"]));
    run_as_user(
        user("ada"),
        async move { svc.subscribe(&input).await.unwrap() },
    )
    .await;
    f.svc.subscribe(&sub(2, &["blocked"])).await.unwrap();
    assert_eq!(
        endpoints(f.svc.recipients(NotifyKind::Blocked).await.unwrap()),
        vec![ep(2)]
    );
    assert_eq!(endpoints(f.svc.for_user("ola").await.unwrap()), vec![ep(1)]);
    assert_eq!(endpoints(f.svc.admin_targets().await.unwrap()), vec![ep(4)]);
    f.sql_deactivate("ada").await;
    assert_eq!(endpoints(f.svc.admin_targets().await.unwrap()), vec![ep(2)]);

    let id = f.svc.get(&ep(2)).await.unwrap().unwrap().id;
    f.svc
        .record_failure(&id, &"x".repeat(400), false)
        .await
        .unwrap();
    assert_eq!(
        f.svc
            .target(&ep(2))
            .await
            .unwrap()
            .last_error
            .unwrap()
            .len(),
        300
    );
    assert!(f.svc.unsubscribe(&ep(2)).await.unwrap());
    assert!(!f.svc.unsubscribe(&ep(2)).await.unwrap());
    assert!(matches!(
        f.svc.target(&ep(2)).await,
        Err(AwmError::NotFound(_))
    ));
}

impl Fx {
    async fn sql_deactivate(&self, id: &str) {
        awm_db::query("UPDATE users SET deactivated_at = 't' WHERE id = ?")
            .bind(id)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }
}
