//! Ported from `due-notifications.test.ts`. Tasks are plain `INSERT`s (the tasks service is not needed for the
//! scanner); the `task.update` / `task.delete` steps of the Node cases are the equivalent column updates.

use super::*;
use crate::events::EventBus;
use crate::services::context::Actor;
use crate::services::notifications::{FeedQuery, NotificationsService};
use crate::services::request_user::{RequestUser, run_as_user};
use crate::services::watchers::WatchersService;
use crate::services::webhooks::WebhooksService;
use awm_db::Db;
use awm_shared::model_d::{ListDeliveriesQuery, ServerEvent, UserRole};
use serde_json::Value;

fn day_ms(d: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(&format!("{d}T08:00:00Z"))
        .unwrap()
        .timestamp_millis()
}

struct Fx {
    ctx: ServiceContext,
    s: Arc<Services>,
    svc: Arc<DueNotificationsService>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let s = Services::new(ctx.clone())
        .with_config(DueNotificationsConfig {
            clock: Some(Arc::new(|| day_ms("2026-10-13"))),
        })
        .start();
    let f = Fx {
        svc: s.get::<DueNotificationsService>(),
        s,
        ctx,
    };
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bot', 'p1', 't', 't')",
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

    /// Inserts an open task (`status` and extra columns via `extra`, e.g. `status = 'done'`) and returns its id.
    async fn mk(&self, id: &str, due: Option<&str>) -> String {
        let d = due.map_or("NULL".to_string(), |d| format!("'{d}'"));
        self.sql(&format!(
            "INSERT INTO tasks (id, project_id, title, due_date, created_at, updated_at) VALUES ('{id}', 'p1', '{id}', {d}, 't', 't')"
        ))
        .await;
        id.to_string()
    }

    async fn run(&self) -> DueRun {
        self.svc.fire_due_now().await.unwrap()
    }

    /// `(task_id, payload, agent_id)` of the activity rows of `ty`, in insertion order.
    async fn rows(&self, ty: &str) -> Vec<(String, Value, Option<String>)> {
        let r: Vec<(String, String, Option<String>)> = awm_db::query_as(
            "SELECT task_id, payload, agent_id FROM activity WHERE type = ? ORDER BY rowid",
        )
        .bind(ty)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        r.into_iter()
            .map(|(t, p, a)| (t, serde_json::from_str(&p).unwrap(), a))
            .collect()
    }
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

fn payloads(rows: &[(String, Value, Option<String>)]) -> Vec<Value> {
    rows.iter().map(|r| r.1.clone()).collect()
}

// Ported from due-notifications.test.ts "records due_soon for today..today+2 and overdue for the last 7 days; nothing for later or older dates"
#[tokio::test]
async fn records_due_soon_and_overdue_windows() {
    let f = fx().await;
    let today = f.mk("today", Some("2026-10-13")).await;
    let soon = f.mk("soon", Some("2026-10-15")).await;
    f.mk("later", Some("2026-10-16")).await;
    let yesterday = f.mk("yesterday", Some("2026-10-12")).await;
    let week = f.mk("week", Some("2026-10-06")).await;
    f.mk("ancient", Some("2026-10-05")).await;
    f.mk("none", None).await;
    let r = f.run().await;
    assert_eq!(sorted(r.soon), sorted(vec![today, soon]));
    assert_eq!(sorted(r.overdue), sorted(vec![yesterday, week]));
    let soon_rows = f.rows("task.due_soon").await;
    let p = payloads(&soon_rows);
    assert_eq!(p.len(), 2);
    assert!(p.contains(&json!({"dueDate": "2026-10-13", "daysLeft": 0})));
    assert!(p.contains(&json!({"dueDate": "2026-10-15", "daysLeft": 2})));
    let over = f.rows("task.overdue").await;
    let p = payloads(&over);
    assert_eq!(p.len(), 2);
    assert!(p.contains(&json!({"dueDate": "2026-10-12", "daysOverdue": 1})));
    assert!(p.contains(&json!({"dueDate": "2026-10-06", "daysOverdue": 7})));
    assert!(over.iter().all(|r| r.2.is_none()));
}

// Ported from due-notifications.test.ts "skips done, archived and trashed tasks"
#[tokio::test]
async fn skips_done_archived_and_trashed_tasks() {
    let f = fx().await;
    f.mk("done", Some("2026-10-14")).await;
    f.sql("UPDATE tasks SET status = 'done' WHERE id = 'done'")
        .await;
    f.mk("archived", Some("2026-10-14")).await;
    f.sql("UPDATE tasks SET status = 'done', archived_at = 't' WHERE id = 'archived'")
        .await;
    f.mk("trashed", Some("2026-10-14")).await;
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = 'trashed'")
        .await;
    let open = f.mk("open", Some("2026-10-14")).await;
    assert_eq!(
        f.run().await,
        DueRun {
            soon: vec![open],
            overdue: vec![]
        }
    );
}

// Ported from due-notifications.test.ts "notifies once per (task, state, dueDate): a second run is silent, a changed dueDate re-arms"
#[tokio::test]
async fn notifies_once_per_task_state_due_date() {
    let f = fx().await;
    let t = f.mk("t", Some("2026-10-14")).await;
    assert_eq!(f.run().await.soon, vec![t.clone()]);
    assert_eq!(f.run().await, DueRun::default());
    f.sql("UPDATE tasks SET due_date = '2026-10-15' WHERE id = 't'")
        .await;
    assert_eq!(f.run().await.soon, vec![t.clone()]);
    assert_eq!(
        f.svc.fire_due(day_ms("2026-10-16")).await.unwrap(),
        DueRun {
            soon: vec![],
            overdue: vec![t]
        }
    );
    assert_eq!(
        f.svc.fire_due(day_ms("2026-10-17")).await.unwrap(),
        DueRun::default()
    );
    assert_eq!(f.rows("task.due_soon").await.len(), 2);
    assert_eq!(f.rows("task.overdue").await.len(), 1);
}

// Ported from due-notifications.test.ts "caps one run and continues on the next"
#[tokio::test]
async fn caps_one_run_and_continues_on_the_next() {
    let f = fx().await;
    for i in 0..205 {
        f.mk(&format!("t{i:03}"), Some("2026-10-14")).await;
    }
    assert_eq!(f.run().await.soon.len(), 200);
    assert_eq!(f.run().await.soon.len(), 5);
}

fn ola() -> Option<RequestUser> {
    Some(RequestUser {
        id: "ola".into(),
        name: "Ola".into(),
        role: UserRole::Member,
        project_scope: None,
    })
}

// Ported from due-notifications.test.ts "creates an in-app notification of kind due for a watching user with default settings"
#[tokio::test]
async fn creates_in_app_notification_of_kind_due_for_a_watcher() {
    let f = fx().await;
    f.sql("INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('ola', 'Ola', 'h1', 'member', 't')")
        .await;
    f.mk("t1", Some("2026-10-12")).await;
    let w = f.s.get::<WatchersService>();
    run_as_user(ola(), async move { w.watch("t1").await.unwrap() }).await;
    f.run().await;
    let feed =
        f.s.get::<NotificationsService>()
            .feed("ola", &FeedQuery::default())
            .await
            .unwrap()
            .notifications;
    assert_eq!(
        feed.iter()
            .map(|n| format!("{:?}", n.kind))
            .collect::<Vec<_>>(),
        vec!["Due"]
    );
    assert_eq!(feed[0].task_id.as_deref(), Some("t1"));
}

// Ported from due-notifications.test.ts "queues a webhook delivery for a project webhook subscribed to task.overdue"
#[tokio::test]
async fn queues_a_webhook_delivery_for_task_overdue() {
    let f = fx().await;
    let hooks = f.s.get::<WebhooksService>();
    let input = serde_json::from_value(json!({
        "name": "h",
        "url": "https://hooks.example.com/x",
        "events": ["task.overdue"],
        "format": "ntfy"
    }))
    .unwrap();
    let w = hooks.create("p1", input, &Actor::default()).await.unwrap();
    f.mk("t1", Some("2026-10-10")).await;
    f.run().await;
    let q: ListDeliveriesQuery = serde_json::from_value(json!({"limit": 10})).unwrap();
    let deliveries = hooks.list_deliveries(&w.id, &q).await.unwrap();
    assert_eq!(deliveries.len(), 1);
    assert_eq!(
        serde_json::to_value(deliveries[0].event).unwrap(),
        json!("task.overdue")
    );
}
