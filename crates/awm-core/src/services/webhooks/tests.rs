//! Ported from `webhooks.test.ts`. The Node tests drive the outbox through `tasks`, `subtasks`, `relations`, `agents`,
//! `users`, `notifications` and `watchers`; those services are not ported yet, so the activity rows they would write
//! are recorded with `ActivityService::record` (the outbox hook cannot tell the difference), the parent rows are plain
//! `INSERT`s and the notification router is replaced by a direct `enqueue_notification` call.

use super::*;
use crate::events::EventBus;
use crate::log::{Format, Level, LoggerConfig};
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::{UserRole, validate_create_webhook};

const URL: &str = "https://hooks.example.com/services/T000/B000/secretTokenXYZ1";
const T0: i64 = 1_791_460_800_000; // 2026-10-08T12:00:00.000Z

struct Fx {
    ctx: ServiceContext,
    svc: Arc<WebhooksService>,
    activity: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    logs: Arc<Mutex<Vec<String>>>,
    random: Arc<Mutex<f64>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let logs = Arc::new(Mutex::new(Vec::new()));
    let l = logs.clone();
    let log = Logger::with_sink(
        LoggerConfig {
            level: Level::Info,
            format: Format::Json,
            colors: false,
        },
        move |_, line| l.lock().unwrap().push(line.to_string()),
    )
    .subsystem("webhooks");
    let random = Arc::new(Mutex::new(0.5));
    let r = random.clone();
    let services = Services::new(ctx.clone())
        .with_config(WebhooksConfig {
            settings: WebhooksSettings {
                allow_private: false,
                self_port: Some(4000),
                public_url: Some("http://awm.test".into()),
            },
            random: Some(Arc::new(move || *r.lock().unwrap())),
            logger: Some(log),
        })
        .start();
    let f = Fx {
        svc: services.get::<WebhooksService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
        logs,
        random,
    };
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'claude-code', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't'), ('t2', 'p1', 'Login is broken', 't', 't')",
    ] {
        f.sql(sql).await;
    }
    f
}

fn at(s: &str) -> ActivityType {
    serde_json::from_value(json!(s)).unwrap()
}

fn merged(base: Value, over: Value) -> Value {
    let mut m = base.as_object().unwrap().clone();
    m.extend(over.as_object().unwrap().clone());
    Value::Object(m)
}

fn create_input(over: Value) -> CreateWebhookInput {
    serde_json::from_value(merged(
        json!({"name": "hook", "url": URL, "events": ["task.status_changed"]}),
        over,
    ))
    .unwrap()
}

fn update_input(v: Value) -> UpdateWebhookInput {
    serde_json::from_value(v).unwrap()
}

fn ms_now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn ok_attempt() -> AttemptResult {
    AttemptResult {
        ok: true,
        response_status: Some(200),
        duration_ms: 1,
        ..Default::default()
    }
}

fn fail(status: i64, error: &str, retryable: bool) -> AttemptResult {
    AttemptResult {
        ok: false,
        response_status: Some(status),
        error: Some(error.into()),
        duration_ms: 1,
        retryable,
        ..Default::default()
    }
}

impl Fx {
    async fn sql(&self, sql: &str) {
        awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(sql))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn scalar(&self, sql: &str) -> i64 {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(sql))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn create(&self, over: Value) -> Webhook {
        self.try_create("p1", over).await.unwrap()
    }

    async fn try_create(&self, project: &str, over: Value) -> Result<Webhook, AwmError> {
        self.svc
            .create(project, create_input(over), &Actor::default())
            .await
    }

    async fn update(&self, id: &str, v: Value) -> Webhook {
        self.svc
            .update(id, update_input(v), &Actor::default())
            .await
            .unwrap()
    }

    /// Records one activity row in its own transaction (the outbox hook runs inside it).
    async fn rec(&self, kind: &str, task: Option<&str>, agent: Option<&str>, p: Value) -> Activity {
        let svc = self.activity.clone();
        let input = RecordActivityInput {
            task_id: task.map(Into::into),
            agent_id: agent.map(Into::into),
            ..RecordActivityInput::new("p1", at(kind), p.as_object().unwrap().clone())
        };
        self.ctx
            .mutate(|tx| Box::pin(async move { svc.record(tx, input, Default::default()).await }))
            .await
            .unwrap()
    }

    async fn note(&self, text: &str) -> Activity {
        self.rec("note.added", Some("t1"), None, json!({"text": text}))
            .await
    }

    async fn rows(&self) -> Vec<WebhookDeliveriesRow> {
        awm_db::sqlx::query_as("SELECT * FROM webhook_deliveries ORDER BY rowid")
            .fetch_all(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn ids(&self) -> Vec<String> {
        self.rows().await.into_iter().map(|r| r.id).collect()
    }

    async fn summary(&self, id: &str) -> WebhookDelivery {
        self.svc.get_delivery_summary(id).await.unwrap()
    }

    fn changed_ids(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::WebhookChanged)
            .map(|e| e.webhook_id.clone().unwrap())
            .collect()
    }

    async fn types(&self) -> Vec<(String, Map<String, Value>)> {
        let rows = self
            .activity
            .list_for_project("p1", 50, None)
            .await
            .unwrap();
        rows.into_iter()
            .map(|a| (serde_json::to_value(a.activity_type).unwrap(), a.payload))
            .map(|(t, p)| (t.as_str().unwrap().to_string(), p))
            .filter(|(t, _)| t.starts_with("webhook."))
            .collect()
    }

    /// `queued(n)`: a webhook on `note.added` and `n` notes (one delivery each).
    async fn queued(&self, n: usize) -> Webhook {
        let w = self.create(json!({"events": ["note.added"]})).await;
        for i in 0..n {
            self.note(&format!("n{i}")).await;
        }
        w
    }
}

fn err_text(e: AwmError) -> String {
    match e {
        AwmError::InvalidInput(m) | AwmError::Conflict(m) | AwmError::NotFound(m) => m,
        other => format!("{other:?}"),
    }
}

// --- webhook config

// Ported from webhooks.test.ts "create validates URL scheme, credentials and blocked IP literals"
#[tokio::test]
async fn create_validates_url_scheme_credentials_and_blocked_ip_literals() {
    let f = fx().await;
    let ftp =
        create_input(json!({"name": "x", "url": "ftp://example.com/", "events": ["note.added"]}));
    assert!(validate_create_webhook(&ftp).is_err());
    let bad = |url: &str| {
        let f = &f;
        let url = url.to_string();
        async move { err_text(f.try_create("p1", json!({"url": url})).await.unwrap_err()) }
    };
    assert!(matches!(
        f.try_create("p1", json!({"url": "https://user:pw@example.com/"}))
            .await,
        Err(AwmError::InvalidInput(_))
    ));
    assert!(bad("http://127.0.0.1:9/").await.contains("private"));
    assert!(
        bad("http://169.254.169.254/latest")
            .await
            .contains("blocked address")
    );
    assert!(
        bad("http://[::ffff:10.0.0.1]/")
            .await
            .contains("blocked address")
    );
    assert!(bad("http://localhost:8080/").await.contains("private"));
    f.svc.update_settings(|s| s.allow_private = true);
    assert_eq!(
        f.create(json!({"url": "http://127.0.0.1:9/"}))
            .await
            .url_host,
        "127.0.0.1:9"
    );
    assert!(bad("http://127.0.0.1:4000/api").await.contains("own port"));
    assert!(matches!(
        f.try_create("p1", json!({"url": "http://169.254.169.254/"}))
            .await,
        Err(AwmError::InvalidInput(_))
    ));
}

// Ported from webhooks.test.ts "stores secret / headers / URL but the Webhook shape exposes only hasSecret / headerNames / urlDisplay"
#[tokio::test]
async fn stores_secret_headers_and_url_but_the_shape_exposes_only_masked_fields() {
    let f = fx().await;
    let w = f
        .create(json!({"secret": "s".repeat(20), "headers": {"Authorization": "Bearer tok"}, "format": "ntfy"}))
        .await;
    assert_eq!(w.url_display, "https://hooks.example.com/services/…XYZ1");
    assert_eq!(w.url_host, "hooks.example.com");
    assert!(w.has_secret && w.enabled);
    assert_eq!(w.header_names, ["Authorization"]);
    assert_eq!(w.format, WebhookFormat::Ntfy);
    assert_eq!((w.consecutive_failures, w.last_delivery.clone()), (0, None));
    // The shape survives a JSON round trip.
    let back: Webhook = serde_json::from_value(serde_json::to_value(&w).unwrap()).unwrap();
    assert_eq!(back, w);
    let text = serde_json::to_string(&(
        &w,
        f.svc.list("p1").await.unwrap(),
        f.svc.must_get(&w.id).await.unwrap(),
    ))
    .unwrap();
    for secret in ["secretToken", "Bearer", "ssssssss"] {
        assert!(!text.contains(secret), "{secret}");
    }
    // What is stored.
    let (url, secret, headers): (String, Option<String>, Option<String>) =
        awm_db::sqlx::query_as("SELECT url, secret, headers FROM webhooks")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(url, URL);
    assert_eq!(secret.as_deref(), Some("s".repeat(20).as_str()));
    assert_eq!(
        headers.as_deref(),
        Some(r#"{"Authorization":"Bearer tok"}"#)
    );
}

// Ported from webhooks.test.ts "create enforces 20 per project (ConflictError) and 404 for an unknown project"
#[tokio::test]
async fn create_enforces_20_per_project_and_404_for_an_unknown_project() {
    let f = fx().await;
    for i in 0..webhook_limits::MAX_PER_PROJECT {
        f.create(json!({"name": format!("h{i}")})).await;
    }
    let e = f.try_create("p1", json!({})).await.unwrap_err();
    assert_eq!(
        e,
        AwmError::Conflict("Too many webhooks (max 20 per project)".into())
    );
    assert_eq!(
        f.try_create("nope", json!({})).await.unwrap_err(),
        AwmError::NotFound("Project not found: nope".into())
    );
    assert_eq!(
        f.svc.list("nope").await.unwrap_err(),
        AwmError::NotFound("Project not found: nope".into())
    );
}

// Ported from webhooks.test.ts "create / update / delete record webhook.* activity without URL or secret values; no-op update records nothing"
#[tokio::test]
async fn config_changes_record_webhook_activity_without_url_or_secret_values() {
    let f = fx().await;
    let w = f.create(json!({"secret": "x".repeat(16)})).await;
    f.update(
        &w.id,
        json!({"url": "https://other.example.com/hook/abcdefgh", "secret": "y".repeat(16), "headers": {"X-Token": "v"}}),
    )
    .await;
    f.update(
        &w.id,
        json!({"name": "hook", "events": ["task.status_changed"], "url": "https://other.example.com/hook/abcdefgh"}),
    )
    .await;
    f.svc.delete(&w.id, &Actor::default()).await.unwrap();
    let rows = f.types().await;
    let kinds: Vec<&str> = rows.iter().map(|(t, _)| t.as_str()).collect();
    assert_eq!(
        kinds,
        ["webhook.deleted", "webhook.updated", "webhook.created"]
    );
    assert_eq!(
        Value::Object(rows[2].1.clone()),
        json!({"name": "hook", "host": "hooks.example.com", "events": ["task.status_changed"], "format": "json"})
    );
    assert_eq!(
        Value::Object(rows[1].1.clone()),
        json!({"name": "hook", "changed": ["url", "secret", "headers"]})
    );
    assert_eq!(
        Value::Object(rows[0].1.clone()),
        json!({"name": "hook", "host": "other.example.com"})
    );
    let all = serde_json::to_string(&rows).unwrap();
    assert!(!all.contains("xxxxxxxx") && !all.contains("abcdefgh"));
    assert_eq!(
        f.svc.must_get(&w.id).await.unwrap_err(),
        AwmError::NotFound(format!("Webhook not found: {}", w.id))
    );
    let ids = f.changed_ids();
    assert_eq!(ids.len(), 3);
    assert!(ids.iter().all(|i| *i == w.id));
    // The activity rows themselves never deliver (webhook.* types).
    assert!(f.rows().await.is_empty());
}

// Ported from webhooks.test.ts "update with headers null / secret null clears them; re-enabling resets the failure state"
#[tokio::test]
async fn update_with_null_clears_secret_and_headers_and_reenabling_resets_failures() {
    let f = fx().await;
    let w = f
        .create(json!({"secret": "x".repeat(16), "headers": {"A": "1"}}))
        .await;
    let cleared = f
        .update(&w.id, json!({"secret": null, "headers": null}))
        .await;
    assert!(!cleared.has_secret);
    assert!(cleared.header_names.is_empty());
    let (secret, headers): (Option<String>, Option<String>) =
        awm_db::sqlx::query_as("SELECT secret, headers FROM webhooks")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!((secret, headers), (None, None));
    f.sql(&format!(
        "UPDATE webhooks SET enabled = 0, consecutive_failures = 10, disabled_reason = 'x' WHERE id = '{}'",
        w.id
    ))
    .await;
    let on = f.update(&w.id, json!({"enabled": true})).await;
    assert!(on.enabled);
    assert_eq!(on.consecutive_failures, 0);
    assert_eq!(on.disabled_reason, None);
}

// --- outbox

// Ported from webhooks.test.ts "a status change enqueues one pending delivery per matching enabled webhook in the same transaction"
#[tokio::test]
async fn a_status_change_enqueues_one_pending_delivery_per_matching_enabled_webhook() {
    let f = fx().await;
    let a = f.create(json!({"name": "a"})).await;
    let b = f
        .create(json!({"name": "b", "events": ["task.status_changed", "note.added"]}))
        .await;
    f.create(json!({"name": "c", "events": ["note.added"]}))
        .await;
    f.sql("UPDATE tasks SET status = 'in_progress' WHERE id = 't1'")
        .await;
    f.events.lock().unwrap().clear();
    let act = f
        .rec(
            "task.status_changed",
            Some("t1"),
            None,
            json!({"from": "todo", "to": "in_progress"}),
        )
        .await;
    let rows = f.rows().await;
    let got: Vec<(&str, &str, &str)> = rows
        .iter()
        .map(|r| (r.webhook_id.as_str(), r.status.as_str(), r.event.as_str()))
        .collect();
    assert_eq!(
        got,
        [
            (a.id.as_str(), "pending", "task.status_changed"),
            (b.id.as_str(), "pending", "task.status_changed")
        ]
    );
    assert!(
        rows.iter()
            .all(|r| r.activity_id.as_deref() == Some(act.id.as_str()))
    );
    assert!(
        rows.iter()
            .all(|r| r.next_attempt_at.is_some() && r.error.is_none())
    );
    let detail = f.svc.get_delivery(&rows[0].id).await.unwrap();
    let back: WebhookDeliveryDetail =
        serde_json::from_value(serde_json::to_value(&detail).unwrap()).unwrap();
    assert_eq!(back, detail);
    let env = serde_json::to_value(&detail.envelope).unwrap();
    assert_eq!(env["version"], 1);
    assert_eq!(env["event"], "task.status_changed");
    assert_eq!(env["activityId"], json!(act.id));
    assert_eq!(env["project"], json!({"id": "p1", "name": "demo"}));
    assert_eq!(
        env["task"],
        json!({"id": "t1", "title": "Fix login", "status": "in_progress"})
    );
    assert_eq!(
        (&env["subtask"], &env["agent"]),
        (&Value::Null, &Value::Null)
    );
    assert_eq!(env["data"], json!({"from": "todo", "to": "in_progress"}));
    assert_eq!(env["url"], "http://awm.test/projects/p1/tasks/t1");
    // The stored envelope keeps the Node key order.
    let keys: Vec<String> = serde_json::from_str::<Map<String, Value>>(&rows[0].envelope)
        .unwrap()
        .keys()
        .cloned()
        .collect();
    assert_eq!(
        keys,
        [
            "version",
            "event",
            "activityId",
            "occurredAt",
            "project",
            "task",
            "subtask",
            "agent",
            "data",
            "url"
        ]
    );
    // One webhook.changed per webhook (not merged), alongside the activity event.
    assert_eq!(f.changed_ids(), [a.id.clone(), b.id.clone()]);
    let last = f.svc.must_get(&a.id).await.unwrap().last_delivery.unwrap();
    assert_eq!(
        (last.status, last.response_status),
        (DeliveryStatus::Pending, None)
    );
}

// Ported from webhooks.test.ts "toStatuses filters task.status_changed and subtask.status_changed by payload.to"
#[tokio::test]
async fn to_statuses_filters_status_changes_by_payload_to() {
    let f = fx().await;
    f.create(json!({"events": ["task.status_changed", "subtask.status_changed"], "toStatuses": ["done", "blocked"]}))
        .await;
    f.sql("INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't1', 'step', 't', 't')").await;
    let sub = |from: &str, to: &str| json!({"from": from, "to": to});
    let rec_sub = |p: Value| {
        let f = &f;
        async move {
            let svc = f.activity.clone();
            let input = RecordActivityInput {
                task_id: Some("t1".into()),
                subtask_id: Some("s1".into()),
                ..RecordActivityInput::new(
                    "p1",
                    at("subtask.status_changed"),
                    p.as_object().unwrap().clone(),
                )
            };
            f.ctx
                .mutate(|tx| {
                    Box::pin(async move { svc.record(tx, input, Default::default()).await })
                })
                .await
                .unwrap()
        }
    };
    rec_sub(sub("todo", "in_progress")).await;
    f.rec(
        "task.status_changed",
        Some("t1"),
        None,
        sub("todo", "blocked"),
    )
    .await;
    rec_sub(sub("in_progress", "done")).await;
    let got: Vec<String> = f
        .rows()
        .await
        .iter()
        .map(|r| {
            let e: Value = serde_json::from_str(&r.envelope).unwrap();
            format!(
                "{}:{}",
                e["event"].as_str().unwrap(),
                e["data"]["to"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(
        got,
        ["task.status_changed:blocked", "subtask.status_changed:done"]
    );
}

// Ported from webhooks.test.ts "disabled webhooks and unsubscribed types enqueue nothing; webhook.* types never enqueue"
#[tokio::test]
async fn disabled_webhooks_unsubscribed_types_and_webhook_types_enqueue_nothing() {
    let f = fx().await;
    let w = f.create(json!({"events": ["note.added"]})).await;
    let off = f
        .create(json!({"events": ["task.status_changed"], "enabled": false}))
        .await;
    f.rec(
        "task.status_changed",
        Some("t1"),
        None,
        json!({"from": "todo", "to": "in_progress"}),
    )
    .await;
    assert!(f.rows().await.is_empty());
    // Config changes record webhook.* activity but never deliver it.
    f.update(&off.id, json!({"name": "renamed"})).await;
    f.update(&w.id, json!({"name": "renamed too"})).await;
    assert!(f.rows().await.is_empty());
    f.note("hello").await;
    let events: Vec<String> = f.rows().await.into_iter().map(|r| r.event).collect();
    assert_eq!(events, ["note.added"]);
}

// Ported from webhooks.test.ts "task.relations_changed delivers once per action: the mirror row on the other task is not enqueued"
#[tokio::test]
async fn relations_changed_delivers_once_per_action_the_mirror_row_is_not_enqueued() {
    let f = fx().await;
    f.create(json!({"events": ["task.relations_changed"]}))
        .await;
    // `relations.link(t2, duplicates [t1])` writes the action row on t2 and the mirror row on t1.
    let data = json!({"added": [{"taskId": "t1", "title": "Fix login", "relation": "duplicates"}], "removed": []});
    f.rec("task.relations_changed", Some("t2"), None, data.clone())
        .await;
    f.rec(
        "task.relations_changed",
        Some("t1"),
        None,
        merged(data.clone(), json!({"mirror": true})),
    )
    .await;
    let rows = f.rows().await;
    assert_eq!(
        rows.iter().map(|r| r.event.as_str()).collect::<Vec<_>>(),
        ["task.relations_changed"]
    );
    let env: Value = serde_json::from_str(&rows[0].envelope).unwrap();
    assert_eq!(env["task"]["id"], "t2");
    assert_eq!(env["data"], data);
    // Both histories still show the change.
    let mirror = f.activity.list_for_task("t1", 5, None).await.unwrap();
    assert_eq!(mirror[0].payload.get("mirror"), Some(&json!(true)));
}

// Ported from webhooks.test.ts "a rolled-back mutation leaves no delivery rows"
#[tokio::test]
async fn a_rolled_back_mutation_leaves_no_delivery_rows() {
    let f = fx().await;
    f.create(json!({})).await;
    let svc = f.activity.clone();
    let r: Result<(), AwmError> = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                svc.record(
                    tx,
                    RecordActivityInput {
                        task_id: Some("t1".into()),
                        ..RecordActivityInput::new(
                            "p1",
                            at("task.status_changed"),
                            json!({"from": "todo", "to": "done"})
                                .as_object()
                                .unwrap()
                                .clone(),
                        )
                    },
                    Default::default(),
                )
                .await?;
                Err(AwmError::Conflict("boom".into()))
            })
        })
        .await;
    assert_eq!(r, Err(AwmError::Conflict("boom".into())));
    assert!(f.rows().await.is_empty());
}

// Ported from webhooks.test.ts "an enqueue failure is swallowed and the domain write commits"
#[tokio::test]
async fn an_enqueue_failure_is_swallowed_and_the_domain_write_commits() {
    let f = fx().await;
    f.create(json!({})).await;
    f.sql("DROP TABLE webhook_deliveries").await;
    f.rec(
        "task.status_changed",
        Some("t1"),
        None,
        json!({"from": "todo", "to": "done"}),
    )
    .await;
    assert_eq!(
        f.scalar("SELECT COUNT(*) FROM activity WHERE type = 'task.status_changed'")
            .await,
        1
    );
    let logs = f.logs.lock().unwrap().clone();
    let rec: Value = logs
        .iter()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .find(|r| {
            r["msg"]
                .as_str()
                .is_some_and(|m| m.contains("webhook enqueue failed"))
        })
        .expect("an error record");
    assert_eq!(
        (rec["level"].as_str(), rec["subsystem"].as_str()),
        (Some("error"), Some("webhooks"))
    );
}

// Ported from webhooks.test.ts "the envelope of task.deleted uses the payload title and a null status"
#[tokio::test]
async fn the_envelope_of_task_deleted_uses_a_null_status() {
    let f = fx().await;
    f.create(json!({"events": ["task.deleted"]})).await;
    // `tasks.delete` moves the task to the trash (title kept) before the row is recorded.
    f.sql("UPDATE tasks SET deleted_at = 'now' WHERE id = 't1'")
        .await;
    f.rec(
        "task.deleted",
        Some("t1"),
        None,
        json!({"title": "Fix login"}),
    )
    .await;
    let env: Value = serde_json::from_str(&f.rows().await[0].envelope).unwrap();
    assert_eq!(env["event"], "task.deleted");
    assert_eq!(
        env["task"],
        json!({"id": "t1", "title": "Fix login", "status": null})
    );
    // A purged task (no row any more) falls back to the payload title.
    f.sql("DELETE FROM tasks WHERE id = 't2'").await;
    f.rec(
        "task.deleted",
        Some("t2"),
        None,
        json!({"title": "Gone for good"}),
    )
    .await;
    let env: Value = serde_json::from_str(&f.rows().await[1].envelope).unwrap();
    assert_eq!(
        env["task"],
        json!({"id": "t2", "title": "Gone for good", "status": null})
    );
}

// Ported from webhooks.test.ts "agent changes are attributed to the agent in the envelope"
#[tokio::test]
async fn agent_changes_are_attributed_to_the_agent_in_the_envelope() {
    let f = fx().await;
    f.create(json!({"events": ["note.added"]})).await;
    f.rec(
        "note.added",
        Some("t1"),
        Some("a1"),
        json!({"text": "x".repeat(5000)}),
    )
    .await;
    let env: Value = serde_json::from_str(&f.rows().await[0].envelope).unwrap();
    assert_eq!(env["agent"], json!({"id": "a1", "name": "claude-code"}));
    let text = env["data"]["text"].as_str().unwrap();
    assert_eq!(
        text.chars().count(),
        webhook_limits::ENVELOPE_STRING_MAX as usize
    );
    assert!(text.ends_with('…'));
}

// Ported from webhooks.test.ts "beyond 500 pending deliveries new ones are stored as failed (queue full)"
#[tokio::test]
async fn beyond_500_pending_deliveries_new_ones_are_stored_as_failed() {
    let f = fx().await;
    let w = f.create(json!({"events": ["note.added"]})).await;
    f.sql(&format!(
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < {}) \
         INSERT INTO webhook_deliveries (id, webhook_id, project_id, event, envelope, status, next_attempt_at, created_at, updated_at) \
         SELECT 'd' || i, '{}', 'p1', 'note.added', '{{}}', 'pending', 't', 't', 't' FROM n",
        webhook_limits::MAX_PENDING - 1,
        w.id
    ))
    .await;
    f.note("one more").await;
    let rows = f.rows().await;
    let last = rows.last().unwrap();
    assert_eq!(last.status, "failed");
    assert_eq!(last.error.as_deref(), Some(QUEUE_FULL_ERROR));
    assert_eq!(last.next_attempt_at, None);
}

// --- delivery state

// Ported from webhooks.test.ts "claimDue returns at most one job per webhook and sets the lease; a concurrent claim gets none"
#[tokio::test]
async fn claim_due_returns_one_job_per_webhook_and_sets_the_lease() {
    let f = fx().await;
    let w = f.queued(2).await;
    let w2 = f
        .create(json!({"name": "two", "events": ["note.added"]}))
        .await;
    f.note("n2").await;
    let now = ms_now() + 1000;
    let jobs = f.svc.claim_due(now, 10, 30_000).await.unwrap();
    let mut got: Vec<&str> = jobs.iter().map(|j| j.webhook.id.as_str()).collect();
    got.sort();
    let mut want = vec![w.id.as_str(), w2.id.as_str()];
    want.sort();
    assert_eq!(got, want);
    assert_eq!(jobs[0].webhook.url, URL);
    assert_eq!(jobs[0].delivery.event, "note.added");
    let sending: Vec<_> = f
        .rows()
        .await
        .into_iter()
        .filter(|r| r.status == "sending")
        .collect();
    assert_eq!(sending.len(), 2);
    assert_eq!(
        sending[0].lease_until.as_deref(),
        Some(to_iso(now + 30_000).as_str())
    );
    assert!(f.svc.claim_due(now, 10, 30_000).await.unwrap().is_empty());
    assert!(f.svc.claim_due(now, 0, 30_000).await.unwrap().is_empty());
}

// Ported from webhooks.test.ts "recordAttempt: success resets consecutiveFailures"
#[tokio::test]
async fn record_attempt_success_resets_consecutive_failures() {
    let f = fx().await;
    let w = f.queued(1).await;
    f.sql(&format!(
        "UPDATE webhooks SET consecutive_failures = 3 WHERE id = '{}'",
        w.id
    ))
    .await;
    let job = f
        .svc
        .claim_due(ms_now() + 1000, 4, 30_000)
        .await
        .unwrap()
        .remove(0);
    let ok = AttemptResult {
        ok: true,
        response_status: Some(200),
        snippet: Some("ok".into()),
        duration_ms: 12,
        ..Default::default()
    };
    f.svc
        .record_attempt(&job.delivery.id, &ok, ms_now())
        .await
        .unwrap();
    let d = f.summary(&job.delivery.id).await;
    assert_eq!(d.status, DeliveryStatus::Success);
    assert_eq!(
        (d.attempts, d.response_status, d.duration_ms),
        (1, Some(200), Some(12))
    );
    assert_eq!(d.response_snippet.as_deref(), Some("ok"));
    assert_eq!((d.error, d.next_attempt_at), (None, None));
    let stored = f.rows().await.remove(0);
    assert_eq!(stored.lease_until, None);
    let hook = f.svc.must_get(&w.id).await.unwrap();
    assert_eq!(hook.consecutive_failures, 0);
    let last = hook.last_delivery.unwrap();
    assert_eq!(
        (last.status, last.response_status),
        (DeliveryStatus::Success, Some(200))
    );
}

// Ported from webhooks.test.ts "recordAttempt: a retryable failure schedules backoff; the 6th failure marks it failed"
#[tokio::test]
async fn a_retryable_failure_schedules_backoff_and_the_6th_marks_it_failed() {
    let f = fx().await;
    let w = f.queued(1).await;
    let id = f.ids().await.remove(0);
    let mut now = T0;
    let mut delays = Vec::new();
    for attempt in 1..=webhook_limits::MAX_ATTEMPTS {
        assert!(f.svc.claim_by_id(&id, now, 30_000).await.unwrap().is_some());
        f.svc
            .record_attempt(&id, &fail(500, "HTTP 500", true), now)
            .await
            .unwrap();
        let d = f.summary(&id).await;
        assert_eq!(d.attempts, i64::from(attempt));
        if attempt < webhook_limits::MAX_ATTEMPTS {
            assert_eq!(d.status, DeliveryStatus::Pending);
            let next = parse_ms(d.next_attempt_at.as_deref().unwrap()).unwrap();
            delays.push((next - now) as u64);
            now = next;
        } else {
            assert_eq!(d.status, DeliveryStatus::Failed);
            assert_eq!(
                (d.next_attempt_at, d.error.as_deref()),
                (None, Some("HTTP 500"))
            );
        }
    }
    // random() = 0.5 -> no jitter.
    assert_eq!(delays, WEBHOOK_RETRY_DELAYS_MS);
    assert_eq!(f.svc.must_get(&w.id).await.unwrap().consecutive_failures, 1);
}

// Ported from webhooks.test.ts "jitter stays within +-20 %"
#[tokio::test]
async fn jitter_stays_within_20_percent() {
    let f = fx().await;
    *f.random.lock().unwrap() = 0.0;
    assert_eq!(f.svc.retry_delay_ms(1, None), 8_000);
    *f.random.lock().unwrap() = 1.0;
    assert_eq!(f.svc.retry_delay_ms(1, None), 12_000);
    assert_eq!(
        f.svc.retry_delay_ms(9, None),
        (WEBHOOK_RETRY_DELAYS_MS[4] as f64 * 1.2).round() as u64
    );
}

// Ported from webhooks.test.ts "recordAttempt: Retry-After is honoured and clamped to [1 s, 30 min]"
#[tokio::test]
async fn retry_after_is_honoured_and_clamped() {
    let f = fx().await;
    f.queued(1).await;
    let id = f.ids().await.remove(0);
    for (retry_after, want) in [
        (42_000u64, 42_000i64),
        (10, 1_000),
        (5 * 3_600_000, 30 * 60_000),
    ] {
        f.svc.claim_by_id(&id, T0, 30_000).await.unwrap();
        let r = AttemptResult {
            retry_after_ms: Some(retry_after),
            ..fail(429, "HTTP 429", true)
        };
        f.svc.record_attempt(&id, &r, T0).await.unwrap();
        let next = parse_ms(f.summary(&id).await.next_attempt_at.as_deref().unwrap()).unwrap();
        assert_eq!(next - T0, want);
    }
}

// Ported from webhooks.test.ts "a non-retryable failure fails at once"
#[tokio::test]
async fn a_non_retryable_failure_fails_at_once() {
    let f = fx().await;
    f.queued(1).await;
    let id = f.ids().await.remove(0);
    f.svc.claim_by_id(&id, T0, 30_000).await.unwrap();
    f.svc
        .record_attempt(&id, &fail(404, "HTTP 404", false), T0)
        .await
        .unwrap();
    let d = f.summary(&id).await;
    assert_eq!((d.status, d.attempts), (DeliveryStatus::Failed, 1));
    assert_eq!(d.last_attempt_at.as_deref(), Some(to_iso(T0).as_str()));
}

// Ported from webhooks.test.ts "10 consecutive failures auto-disable, cancel pending and record webhook.disabled"
#[tokio::test]
async fn ten_consecutive_failures_auto_disable_cancel_pending_and_record_webhook_disabled() {
    let f = fx().await;
    let w = f.queued(12).await;
    let ids = f.ids().await;
    for id in ids.iter().take(webhook_limits::AUTO_DISABLE_AFTER as usize) {
        f.svc.claim_by_id(id, T0, 30_000).await.unwrap();
        f.svc
            .record_attempt(id, &fail(410, "HTTP 410", false), T0)
            .await
            .unwrap();
    }
    let hook = f.svc.must_get(&w.id).await.unwrap();
    assert!(!hook.enabled);
    assert_eq!(hook.consecutive_failures, 10);
    assert_eq!(hook.disabled_reason.as_deref(), Some(AUTO_DISABLE_REASON));
    let rows = f.rows().await;
    let tail: Vec<(&str, Option<&str>)> = rows[10..]
        .iter()
        .map(|r| (r.status.as_str(), r.error.as_deref()))
        .collect();
    assert_eq!(
        tail,
        [
            ("failed", Some(CANCELLED_ERROR)),
            ("failed", Some(CANCELLED_ERROR))
        ]
    );
    assert!(rows[10..].iter().all(|r| r.next_attempt_at.is_none()));
    let disabled = f
        .activity
        .list_for_project("p1", 50, None)
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.activity_type == at("webhook.disabled"))
        .unwrap();
    assert_eq!(disabled.agent_id, None);
    assert_eq!(
        Value::Object(disabled.payload),
        json!({"name": "hook", "reason": AUTO_DISABLE_REASON})
    );
    // Disabled: nothing new is queued, nothing is claimed.
    let before = f.rows().await.len();
    f.note("later").await;
    assert_eq!(f.rows().await.len(), before);
    assert!(
        f.svc
            .claim_due(ms_now() + 1000, 4, 30_000)
            .await
            .unwrap()
            .is_empty()
    );
}

// Ported from webhooks.test.ts "manual disable cancels pending deliveries"
#[tokio::test]
async fn manual_disable_cancels_pending_deliveries() {
    let f = fx().await;
    let w = f.queued(2).await;
    f.update(&w.id, json!({"enabled": false})).await;
    let got: Vec<(String, Option<String>)> = f
        .rows()
        .await
        .into_iter()
        .map(|r| (r.status, r.error))
        .collect();
    let want = ("failed".to_string(), Some(CANCELLED_ERROR.to_string()));
    assert_eq!(got, [want.clone(), want]);
}

// Ported from webhooks.test.ts "retryDelivery only from failed (409 otherwise, and while the webhook is disabled)"
#[tokio::test]
async fn retry_delivery_only_from_failed() {
    let f = fx().await;
    let w = f.queued(1).await;
    let id = f.ids().await.remove(0);
    assert!(matches!(
        f.svc.retry_delivery(&id).await,
        Err(AwmError::Conflict(_))
    ));
    f.svc.claim_by_id(&id, T0, 30_000).await.unwrap();
    f.svc
        .record_attempt(&id, &fail(400, "HTTP 400", false), T0)
        .await
        .unwrap();
    let retried = f.svc.retry_delivery(&id).await.unwrap();
    assert_eq!(retried.status, DeliveryStatus::Pending);
    assert_eq!(
        (retried.attempts, retried.error, retried.response_status),
        (0, None, None)
    );
    f.svc.claim_by_id(&id, T0, 30_000).await.unwrap();
    f.svc.record_attempt(&id, &ok_attempt(), T0).await.unwrap();
    assert_eq!(
        f.svc.retry_delivery(&id).await.unwrap_err(),
        AwmError::Conflict("Only failed deliveries can be retried (status: success)".into())
    );
    assert_eq!(
        f.svc.retry_delivery("nope").await.unwrap_err(),
        AwmError::NotFound("Webhook delivery not found: nope".into())
    );
    f.update(&w.id, json!({"enabled": false})).await;
    f.sql("UPDATE webhook_deliveries SET status = 'failed'")
        .await;
    assert_eq!(
        f.svc.retry_delivery(&id).await.unwrap_err(),
        AwmError::Conflict("Webhook is disabled".into())
    );
}

// Ported from webhooks.test.ts "queueCounts: pending includes sending, failed counted apart"
#[tokio::test]
async fn queue_counts_pending_includes_sending_failed_counted_apart() {
    let f = fx().await;
    let w = f.queued(0).await;
    let counts = |p, fl| QueueCounts {
        pending: p,
        failed: fl,
    };
    assert_eq!(f.svc.queue_counts().await.unwrap(), counts(0, 0));
    let ping = f.svc.enqueue_test(&w.id).await.unwrap();
    assert_eq!(f.svc.queue_counts().await.unwrap(), counts(1, 0));
    f.sql(&format!(
        "UPDATE webhook_deliveries SET status = 'sending' WHERE id = '{}'",
        ping.id
    ))
    .await;
    assert_eq!(f.svc.queue_counts().await.unwrap(), counts(1, 0));
    f.sql(&format!(
        "UPDATE webhook_deliveries SET status = 'failed' WHERE id = '{}'",
        ping.id
    ))
    .await;
    assert_eq!(f.svc.queue_counts().await.unwrap(), counts(0, 1));
}

// Ported from webhooks.test.ts "test deliveries (ping) work while disabled, are tried once and never count as failures"
#[tokio::test]
async fn test_deliveries_work_while_disabled_are_tried_once_and_never_count_as_failures() {
    let f = fx().await;
    let w = f.queued(0).await;
    f.update(&w.id, json!({"enabled": false})).await;
    let ping = f.svc.enqueue_test(&w.id).await.unwrap();
    assert_eq!(serde_json::to_value(ping.event).unwrap(), "ping");
    assert_eq!(
        (ping.status, ping.activity_id.clone()),
        (DeliveryStatus::Pending, None)
    );
    let env = serde_json::to_value(f.svc.get_delivery(&ping.id).await.unwrap().envelope).unwrap();
    assert_eq!(env["event"], "ping");
    assert_eq!(env["data"], json!({"message": "AWM test"}));
    assert_eq!(env["task"], Value::Null);
    let jobs = f.svc.claim_due(ms_now() + 1000, 4, 30_000).await.unwrap();
    assert_eq!(jobs[0].delivery.id, ping.id);
    f.svc
        .record_attempt(&ping.id, &fail(500, "HTTP 500", true), ms_now())
        .await
        .unwrap();
    let d = f.summary(&ping.id).await;
    assert_eq!((d.status, d.attempts), (DeliveryStatus::Failed, 1));
    assert_eq!(f.svc.must_get(&w.id).await.unwrap().consecutive_failures, 0);
    assert_eq!(
        f.svc.enqueue_test("nope").await.unwrap_err(),
        AwmError::NotFound("Webhook not found: nope".into())
    );
}

// Ported from webhooks.test.ts "recordAttempt for a deleted webhook is a no-op"
#[tokio::test]
async fn record_attempt_for_a_deleted_webhook_is_a_no_op() {
    let f = fx().await;
    let w = f.queued(1).await;
    let job = f
        .svc
        .claim_due(ms_now() + 1000, 4, 30_000)
        .await
        .unwrap()
        .remove(0);
    f.svc.delete(&w.id, &Actor::default()).await.unwrap();
    assert!(f.rows().await.is_empty());
    f.events.lock().unwrap().clear();
    f.svc
        .record_attempt(&job.delivery.id, &ok_attempt(), ms_now())
        .await
        .unwrap();
    assert!(f.events.lock().unwrap().is_empty());
}

// Ported from webhooks.test.ts "recoverExpiredLeases returns expired sending rows to pending; nextWakeAt reports due work"
#[tokio::test]
async fn recover_expired_leases_returns_expired_rows_to_pending_and_next_wake_reports_work() {
    let f = fx().await;
    f.queued(1).await;
    let now = ms_now() + 1000;
    let job = f.svc.claim_due(now, 4, 30_000).await.unwrap().remove(0);
    assert_eq!(f.svc.next_wake_at().await.unwrap(), Some(now + 30_000));
    assert_eq!(f.svc.recover_expired_leases(now + 10_000).await.unwrap(), 0);
    assert_eq!(f.svc.recover_expired_leases(now + 31_000).await.unwrap(), 1);
    let d = f.summary(&job.delivery.id).await;
    assert_eq!((d.status, d.attempts), (DeliveryStatus::Pending, 0));
    assert!(f.svc.next_wake_at().await.unwrap().unwrap() <= now);
    assert_eq!(f.rows().await[0].lease_until, None);
}

// Ported from webhooks.test.ts "prune keeps the newest 200 finished per webhook and drops those older than 7 days"
#[tokio::test]
async fn prune_keeps_the_newest_200_finished_per_webhook_and_drops_those_older_than_7_days() {
    let f = fx().await;
    let w = f.queued(0).await;
    let insert = |id: String, status: &str, ms_ago: i64| {
        format!(
            "INSERT INTO webhook_deliveries (id, webhook_id, project_id, event, envelope, status, created_at, updated_at) \
             VALUES ('{id}', '{}', 'p1', 'note.added', '{{}}', '{status}', '{}', '{}')",
            w.id,
            to_iso(T0 - ms_ago),
            to_iso(T0)
        )
    };
    for i in 0..250i64 {
        f.sql(&insert(format!("r{i:03}"), "success", 250_000 - i * 1000))
            .await;
    }
    f.sql(&insert("old".into(), "failed", 8 * 86_400_000)).await;
    f.sql(&insert("oldPending".into(), "pending", 8 * 86_400_000))
        .await;
    assert_eq!(f.svc.prune(T0).await.unwrap(), 51);
    let left: Vec<String> = awm_db::sqlx::query_scalar(
        "SELECT id FROM webhook_deliveries WHERE id LIKE 'r%' ORDER BY id",
    )
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(left.len(), webhook_limits::KEEP_PER_WEBHOOK as usize);
    assert_eq!(left[0], "r050");
    assert_eq!(
        f.scalar("SELECT COUNT(*) FROM webhook_deliveries WHERE id = 'oldPending'")
            .await,
        1
    );
}

// Ported from webhooks.test.ts "listDeliveries is newest first, filters by status and 404s for an unknown webhook"
#[tokio::test]
async fn list_deliveries_is_newest_first_filters_by_status_and_404s() {
    let f = fx().await;
    let w = f.queued(3).await;
    let q = |limit, status| ListDeliveriesQuery { limit, status };
    let list = f.svc.list_deliveries(&w.id, &q(2, None)).await.unwrap();
    let all = f.ids().await;
    assert_eq!(
        list.iter().map(|d| d.id.clone()).collect::<Vec<_>>(),
        [all[2].clone(), all[1].clone()]
    );
    assert!(
        f.svc
            .list_deliveries(&w.id, &q(50, Some(DeliveryStatus::Success)))
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        f.svc
            .list_deliveries("nope", &q(5, None))
            .await
            .unwrap_err(),
        AwmError::NotFound("Webhook not found: nope".into())
    );
    assert!(!serde_json::to_string(&list).unwrap().contains("envelope"));
}

// --- personal webhooks, digest, helpers

// Ported from webhooks.test.ts "personal webhooks need a signed-in user, ignore events, are skipped by the activity outbox and get routed notifications"
#[tokio::test]
async fn personal_webhooks_need_a_user_are_skipped_by_the_outbox_and_get_routed_notifications() {
    let f = fx().await;
    f.sql("INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('u1', 'Ola', 'h', 'member', 't')").await;
    let ola = RequestUser {
        id: "u1".into(),
        name: "Ola".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    assert!(matches!(
        f.try_create("p1", json!({"personal": true})).await,
        Err(AwmError::Conflict(m)) if m == "Personal webhooks need a signed-in user"
    ));
    assert!(validate_create_webhook(&create_input(json!({"events": []}))).is_err());
    assert!(
        validate_create_webhook(&create_input(json!({"events": [], "personal": true}))).is_ok()
    );

    let personal = run_as_user(
        Some(ola),
        f.svc.create(
            "p1",
            create_input(
                json!({"personal": true, "events": ["note.added"], "toStatuses": ["done"]}),
            ),
            &Actor::default(),
        ),
    )
    .await
    .unwrap();
    assert_eq!(personal.user_id.as_deref(), Some("u1"));
    assert_eq!(personal.user_name.as_deref(), Some("Ola"));
    assert!(personal.events.is_empty());
    assert_eq!(personal.to_statuses, None);
    let shared = f.create(json!({})).await;
    assert_eq!(
        (shared.user_id.clone(), shared.user_name.clone()),
        (None, None)
    );

    f.events.lock().unwrap().clear();
    f.rec(
        "task.status_changed",
        Some("t1"),
        Some("a1"),
        json!({"from": "todo", "to": "blocked"}),
    )
    .await;
    // The outbox skips the personal webhook; the router's channel queues the notification.
    let n = NotificationInput {
        task_id: Some("t1".into()),
        actor_agent_id: Some("a1".into()),
        actor_agent_name: Some("claude-code".into()),
        kind: "blocked".into(),
        title: "Fix login is blocked".into(),
        body: "by claude-code".into(),
        recipient_user_id: "u1".into(),
        recipient_user_name: "Ola".into(),
        reason: "watching".into(),
        ..Default::default()
    };
    assert_eq!(f.svc.enqueue_notification("p1", &n).await.unwrap(), 1);
    let other = NotificationInput {
        recipient_user_id: "nobody".into(),
        ..n.clone()
    };
    assert_eq!(f.svc.enqueue_notification("p1", &other).await.unwrap(), 0);

    let rows = f.rows().await;
    let mut got: Vec<(String, String)> = rows
        .iter()
        .map(|r| (r.webhook_id.clone(), r.event.clone()))
        .collect();
    got.sort();
    let mut want = vec![
        (shared.id.clone(), "task.status_changed".to_string()),
        (personal.id.clone(), "notification".to_string()),
    ];
    want.sort();
    assert_eq!(got, want);
    let notification = rows.iter().find(|r| r.event == "notification").unwrap();
    assert_eq!(notification.status, "pending");
    let env: Value = serde_json::from_str(&notification.envelope).unwrap();
    assert_eq!(env["event"], "notification");
    assert_eq!(
        env["task"],
        json!({"id": "t1", "title": "Fix login", "status": "todo"})
    );
    assert_eq!(env["agent"], json!({"id": "a1", "name": "claude-code"}));
    assert_eq!(env["data"]["kind"], "blocked");
    assert_eq!(env["data"]["reason"], "watching");
    assert_eq!(env["data"]["recipient"], json!({"id": "u1", "name": "Ola"}));
    assert_eq!(env["url"], "http://awm.test/projects/p1/tasks/t1");
    assert!(f.changed_ids().contains(&personal.id));
}

// Covers `enqueueDigest` (no Node test in webhooks.test.ts; digest.test.ts exercises it through the digest service).
#[tokio::test]
async fn enqueue_digest_queues_a_project_digest_and_refuses_a_disabled_webhook() {
    let f = fx().await;
    let w = f.create(json!({})).await;
    let data = DigestDeliveryData {
        since: "2026-10-07T00:00:00.000Z".into(),
        until: "2026-10-08T00:00:00.000Z".into(),
        counts: Default::default(),
        markdown: "# Digest".into(),
    };
    let d = f.svc.enqueue_digest(&w.id, &data).await.unwrap();
    assert_eq!(serde_json::to_value(d.event).unwrap(), "project.digest");
    assert_eq!(d.status, DeliveryStatus::Pending);
    let env: Value = serde_json::from_str(&f.rows().await[0].envelope).unwrap();
    assert_eq!(env["data"]["markdown"], "# Digest");
    f.update(&w.id, json!({"enabled": false})).await;
    assert_eq!(
        f.svc.enqueue_digest(&w.id, &data).await.unwrap_err(),
        AwmError::Conflict("Webhook is disabled".into())
    );
}

// Deleting a webhook that a digest schedule names leaves a notice and a `project.changed` event.
#[tokio::test]
async fn deleting_a_digest_webhook_leaves_a_notice() {
    let f = fx().await;
    let w = f.create(json!({"name": "digest hook"})).await;
    f.sql(&format!(
        "INSERT INTO project_digests (project_id, cron, timezone, webhook_id, last_run_at, created_at, updated_at) \
         VALUES ('p1', '0 9 * * *', 'UTC', '{}', 't', 't', 't')",
        w.id
    ))
    .await;
    f.events.lock().unwrap().clear();
    f.svc.delete(&w.id, &Actor::default()).await.unwrap();
    let (reason, name): (String, String) = awm_db::sqlx::query_as(
        "SELECT reason, webhook_name FROM project_digest_notices WHERE project_id = 'p1'",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        (reason.as_str(), name.as_str()),
        ("webhook_deleted", "digest hook")
    );
    assert_eq!(f.scalar("SELECT COUNT(*) FROM project_digests").await, 0);
    assert!(
        f.events
            .lock()
            .unwrap()
            .contains(&ServerEvent::new(ServerEventType::ProjectChanged, "p1"))
    );
}

// Covers `maskWebhookUrl` of packages/shared (ported here: awm-shared has no Rust version).
#[test]
fn mask_webhook_url_cuts_path_and_query_secrets() {
    let m = |u: &str| mask_webhook_url(u);
    assert_eq!(
        m(URL),
        (
            "https://hooks.example.com/services/…XYZ1".to_string(),
            "hooks.example.com".to_string()
        )
    );
    assert_eq!(
        m("https://example.com"),
        ("https://example.com/".into(), "example.com".into())
    );
    assert_eq!(
        m("https://example.com/hook"),
        ("https://example.com/…".into(), "example.com".into())
    );
    assert_eq!(
        m("http://127.0.0.1:9/abcdefghij?x=1"),
        (
            "http://127.0.0.1:9/…?x=1".to_string(),
            "127.0.0.1:9".to_string()
        )
    );
    assert_eq!(m("not a url"), ("…".into(), String::new()));
}
