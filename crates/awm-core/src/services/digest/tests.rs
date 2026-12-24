//! Ported from `digest.test.ts` ("digest sprints", "digest.changes", "digest.build", "digest cost", "renderDigestMarkdown"
//! (its Markdown assertions on a built digest), "digest settings", "digest delivery", "digest by email"). The agents /
//! tasks / questions / sprints services that drive Node's fixtures are replaced by plain `INSERT`s with the timestamps
//! the Node test sets with its fake clock, and the activity rows the changelog replays (`task.created`,
//! `task.status_changed`, `links.changed`); the projects, webhooks, users and notification services are the real ones.

use super::*;
use crate::events::EventBus;
use crate::services::digest_markdown::render_digest_markdown;
use awm_db::Db;
use awm_shared::helpers::notify::{
    NotificationKindSetting, NotificationSettings, ProjectNotificationOverride,
};
use awm_shared::model_d::{CreateUserInput, UserRole};
use std::sync::Mutex;

const URL: &str = "https://hooks.example.com/services/T000/B000/secretTokenXYZ1";

struct Fx {
    ctx: ServiceContext,
    svc: Arc<DigestService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    clock: Arc<Mutex<DateTime<Utc>>>,
}

fn t(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
}

async fn fx() -> Fx {
    fx_with(false).await
}

/// `mail_on`: SMTP "configured" (the digest mails on).
async fn fx_with(mail_on: bool) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(Mutex::new(t("2026-10-05T08:00:00Z"))); // a Monday
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(DigestConfig {
            clock: Some(Arc::new(move || *c.lock().unwrap())),
            mail_enabled: Some(mail_on),
            prices: None,
        })
        .with_config(crate::services::webhooks::WebhooksConfig {
            settings: crate::services::webhooks::WebhooksSettings {
                allow_private: false,
                self_port: Some(4000),
                public_url: Some("http://awm.test".into()),
            },
            ..Default::default()
        })
        .start();
    let f = Fx {
        svc: services.get::<DigestService>(),
        ctx,
        services,
        events,
        clock,
    };
    for sql in [
        "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'DEMO', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
    ] {
        f.sql(sql).await;
    }
    f
}

impl Fx {
    async fn sql(&self, sql: impl Into<String>) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.into()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn count(&self, sql: &str) -> i64 {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn strings(&self, sql: &str) -> Vec<String> {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .fetch_all(self.ctx.db.pool())
            .await
            .unwrap()
    }

    fn at(&self, s: &str) {
        *self.clock.lock().unwrap() = t(s);
    }

    fn types(&self) -> Vec<ServerEventType> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.r#type)
            .collect()
    }

    async fn agent(&self, id: &str, name: &str, project: &str) {
        self.sql(format!(
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('{id}', '{name}', '{project}', 't', 't')"
        ))
        .await;
    }

    /// A task of `p1` created at `created`; `set` extra column assignments.
    async fn task(&self, id: &str, title: &str, status: &str, created: &str, set: &str) {
        let number = self.count("SELECT COUNT(*) + 1 FROM tasks").await;
        self.sql(format!(
            "INSERT INTO tasks (id, project_id, title, status, number, created_at, updated_at) VALUES ('{id}', 'p1', '{title}', '{status}', {number}, '{created}', '{created}')"
        ))
        .await;
        if !set.is_empty() {
            self.sql(format!("UPDATE tasks SET {set} WHERE id = '{id}'"))
                .await;
        }
        self.act(
            id,
            "task.created",
            &format!(r#"{{"title":"x","status":"{status}"}}"#),
            created,
            None,
        )
        .await;
    }

    /// An activity row of `p1` (`who` = the agent id and name).
    async fn act(&self, task: &str, ty: &str, payload: &str, at: &str, who: Option<(&str, &str)>) {
        let (aid, aname) = who.map_or(("NULL".to_string(), "NULL".to_string()), |(i, n)| {
            (format!("'{i}'"), format!("'{n}'"))
        });
        let task = if task.is_empty() {
            "NULL".to_string()
        } else {
            format!("'{task}'")
        };
        self.sql(format!(
            "INSERT INTO activity (id, project_id, task_id, type, payload, created_at, agent_id, agent_name) VALUES ('{}', 'p1', {task}, '{ty}', '{}', '{at}', {aid}, {aname})",
            crate::util::new_id(),
            payload.replace('\'', "''")
        ))
        .await;
    }

    async fn moved(&self, task: &str, from: &str, to: &str, at: &str, who: Option<(&str, &str)>) {
        self.act(
            task,
            "task.status_changed",
            &format!(r#"{{"from":"{from}","to":"{to}"}}"#),
            at,
            who,
        )
        .await;
    }

    async fn step(&self, id: &str, task: &str, title: &str, status: &str, pos: i64, set: &str) {
        self.sql(format!(
            "INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES ('{id}', '{task}', '{title}', '{status}', {pos}, 't', 't')"
        ))
        .await;
        if !set.is_empty() {
            self.sql(format!("UPDATE subtasks SET {set} WHERE id = '{id}'"))
                .await;
        }
    }

    async fn entry(&self, task: &str, subtask: Option<&str>, body: &str, at: &str) {
        let sub = subtask.map_or("NULL".to_string(), |s| format!("'{s}'"));
        self.sql(format!(
            "INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES ('{}', '{task}', {sub}, '{body}', '{at}')",
            crate::util::new_id()
        ))
        .await;
    }

    async fn question(&self, id: &str, task: &str, text: &str, at: &str, by: &str) {
        self.sql(format!(
            "INSERT INTO questions (id, project_id, task_id, asked_by_agent_id, question, status, created_at, updated_at) VALUES ('{id}', 'p1', '{task}', {by}, '{text}', 'open', '{at}', '{at}')"
        ))
        .await;
    }

    /// A week of synthetic history in project "demo", all before `2026-10-05T08:00Z` (`seedWeek`).
    async fn seed_week(&self) {
        let alice = Some(("a1", "alice"));
        let bob = Some(("a2", "bob"));
        self.agent("a2", "bob", "p1").await;
        self.agent("a3", "carol", "p1").await;
        // before the window
        self.task("old", "Old task", "done", "2026-09-28T09:00:00.000Z", "")
            .await;
        self.moved("old", "todo", "done", "2026-09-28T09:00:00.000Z", None)
            .await;
        self.task(
            "shipped",
            "Ship login",
            "done",
            "2026-10-01T09:00:00.000Z",
            r#"assigned_agent_id = 'a1', commits = '["abc1234","def5678"]', summary = '{"changed":"Login shipped.","files":[],"remaining":"docs","agentId":null,"agentName":null,"createdAt":"t"}'"#,
        )
        .await;
        self.step("shipped-s1", "shipped", "api", "done", 0, "")
            .await;
        self.moved(
            "shipped",
            "todo",
            "in_progress",
            "2026-10-01T09:00:00.000Z",
            alice,
        )
        .await;
        self.act(
            "shipped",
            "links.changed",
            r#"{"added":{"commits":["abc1234","def5678"]}}"#,
            "2026-10-01T09:00:00.000Z",
            alice,
        )
        .await;
        self.moved(
            "shipped",
            "in_progress",
            "done",
            "2026-10-02T09:00:00.000Z",
            alice,
        )
        .await;
        self.task(
            "blocked",
            "Migrate DB",
            "blocked",
            "2026-10-03T09:00:00.000Z",
            "assigned_agent_id = 'a2', updated_at = '2026-10-03T09:00:00.000Z'",
        )
        .await;
        self.step("dump", "blocked", "dump", "todo", 0, "").await;
        self.step("restore", "blocked", "restore", "blocked", 1, "")
            .await;
        self.entry(
            "blocked",
            None,
            "waiting for the DBA",
            "2026-10-03T09:00:00.000Z",
        )
        .await;
        self.entry(
            "blocked",
            Some("restore"),
            "no staging access",
            "2026-10-03T09:00:00.000Z",
        )
        .await;
        self.moved(
            "blocked",
            "todo",
            "blocked",
            "2026-10-03T09:00:00.000Z",
            bob,
        )
        .await;
        self.task(
            "asked",
            "Pick a framework",
            "todo",
            "2026-10-03T09:00:00.000Z",
            "",
        )
        .await;
        self.question(
            "q1",
            "asked",
            "React or Vue?",
            "2026-10-03T09:00:00.000Z",
            "'a1'",
        )
        .await;
        self.task(
            "orphan",
            "Abandoned",
            "in_progress",
            "2026-10-04T09:00:00.000Z",
            "assigned_agent_id = 'a3'",
        )
        .await;
        self.moved(
            "orphan",
            "todo",
            "in_progress",
            "2026-10-04T09:00:00.000Z",
            Some(("a3", "carol")),
        )
        .await;
        self.sql("UPDATE agents SET stale_at = '2026-10-04T12:00:00.000Z' WHERE id = 'a3'")
            .await;
        self.at("2026-10-05T08:00:00Z");
    }

    async fn build(&self, since: Option<&str>, until: Option<&str>) -> ProjectDigest {
        self.try_build(since, until).await.unwrap()
    }

    async fn try_build(
        &self,
        since: Option<&str>,
        until: Option<&str>,
    ) -> Result<ProjectDigest, AwmError> {
        let d = self
            .svc
            .build(
                "p1",
                &DigestWindow {
                    since: since.map(Into::into),
                    until: until.map(Into::into),
                },
                None,
            )
            .await?;
        // `ProjectDigestSchema.parse(d)` equals `d`: it survives its own JSON.
        let back: ProjectDigest =
            serde_json::from_value(serde_json::to_value(&d).unwrap()).unwrap();
        assert_eq!(back, d);
        Ok(d)
    }

    async fn hook(&self, name: &str) -> String {
        self.hook_in("p1", name, &["task.status_changed"]).await
    }

    async fn hook_in(&self, project: &str, name: &str, events: &[&str]) -> String {
        let input =
            serde_json::from_value(json!({"name": name, "url": URL, "events": events})).unwrap();
        self.services
            .get::<WebhooksService>()
            .create(project, input, &Actor::default())
            .await
            .unwrap()
            .id
    }

    async fn envelope(&self, delivery_id: &str) -> Value {
        let s: String =
            awm_db::query_scalar("SELECT envelope::text FROM webhook_deliveries WHERE id = ?")
                .bind(delivery_id)
                .fetch_one(self.ctx.db.pool())
                .await
                .unwrap();
        serde_json::from_str(&s).unwrap()
    }

    async fn set(
        &self,
        cron: &str,
        tz: Option<&str>,
        webhook: &str,
    ) -> Result<ProjectDigestSettings, AwmError> {
        self.set_as(cron, tz, webhook, &Actor::default()).await
    }

    async fn set_as(
        &self,
        cron: &str,
        tz: Option<&str>,
        webhook: &str,
        actor: &Actor,
    ) -> Result<ProjectDigestSettings, AwmError> {
        let input = SetProjectDigestInput {
            cron: cron.into(),
            timezone: tz.map(Into::into),
            webhook_id: webhook.into(),
        };
        self.svc.set_settings("p1", &input, actor).await
    }

    async fn send(&self, over: Value) -> Result<WebhookDelivery, AwmError> {
        self.svc
            .send_now("p1", &serde_json::from_value(over).unwrap())
            .await
    }

    async fn run(&self, at: &str) -> DigestRunResult {
        self.svc.run_due(Some(t(at))).await.unwrap()
    }

    async fn settings(&self) -> ProjectDigestSettings {
        self.svc.get_settings("p1").await.unwrap().unwrap()
    }

    async fn digest_mails(&self) -> Vec<(String, String, String, String, String)> {
        awm_db::query_as(
            "SELECT id, user_id, to_email, project_id, status FROM mail_deliveries WHERE kind = 'digest' ORDER BY rowid",
        )
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }
}

fn titles<T>(s: &DigestSection<T>, f: impl Fn(&T) -> &str) -> Vec<String> {
    s.items.iter().map(|i| f(i).to_string()).collect()
}

fn md(d: &ProjectDigest) -> String {
    render_digest_markdown(d)
}

fn is_invalid(e: AwmError) {
    assert!(matches!(e, AwmError::InvalidInput(_)), "{e:?}");
}

fn is_not_found(e: AwmError) {
    assert!(matches!(e, AwmError::NotFound { .. }), "{e:?}");
}

fn is_conflict(e: AwmError) {
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
}

// --- digest sprints

// Ported from digest.test.ts "reports the active sprint and the sprints completed in the window"
#[tokio::test]
async fn reports_the_active_sprint_and_the_sprints_completed_in_the_window() {
    let f = fx().await;
    let empty = f.build(None, None).await;
    assert_eq!(empty.active_sprint, None);
    assert_eq!(
        (
            empty.completed_sprints.total,
            empty.completed_sprints.items.len()
        ),
        (0, 0)
    );
    f.sql(r#"INSERT INTO sprints (id, project_id, name, start_date, end_date, state, started_at, completed_at, completed_stats, created_at, updated_at) VALUES
        ('s1', 'p1', 'S1', '2026-10-01', '2026-10-04', 'completed', '2026-10-01T09:00:00.000Z', '2026-10-04T09:00:00.000Z',
         '{"total":2,"done":1,"open":1,"estimatedMinutes":60,"doneMinutes":60,"unestimated":1,"carriedOver":1,"openTasks":"backlog","toSprintId":null}', 't', 't'),
        ('s2', 'p1', 'S2', '2026-10-05', '2026-10-06', 'active', '2026-10-05T08:00:00.000Z', NULL, NULL, 't', 't')"#)
        .await;
    let d = f.build(None, None).await;
    let a = d.active_sprint.as_ref().unwrap();
    assert_eq!(
        (a.name.as_str(), a.end_date.as_str(), a.days_left),
        ("S2", "2026-10-06", 2)
    );
    assert_eq!(d.completed_sprints.total, 1);
    let s = &d.completed_sprints.items[0];
    assert_eq!(
        (
            s.name.as_str(),
            s.stats.stats.done,
            s.stats.stats.total,
            s.stats.carried_over
        ),
        ("S1", 1, 2, 1)
    );
    let m = md(&d);
    assert!(m.contains("## Sprint S2"));
    assert!(m.contains("ends 2026-10-06 (2 days left): 0/0 tasks, 0h of 0h estimated"));
    assert!(m.contains("## Sprints completed (1)"));
    assert!(m.contains("**S1** — 1/2 tasks done, 1 carried over"));
    assert!(!m.contains("Nothing to report"));
    assert_eq!(
        f.build(Some("2026-01-01"), Some("2026-01-02"))
            .await
            .completed_sprints
            .total,
        0
    );
}

// --- digest.changes

// Ported from digest.test.ts "counts the window and the previous window of the same length with the digest numbers"
#[tokio::test]
async fn changes_count_the_window_and_the_previous_window_with_the_digest_numbers() {
    let f = fx().await;
    f.seed_week().await;
    let now = t("2026-10-05T08:00:00Z").timestamp_millis();
    let c = f
        .svc
        .changes("p1", Some("2026-10-03T08:00:00Z"), Some(now))
        .await
        .unwrap();
    assert_eq!(
        (
            c.project_id.as_str(),
            c.since.as_str(),
            c.until.as_str(),
            c.previous_since.as_str()
        ),
        (
            "p1",
            "2026-10-03T08:00:00.000Z",
            "2026-10-05T08:00:00.000Z",
            "2026-10-01T08:00:00.000Z"
        )
    );
    // The shipped task closed on 10-02 (previous window), the question was asked on 10-03 (this one).
    assert_eq!((c.done.current, c.done.previous), (0.0, Some(1.0)));
    assert_eq!(
        (c.new_questions.current, c.new_questions.previous),
        (1.0, Some(0.0))
    );
    let d = f
        .svc
        .build(
            "p1",
            &DigestWindow {
                since: Some(c.since.clone()),
                until: Some(c.until.clone()),
            },
            Some(now),
        )
        .await
        .unwrap();
    assert_eq!(c.done.current, f64::from(d.closed.total));
    assert_eq!(
        (c.blocked.current, c.blocked.previous),
        (f64::from(d.blocked.total), None)
    );
    assert_eq!(
        (c.in_review.current, c.in_review.previous),
        (f64::from(d.in_review.total), None)
    );
    assert_eq!(
        (c.orphaned.current, c.orphaned.previous),
        (f64::from(d.orphaned.total), None)
    );
    assert_eq!(c.orphaned.current, 1.0);
    assert_eq!(
        (c.cost_usd.current, c.cost_usd.previous),
        (d.cost_usd.flatten().unwrap_or(0.0), Some(0.0))
    );
    let wide = f
        .svc
        .changes("p1", Some("2026-10-01T00:00:00Z"), Some(now))
        .await
        .unwrap();
    assert_eq!(wide.done.current, 1.0);
}

// Ported from digest.test.ts "defaults to the last 24 hours and rejects a future or too old since"
#[tokio::test]
async fn changes_default_to_the_last_24_hours_and_reject_a_future_or_too_old_since() {
    let f = fx().await;
    let c = f.svc.changes("p1", None, None).await.unwrap();
    assert_eq!(c.until, "2026-10-05T08:00:00.000Z");
    assert_eq!(c.since, "2026-10-04T08:00:00.000Z");
    assert_eq!(c.previous_since, "2026-10-03T08:00:00.000Z");
    is_invalid(
        f.svc
            .changes("p1", Some("2026-10-06T00:00:00Z"), None)
            .await
            .unwrap_err(),
    );
    is_invalid(
        f.svc
            .changes("p1", Some("2026-09-04T00:00:00Z"), None)
            .await
            .unwrap_err(),
    );
    is_invalid(
        f.svc
            .changes("p1", Some("not a date"), None)
            .await
            .unwrap_err(),
    );
    assert_eq!(
        f.svc
            .changes("p1", Some("2026-09-05T08:00:00Z"), None)
            .await
            .unwrap()
            .since,
        "2026-09-05T08:00:00.000Z"
    );
    is_not_found(f.svc.changes("nope", None, None).await.unwrap_err());
}

// --- digest.build

// Ported from digest.test.ts "reports closed, opened, blocked, questions, orphaned and agents for the window (fixed clock)"
#[tokio::test]
async fn reports_closed_opened_blocked_questions_orphaned_and_agents_for_the_window() {
    let f = fx().await;
    f.seed_week().await;
    let d = f.build(Some("2026-09-29"), Some("2026-10-05")).await;
    assert_eq!(d.since, "2026-09-29T00:00:00.000Z");
    assert_eq!(d.until, "2026-10-06T00:00:00.000Z"); // date-only until = start of the next day (exclusive)
    assert_eq!(d.generated_at, "2026-10-05T08:00:00.000Z");

    assert_eq!(d.closed.total, 1);
    let c = &d.closed.items[0];
    assert_eq!(
        (
            c.title.as_str(),
            c.completed_at.as_str(),
            c.completed_by.as_deref(),
            c.summary.as_deref(),
            c.remaining.as_str(),
            c.commits
        ),
        (
            "Ship login",
            "2026-10-02T09:00:00.000Z",
            Some("alice"),
            Some("Login shipped."),
            "docs",
            2
        )
    );
    assert_eq!(
        titles(&d.opened, |t| &t.title),
        ["Abandoned", "Pick a framework", "Migrate DB", "Ship login"]
    );
    assert_eq!(d.opened.total, 4);

    let b: Vec<_> = d
        .blocked
        .items
        .iter()
        .map(|b| {
            (
                b.title.as_str(),
                b.subtask_id.is_some(),
                b.reason.as_deref(),
                b.agent_name.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        b,
        [
            (
                "Migrate DB",
                false,
                Some("waiting for the DBA"),
                Some("bob")
            ),
            ("restore", true, Some("no staging access"), Some("bob"))
        ]
    );
    assert_eq!(d.blocked.items[1].task_title, "Migrate DB");
    assert_eq!(d.questions.items.len(), 1);
    let q = &d.questions.items[0];
    assert_eq!(
        (
            q.task_title.as_str(),
            q.question.as_str(),
            q.asked_by.as_deref()
        ),
        ("Pick a framework", "React or Vue?", Some("alice"))
    );
    let o = &d.orphaned.items;
    assert_eq!(o.len(), 1);
    assert_eq!(
        (
            o[0].title.as_str(),
            o[0].agent_name.as_str(),
            o[0].stale_since.as_str()
        ),
        ("Abandoned", "carol", "2026-10-04T12:00:00.000Z")
    );

    let by = |n: &str| d.agents.items.iter().find(|a| a.name == n).unwrap();
    assert_eq!((by("alice").tasks_closed, by("alice").commits), (1, 2));
    assert!(by("alice").changes > 0);
    assert_eq!((by("bob").tasks_closed, by("bob").commits), (0, 0));
    let counts: Vec<u32> = [
        Status::Todo,
        Status::InProgress,
        Status::InReview,
        Status::Blocked,
        Status::Done,
    ]
    .iter()
    .map(|s| d.status_counts[s])
    .collect();
    assert_eq!(counts, [1, 1, 0, 1, 2]);
}

// Ported from digest.test.ts "excludes what happened outside the window and defaults to the 7 days before now"
#[tokio::test]
async fn excludes_what_happened_outside_the_window_and_defaults_to_the_7_days_before_now() {
    let f = fx().await;
    f.seed_week().await;
    let d = f.build(Some("2026-10-02"), Some("2026-10-02")).await;
    assert_eq!(titles(&d.closed, |t| &t.title), ["Ship login"]);
    assert_eq!(d.opened.total, 0);
    let dflt = f.build(None, None).await;
    assert_eq!(
        (dflt.since.as_str(), dflt.until.as_str()),
        ("2026-09-28T08:00:00.000Z", "2026-10-05T08:00:00.000Z")
    );
    assert_eq!(dflt.closed.total, 2);
}

// Ported from digest.test.ts "caps the lists at DIGEST_LIMITS.listMax and clips long text, total keeps counting"
#[tokio::test]
async fn caps_the_lists_and_clips_long_text_while_the_total_keeps_counting() {
    let f = fx().await;
    for i in 0..LIST_MAX + 5 {
        f.task(
            &format!("t{i}"),
            &format!("Task {i}"),
            "todo",
            "2026-10-05T07:00:00.000Z",
            "",
        )
        .await;
    }
    f.task("long", "Long", "todo", "2026-10-05T07:00:00.000Z", "")
        .await;
    f.question(
        "ql",
        "long",
        &"q".repeat(1000),
        "2026-10-05T07:00:00.000Z",
        "NULL",
    )
    .await;
    f.at("2026-10-05T08:00:01Z"); // the window ends before `until` (half-open)
    let d = f.build(None, None).await;
    assert_eq!(d.opened.total as usize, LIST_MAX + 6);
    assert_eq!(d.opened.items.len(), LIST_MAX);
    assert_eq!(
        d.questions.items[0].question.encode_utf16().count(),
        digest_limits::TEXT_MAX
    );
    assert!(md(&d).contains("- … and 6 more tasks"));
}

// Ported from digest.test.ts "bounds the blocked section: capped list, true total, reasons only for the shown items"
#[tokio::test]
async fn bounds_the_blocked_section_to_a_capped_list_with_the_true_total() {
    let f = fx().await;
    for i in 0..LIST_MAX + 3 {
        let id = format!("b{i}");
        f.task(
            &id,
            &format!("Stuck {i}"),
            "blocked",
            "2026-10-05T07:00:00.000Z",
            "",
        )
        .await;
        f.entry(&id, None, &format!("old {i}"), "2026-10-05T07:00:01.000Z")
            .await;
        f.entry(&id, None, &format!("why {i}"), "2026-10-05T07:00:02.000Z")
            .await;
    }
    let d = f.build(None, None).await;
    assert_eq!(d.blocked.total as usize, LIST_MAX + 3);
    assert_eq!(d.blocked.items.len(), LIST_MAX);
    assert!(
        d.blocked
            .items
            .iter()
            .all(|b| b.reason.as_deref().is_some_and(|r| r.starts_with("why ")))
    );
    assert!(md(&d).contains("- … and 3 more blocked items"));
}

// Ported from digest.test.ts "windows are half-open [since, until): an instant on the edge belongs to exactly one window"
#[tokio::test]
async fn windows_are_half_open_so_an_edge_instant_belongs_to_exactly_one_window() {
    let f = fx().await;
    f.task(
        "edge",
        "On the edge",
        "todo",
        "2026-10-01T00:00:00.000Z",
        "",
    )
    .await;
    let first = f
        .build(Some("2026-09-24T00:00:00Z"), Some("2026-10-01T00:00:00Z"))
        .await;
    let second = f
        .build(Some("2026-10-01T00:00:00Z"), Some("2026-10-08T00:00:00Z"))
        .await;
    assert!(first.opened.items.is_empty());
    assert_eq!(titles(&second.opened, |t| &t.title), ["On the edge"]);
    assert_eq!(first.agents.total + second.agents.total, 0);
    // A date-only until is the whole day (the next midnight, exclusive).
    f.task("late", "Late", "todo", "2026-10-02T23:59:59.999Z", "")
        .await;
    let day = f.build(Some("2026-10-02"), Some("2026-10-02")).await;
    assert_eq!(day.until, "2026-10-03T00:00:00.000Z");
    assert_eq!(titles(&day.opened, |t| &t.title), ["Late"]);
    // since === until is an empty window, not an error.
    assert_eq!(
        f.build(Some("2026-10-01T00:00:00Z"), Some("2026-10-01T00:00:00Z"))
            .await
            .opened
            .total,
        0
    );
}

// Ported from digest.test.ts "a task closed exactly at until is not in that window but in the next one"
#[tokio::test]
async fn a_task_closed_exactly_at_until_is_in_the_next_window() {
    let f = fx().await;
    f.task(
        "edge",
        "Done on the edge",
        "done",
        "2026-10-03T00:00:00.000Z",
        "",
    )
    .await;
    f.moved("edge", "todo", "done", "2026-10-03T00:00:00.000Z", None)
        .await;
    assert_eq!(
        f.build(Some("2026-09-26T00:00:00Z"), Some("2026-10-03T00:00:00Z"))
            .await
            .closed
            .total,
        0
    );
    assert_eq!(
        f.build(Some("2026-10-03T00:00:00Z"), Some("2026-10-10T00:00:00Z"))
            .await
            .closed
            .total,
        1
    );
}

// Ported from digest.test.ts "is read-only (no activity, no events) and rejects since after until / unknown projects"
#[tokio::test]
async fn build_is_read_only_and_rejects_since_after_until_and_unknown_projects() {
    let f = fx().await;
    f.seed_week().await;
    let before = f.count("SELECT COUNT(*) FROM activity").await;
    f.events.lock().unwrap().clear();
    f.build(None, None).await;
    assert_eq!(f.count("SELECT COUNT(*) FROM activity").await, before);
    assert!(f.types().is_empty());
    is_invalid(
        f.try_build(Some("2026-10-06"), Some("2026-10-01"))
            .await
            .unwrap_err(),
    );
    let e = f
        .svc
        .build("nope", &DigestWindow::default(), None)
        .await
        .unwrap_err();
    is_not_found(e);
}

// Ported from digest.test.ts "lists tasks in review (review gate): bounded, with the handoff, never as orphaned; Markdown, Slack and Discord show them"
// (the digest part: the list, its order, the status count, the Markdown and the delivery counts; the Slack / Discord
// renderers are the webhooks service's)
#[tokio::test]
async fn lists_tasks_in_review_bounded_with_the_handoff_and_never_as_orphaned() {
    let f = fx().await;
    for i in 0..LIST_MAX + 2 {
        let day = 1 + (i % 3);
        let at = format!("2026-10-0{day}T0{}:00:00.000Z", i % 10);
        f.task(
            &format!("r{i}"),
            &format!("Review {i}"),
            "in_review",
            &at,
            &format!(
                r#"assigned_agent_id = 'a1', updated_at = '{at}', summary = '{{"changed":"Built feature {i}.","files":[],"remaining":"","agentId":null,"agentName":null,"createdAt":"t"}}'"#
            ),
        )
        .await;
    }
    // The agent goes stale: its tasks in review are finished work, not orphaned.
    f.sql("UPDATE agents SET stale_at = '2026-10-04T12:00:00.000Z' WHERE id = 'a1'")
        .await;
    let d = f.build(None, None).await;
    assert_eq!(d.in_review.total as usize, LIST_MAX + 2);
    assert_eq!(d.in_review.items.len(), LIST_MAX);
    let first = &d.in_review.items[0];
    assert_eq!(first.agent_name.as_deref(), Some("alice"));
    assert!(
        first
            .summary
            .as_deref()
            .is_some_and(|s| s.starts_with("Built feature "))
    );
    // Longest waiting first.
    let waited: Vec<_> = d
        .in_review
        .items
        .iter()
        .map(|i| i.updated_at.clone())
        .collect();
    let mut sorted = waited.clone();
    sorted.sort();
    assert_eq!(waited, sorted);
    assert_eq!(d.orphaned.total, 0);
    assert_eq!(d.status_counts[&Status::InReview] as usize, LIST_MAX + 2);

    let m = md(&d);
    assert!(m.contains(&format!("## In review ({})", LIST_MAX + 2)));
    assert!(m.contains(&format!("in review {}", LIST_MAX + 2)));
    assert!(m.contains("- … and 2 more tasks"));
    assert_eq!(
        digest_delivery_data(&d).counts.in_review as usize,
        LIST_MAX + 2
    );
}

// Ported from digest.test.ts "review gate: closed credit goes to the submitting agent, waiting since = the move to in_review, no blocked steps of reviewed tasks"
#[tokio::test]
async fn review_gate_credits_the_submitter_and_waits_since_the_move_to_in_review() {
    let f = fx().await;
    let alice = Some(("a1", "alice"));
    f.task(
        "gated",
        "Gated",
        "done",
        "2026-09-30T09:00:00.000Z",
        "assigned_agent_id = 'a1'",
    )
    .await;
    f.step("gs", "gated", "step", "todo", 0, "").await;
    f.moved(
        "gated",
        "todo",
        "in_progress",
        "2026-09-30T09:00:00.000Z",
        alice,
    )
    .await;
    f.moved(
        "gated",
        "in_progress",
        "in_review",
        "2026-09-30T10:00:00.000Z",
        alice,
    )
    .await; // before the window
    f.moved(
        "gated",
        "in_review",
        "done",
        "2026-10-02T10:00:00.000Z",
        None,
    )
    .await; // the human approves inside the window
    f.task(
        "waiting",
        "Waiting",
        "in_review",
        "2026-10-01T09:00:00.000Z",
        "assigned_agent_id = 'a1', updated_at = '2026-10-03T10:00:00.000Z'",
    )
    .await;
    f.step("ws", "waiting", "flaky", "blocked", 0, "").await;
    f.moved(
        "waiting",
        "todo",
        "in_progress",
        "2026-10-01T09:00:00.000Z",
        alice,
    )
    .await;
    f.moved(
        "waiting",
        "in_progress",
        "in_review",
        "2026-10-01T10:00:00.000Z",
        alice,
    )
    .await;

    let d = f.build(Some("2026-10-02"), Some("2026-10-04")).await;
    assert_eq!(d.closed.items.len(), 1);
    let c = &d.closed.items[0];
    assert_eq!(
        (
            c.title.as_str(),
            c.completed_at.as_str(),
            c.completed_by.as_deref()
        ),
        ("Gated", "2026-10-02T10:00:00.000Z", Some("alice"))
    );
    assert!(d.agents.items.contains(&DigestAgent {
        agent_id: "a1".into(),
        name: "alice".into(),
        changes: 0,
        tasks_closed: 1,
        commits: 0
    }));
    assert_eq!(d.in_review.items.len(), 1);
    let w = &d.in_review.items[0];
    assert_eq!(
        (
            w.title.as_str(),
            w.waiting_since.as_str(),
            w.updated_at.as_str()
        ),
        (
            "Waiting",
            "2026-10-01T10:00:00.000Z",
            "2026-10-03T10:00:00.000Z"
        )
    );
    assert!(md(&d).contains("waiting since 2026-10-01 10:00"));
    assert_eq!((d.blocked.total, d.blocked.items.len()), (0, 0));
    // Sent back: the step's blocker shows again.
    f.sql("UPDATE tasks SET status = 'in_progress' WHERE id = 'waiting'")
        .await;
    assert_eq!(f.build(None, None).await.blocked.total, 1);
}

// Ported from digest.test.ts "leaves the review gate out for a project without tasks in review"
#[tokio::test]
async fn leaves_the_review_gate_out_for_a_project_without_tasks_in_review() {
    let f = fx().await;
    f.seed_week().await;
    let d = f.build(Some("2026-09-29"), Some("2026-10-05")).await;
    assert_eq!((d.in_review.total, d.in_review.items.len()), (0, 0));
    assert!(!md(&d).to_lowercase().contains("in review"));
}

// Ported from digest.test.ts "ignores trashed and archived tasks in the board sections"
#[tokio::test]
async fn ignores_trashed_and_archived_tasks_in_the_board_sections() {
    let f = fx().await;
    f.task("gone", "Gone", "blocked", "2026-10-05T07:00:00.000Z", "")
        .await;
    assert_eq!(f.build(None, None).await.blocked.total, 1);
    f.sql("UPDATE tasks SET deleted_at = '2026-10-05T07:30:00.000Z' WHERE id = 'gone'")
        .await;
    let d = f.build(None, None).await;
    assert_eq!((d.blocked.total, d.opened.total), (0, 0));
    f.task(
        "arch",
        "Archived",
        "blocked",
        "2026-10-05T07:00:00.000Z",
        "archived_at = '2026-10-05T07:30:00.000Z'",
    )
    .await;
    assert_eq!(f.build(None, None).await.blocked.total, 0);
}

// Ported from digest.test.ts "embeds the live board review only when the project has review settings (JSON, Markdown, delivery counts)"
#[tokio::test]
async fn embeds_the_live_board_review_only_when_the_project_has_review_settings() {
    let f = fx().await;
    f.task(
        "thin",
        "Thin *todo*",
        "todo",
        "2026-10-05T07:00:00.000Z",
        "",
    )
    .await;
    let without = f.build(None, None).await;
    assert_eq!(without.review, Some(None));
    assert!(!md(&without).contains("Board review"));
    assert_eq!(digest_delivery_data(&without).counts.review_findings, 0);
    let input = serde_json::from_value(json!({"enabled": false})).unwrap();
    f.services
        .get::<ReviewService>()
        .set_settings("p1", &input, &Actor::default())
        .await
        .unwrap();
    let d = f.build(None, None).await;
    let r = d.review.clone().flatten().unwrap();
    assert_eq!((r.total, r.counts["thin_todo"]), (1, 1));
    let m = md(&d);
    assert!(m.contains("## Board review (1)"));
    assert!(m.contains("- **Thin \\*todo\\*** (thin todo, 0 d): no description, 0 steps (min 2)"));
    assert_eq!(digest_delivery_data(&d).counts.review_findings, 1);
}

// Ported from digest.test.ts "lists overdue open tasks, most overdue first, capped with a true total; Markdown and delivery counts"
#[tokio::test]
async fn lists_overdue_open_tasks_most_overdue_first_capped_with_a_true_total() {
    let f = fx().await;
    let mk =
        |id: &'static str, title: &'static str, due: Option<&'static str>, set: &'static str| {
            let f = &f;
            async move {
                let due = due.map_or(String::new(), |d| format!("due_date = '{d}'"));
                let set = [due.as_str(), set]
                    .iter()
                    .filter(|s| !s.is_empty())
                    .copied()
                    .collect::<Vec<_>>()
                    .join(", ");
                f.task(id, title, "todo", "2026-10-01T09:00:00.000Z", &set)
                    .await;
            }
        };
    mk(
        "a",
        "Late A",
        Some("2026-10-01"),
        "assigned_agent_id = 'a1'",
    )
    .await;
    mk("b", "Later B", Some("2026-10-04"), "").await;
    mk("c", "Due today", Some("2026-10-05"), "").await;
    mk("d", "No date", None, "").await;
    mk("e", "Done late", Some("2026-09-01"), "status = 'done'").await;
    mk(
        "f",
        "Archived late",
        Some("2026-09-01"),
        "status = 'done', archived_at = '2026-10-02T00:00:00.000Z'",
    )
    .await;
    mk(
        "g",
        "Trashed late",
        Some("2026-09-01"),
        "deleted_at = '2026-10-02T00:00:00.000Z'",
    )
    .await;
    let d = f.build(None, None).await;
    assert_eq!(d.overdue.total, 2);
    assert_eq!(
        d.overdue.items,
        [
            DigestOverdue {
                task_id: "a".into(),
                title: "Late A".into(),
                due_date: "2026-10-01".into(),
                days_overdue: 4,
                agent_name: Some("alice".into())
            },
            DigestOverdue {
                task_id: "b".into(),
                title: "Later B".into(),
                due_date: "2026-10-04".into(),
                days_overdue: 1,
                agent_name: None
            },
        ]
    );
    let m = md(&d);
    assert!(m.contains("## Overdue (2)"));
    assert!(m.contains("- **Late A** — due 2026-10-01 (4 days overdue) (alice)"));
    assert!(m.contains("- **Later B** — due 2026-10-04 (1 day overdue)"));
    assert_eq!(digest_delivery_data(&d).counts.overdue, 2);
    for i in 0..LIST_MAX + 1 {
        f.task(
            &format!("bulk{i}"),
            &format!("Bulk {i}"),
            "todo",
            "2026-10-01T09:00:00.000Z",
            "due_date = '2026-09-30'",
        )
        .await;
    }
    let capped = f.build(None, None).await.overdue;
    assert_eq!(capped.total as usize, LIST_MAX + 3);
    assert_eq!(capped.items.len(), LIST_MAX);
    assert_eq!(capped.items[0].due_date, "2026-09-30");
}

// --- digest cost

// Ported from digest.test.ts "prices the effort measured in the window and prints one Markdown line only when priced"
#[tokio::test]
async fn prices_the_effort_measured_in_the_window_and_prints_one_line_only_when_priced() {
    let f = fx().await;
    f.task("costly", "Costly", "todo", "2026-10-01T09:00:00.000Z", "")
        .await;
    let effort = |at: &str, body: &str| {
        format!(r#"effort = '{{{body},"measuredAt":"{at}","agentId":null}}'"#)
    };
    f.step("a", "costly", "a", "todo", 0, &effort("2026-10-01T09:00:00.000Z",
        r#""seconds":1,"inputTokens":1000000,"outputTokens":100000,"cacheReadTokens":1000000,"model":"claude-sonnet-5""#)).await;
    f.step(
        "b",
        "costly",
        "b",
        "todo",
        1,
        &effort(
            "2026-10-01T09:00:00.000Z",
            r#""seconds":1,"inputTokens":1000000,"model":"unknown-model""#,
        ),
    )
    .await;
    f.step(
        "c",
        "costly",
        "c",
        "todo",
        2,
        &effort(
            "2026-09-01T09:00:00.000Z",
            r#""seconds":1,"inputTokens":1000000,"model":"claude-haiku-4-5""#,
        ),
    )
    .await;
    let d = f.build(Some("2026-09-29"), Some("2026-10-05")).await;
    assert_eq!(d.cost_usd, Some(Some(3.2)));
    assert!(md(&d).contains("**Cost:** ~$3.20"));
    let empty = f.build(Some("2026-08-01"), Some("2026-08-05")).await;
    assert_eq!(empty.cost_usd, Some(None));
    assert!(!md(&empty).contains("Cost:"));
}

// --- renderDigestMarkdown (on built digests)

// Ported from digest.test.ts "renders sections in order and leaves empty ones out"
#[tokio::test]
async fn renders_sections_in_order_and_leaves_empty_ones_out() {
    let f = fx().await;
    f.seed_week().await;
    let m = md(&f.build(Some("2026-09-29"), Some("2026-10-05")).await);
    let heads: Vec<&str> = m
        .lines()
        .filter(|l| l.starts_with('#') || l.starts_with('_'))
        .collect();
    assert_eq!(
        heads,
        [
            "# demo digest",
            "_2026-09-29 00:00 to 2026-10-06 00:00 UTC_",
            "## Closed (1)",
            "## Opened (4)",
            "## Blocked (2)",
            "## Open questions (1)",
            "## Orphaned (1)",
            "## Agents (3)",
        ]
    );
    assert!(m.contains("**Board now:** todo 1 · in progress 1 · done 2 · blocked 1"));
    assert!(m.contains("- **Ship login** — Login shipped. (by alice, 2 commits) Left: docs"));
    assert!(m.contains("- **restore** (step of Migrate DB) — no staging access (bob)"));
    assert!(m.contains("- React or Vue? — on **Pick a framework**, asked by alice"));
    assert!(m.contains("- **Abandoned** — carol stopped responding 2026-10-04 12:00"));
}

// Ported from digest.test.ts "escapes user text so a title cannot break the bold, link or mention"
#[tokio::test]
async fn escapes_user_text_so_a_title_cannot_break_the_bold_link_or_mention() {
    let f = fx().await;
    f.task(
        "x",
        "**Pwn** [click](http://evil.example) <@123> a_b",
        "blocked",
        "2026-10-05T07:00:00.000Z",
        "",
    )
    .await;
    f.at("2026-10-05T08:00:01Z");
    let m = md(&f.build(None, None).await);
    assert!(m.contains("- **\\*\\*Pwn\\*\\* \\[click\\](http://evil.example) \\<@123\\> a\\_b**"));
}

// Ported from digest.test.ts "says so when nothing happened and cuts an over-long report" (the empty window)
#[tokio::test]
async fn says_so_when_nothing_happened() {
    let f = fx().await;
    let empty = f.build(Some("2026-01-01"), Some("2026-01-02")).await;
    assert!(md(&empty).contains("_Nothing to report for this period._"));
}

// --- digest settings

// Ported from digest.test.ts "validates the webhook (exists, same project), stores the next run, records project.updated, emits project.changed"
#[tokio::test]
async fn set_settings_validates_the_webhook_stores_the_next_run_and_records_the_change() {
    let f = fx().await;
    f.sql(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p2', 'other', 't', 't')",
    )
    .await;
    let w = f.hook("digest-hook").await;
    let foreign = f
        .hook_in("p2", "digest-hook", &["task.status_changed"])
        .await;
    assert!(f.svc.get_settings("p1").await.unwrap().is_none());
    is_invalid(f.set("0 9 * * 1", None, &foreign).await.unwrap_err());
    is_not_found(f.set("0 9 * * 1", None, "nope").await.unwrap_err());
    f.events.lock().unwrap().clear();
    let s = f
        .set_as(
            "0 9 * * 1",
            Some("europe/warsaw"), /* stored canonical */
            &w,
            &Actor::agent("a1"),
        )
        .await
        .unwrap();
    assert_eq!(
        (
            s.project_id.as_str(),
            s.cron.as_str(),
            s.timezone.as_str(),
            s.webhook_id.as_str(),
            s.webhook_name.as_str(),
            s.last_run_at.as_str(),
            s.next_run_at.as_deref()
        ),
        (
            "p1",
            "0 9 * * 1",
            "Europe/Warsaw",
            w.as_str(),
            "digest-hook",
            "2026-10-05T08:00:00.000Z",
            // Monday 2026-10-12 09:00 CEST.
            Some("2026-10-12T07:00:00.000Z")
        )
    );
    assert!(f.types().contains(&ServerEventType::ProjectChanged));
    let last = f
        .services
        .get::<ActivityService>()
        .list_for_project("p1", 5, None)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(last[0].activity_type).unwrap(),
        json!("project.updated")
    );
    assert_eq!(last[0].payload["changed"], json!(["digest"]));
    assert_eq!(last[0].agent_id.as_deref(), Some("a1"));

    // Identical call: no-op. Changed cron keeps the window start.
    let n = f.count("SELECT COUNT(*) FROM activity").await;
    f.set("0 9 * * 1", None, &w).await.unwrap();
    assert_eq!(f.count("SELECT COUNT(*) FROM activity").await, n);
    f.at("2026-10-06T08:00:00Z");
    let again = f.set("0 8 * * *", None, &w).await.unwrap();
    assert_eq!(
        (
            again.last_run_at.as_str(),
            again.timezone.as_str(),
            again.next_run_at.as_deref()
        ),
        (
            "2026-10-05T08:00:00.000Z",
            "Europe/Warsaw",
            Some("2026-10-07T06:00:00.000Z")
        )
    );
}

// Ported from digest.test.ts "is removed by clearSettings and with its webhook; unknown project is 404"
#[tokio::test]
async fn clear_settings_and_the_webhook_remove_the_schedule_and_an_unknown_project_is_404() {
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * 1", None, &w).await.unwrap();
    f.svc.clear_settings("p1", &Actor::default()).await.unwrap();
    assert!(f.svc.get_settings("p1").await.unwrap().is_none());
    f.svc.clear_settings("p1", &Actor::default()).await.unwrap(); // no-op
    f.set("0 9 * * 1", None, &w).await.unwrap();
    f.services
        .get::<WebhooksService>()
        .delete(&w, &Actor::default())
        .await
        .unwrap();
    assert!(f.svc.get_settings("p1").await.unwrap().is_none());
    is_not_found(f.svc.get_settings("nope").await.unwrap_err());
}

// Ported from digest.test.ts "keeps a notice when the digest webhook is deleted, until dismissed or the schedule is saved again"
#[tokio::test]
async fn keeps_a_notice_when_the_digest_webhook_is_deleted_until_dismissed_or_saved_again() {
    let f = fx().await;
    let hooks = f.services.get::<WebhooksService>();
    let w = f.hook("digest-hook").await;
    let other = f.hook("other").await;
    assert!(f.svc.get_notice("p1").await.unwrap().is_none());
    f.set("0 9 * * 1", None, &w).await.unwrap();
    hooks.delete(&other, &Actor::default()).await.unwrap(); // not the digest's webhook: no notice
    assert!(f.svc.get_notice("p1").await.unwrap().is_none());
    hooks.delete(&w, &Actor::default()).await.unwrap();
    let n = f.svc.get_notice("p1").await.unwrap().unwrap();
    assert_eq!(
        (n.reason, n.webhook_name.as_str()),
        (DigestNoticeReason::WebhookDeleted, "digest-hook")
    );
    f.svc.dismiss_notice("p1").await.unwrap();
    assert!(f.svc.get_notice("p1").await.unwrap().is_none());
    f.svc.dismiss_notice("p1").await.unwrap(); // no-op
    let w2 = f.hook("second").await;
    f.set("0 9 * * 1", None, &w2).await.unwrap();
    hooks.delete(&w2, &Actor::default()).await.unwrap();
    assert_eq!(
        f.svc.get_notice("p1").await.unwrap().unwrap().webhook_name,
        "second"
    );
    let w3 = f.hook("third").await;
    f.set("0 9 * * 1", None, &w3).await.unwrap();
    assert!(f.svc.get_notice("p1").await.unwrap().is_none());
    is_not_found(f.svc.get_notice("nope").await.unwrap_err());
}

// --- digest delivery

// Ported from digest.test.ts "sendNow queues a project.digest delivery to the chosen webhook, whatever its event subscription"
#[tokio::test]
async fn send_now_queues_a_digest_delivery_whatever_the_webhooks_event_subscription() {
    let f = fx().await;
    f.seed_week().await;
    let w = f.hook_in("p1", "digest-hook", &["question.asked"]).await;
    let d = f
        .send(json!({"webhookId": w, "since": "2026-09-29", "until": "2026-10-05"}))
        .await
        .unwrap();
    assert_eq!(
        (
            d.webhook_id.as_str(),
            serde_json::to_value(d.event).unwrap(),
            serde_json::to_value(d.status).unwrap(),
            d.activity_id.clone()
        ),
        (w.as_str(), json!("project.digest"), json!("pending"), None)
    );
    let env = f.envelope(&d.id).await;
    assert_eq!(env["version"], 1);
    assert_eq!(env["event"], "project.digest");
    assert_eq!(env["project"], json!({"id": "p1", "name": "demo"}));
    assert_eq!(env["url"], "http://awm.test/projects/p1");
    assert_eq!(env["data"]["since"], "2026-09-29T00:00:00.000Z");
    assert_eq!(
        env["data"]["counts"],
        json!({"closed": 1, "opened": 4, "blocked": 2, "openQuestions": 1, "orphaned": 1, "inReview": 0, "overdue": 0, "reviewFindings": 0})
    );
    assert!(
        env["data"]["markdown"]
            .as_str()
            .unwrap()
            .contains("## Closed (1)")
    );
    assert!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.r#type == ServerEventType::WebhookChanged
                && e.webhook_id.as_deref() == Some(w.as_str()))
    );
}

// Ported from digest.test.ts "sendNow with an explicit since / until reports exactly that window (date-only until = the whole day)"
#[tokio::test]
async fn send_now_reports_exactly_the_given_window() {
    let f = fx().await;
    f.seed_week().await;
    let w = f.hook("digest-hook").await;
    let data = |since: &'static str, until: &'static str| {
        let (f, w) = (&f, w.clone());
        async move {
            let d = f
                .send(json!({"webhookId": w, "since": since, "until": until}))
                .await
                .unwrap();
            f.envelope(&d.id).await["data"].clone()
        }
    };
    let a = data("2026-09-28", "2026-10-01").await;
    assert_eq!(
        (&a["since"], &a["until"]),
        (
            &json!("2026-09-28T00:00:00.000Z"),
            &json!("2026-10-02T00:00:00.000Z")
        )
    );
    assert_eq!(
        (&a["counts"]["closed"], &a["counts"]["opened"]),
        (&json!(1), &json!(2))
    );
    // An instant `until` is exclusive: "Ship login" closed at 2026-10-02T09:00 falls into the next window.
    let b = data("2026-10-01T00:00:00Z", "2026-10-02T09:00:00Z").await;
    assert_eq!(b["until"], "2026-10-02T09:00:00.000Z");
    assert_eq!(
        (&b["counts"]["closed"], &b["counts"]["opened"]),
        (&json!(0), &json!(1))
    );
    let c = data("2026-10-02T09:00:00Z", "2026-10-02T09:00:01Z").await;
    assert_eq!(
        (&c["counts"]["closed"], &c["counts"]["opened"]),
        (&json!(1), &json!(0))
    );
    is_invalid(
        f.send(json!({"webhookId": w, "since": "2026-10-03", "until": "2026-10-01"}))
            .await
            .unwrap_err(),
    );
}

// Ported from digest.test.ts "an empty digest stays whole in the envelope (capSize keeps data)"
#[tokio::test]
async fn an_empty_digest_stays_whole_in_the_envelope() {
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    let d = f.build(None, None).await;
    let delivery = f.send(json!({"webhookId": w})).await.unwrap();
    let env = f.envelope(&delivery.id).await;
    let expected = digest_delivery_data(&ProjectDigest {
        generated_at: env["occurredAt"].as_str().unwrap().into(),
        ..d
    });
    assert_eq!(env["data"]["since"], json!(expected.since));
    assert_eq!(env["data"]["until"], json!(expected.until));
    assert_eq!(env["data"]["markdown"], json!(expected.markdown));
    assert_eq!(
        env["data"]["counts"]["closed"],
        json!(expected.counts.closed)
    );
    assert!(env["data"].get("truncated").is_none());
    assert!(
        env["data"]["markdown"]
            .as_str()
            .unwrap()
            .contains("_Nothing to report for this period._")
    );
}

// Ported from digest.test.ts "a scheduled run changes only the run bookkeeping, so the open settings form keeps its unsaved edits"
#[tokio::test]
async fn a_scheduled_run_changes_only_the_run_bookkeeping() {
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    let before = f.set("0 9 * * *", Some("Europe/Warsaw"), &w).await.unwrap();
    assert_eq!(f.run("2026-10-06T07:30:00Z").await.sent.len(), 1);
    let after = f.settings().await;
    assert_ne!(after.last_run_at, before.last_run_at);
    assert_ne!(after.next_run_at, before.next_run_at);
    // The web form's key is built from exactly these: they must not move.
    let strip = |s: &ProjectDigestSettings| ProjectDigestSettings {
        last_run_at: String::new(),
        next_run_at: None,
        updated_at: String::new(),
        ..s.clone()
    };
    assert_eq!(strip(&after), strip(&before));
}

// Ported from digest.test.ts "sendNow: 409 without a webhook or with a disabled one, 400 for a foreign webhook"
#[tokio::test]
async fn send_now_conflicts_without_or_with_a_disabled_webhook_and_rejects_a_foreign_one() {
    let f = fx().await;
    is_conflict(f.send(json!({})).await.unwrap_err());
    let w = f.hook("digest-hook").await;
    f.sql(format!(
        "UPDATE webhooks SET enabled = FALSE WHERE id = '{w}'"
    ))
    .await;
    is_conflict(f.send(json!({"webhookId": w})).await.unwrap_err());
    f.sql(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p2', 'other', 't', 't')",
    )
    .await;
    let foreign = f.hook_in("p2", "x", &["task.status_changed"]).await;
    is_invalid(f.send(json!({"webhookId": foreign})).await.unwrap_err());
}

// Ported from digest.test.ts "runDue sends nothing before the time, then one digest covering lastRunAt..due run, and advances nextRunAt"
#[tokio::test]
async fn run_due_sends_one_digest_for_the_window_and_advances_next_run_at() {
    let f = fx().await;
    f.seed_week().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap(); // daily 09:00 UTC, window starts 2026-10-05T08:00
    assert_eq!(
        f.run("2026-10-05T08:59:00Z").await,
        DigestRunResult::default()
    );

    f.at("2026-10-05T09:00:20Z");
    f.task("fresh", "Fresh", "todo", "2026-10-05T09:00:20.000Z", "")
        .await;
    f.events.lock().unwrap().clear();
    let r = f.run("2026-10-05T09:00:30Z").await;
    assert!(r.failed.is_empty());
    assert_eq!(r.sent.len(), 1);
    let env = f.envelope(&r.sent[0].delivery_id).await;
    assert_eq!(env["data"]["since"], "2026-10-05T08:00:00.000Z");
    assert_eq!(env["data"]["until"], "2026-10-05T09:00:00.000Z");
    let s = f.settings().await;
    assert_eq!(
        (s.last_run_at.as_str(), s.next_run_at.as_deref()),
        ("2026-10-05T09:00:00.000Z", Some("2026-10-06T09:00:00.000Z"))
    );
    let types = f.types();
    assert!(
        types.contains(&ServerEventType::ProjectChanged)
            && types.contains(&ServerEventType::WebhookChanged)
    );
    // The same instant again: nothing is due.
    assert!(f.run("2026-10-05T09:00:40Z").await.sent.is_empty());
    assert_eq!(
        f.count("SELECT COUNT(*) FROM webhook_deliveries WHERE event = 'project.digest'")
            .await,
        1
    );
}

// Ported from digest.test.ts "after downtime sends one catch-up digest dated by the latest missed run"
#[tokio::test]
async fn after_downtime_run_due_sends_one_catch_up_digest() {
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    let r = f.run("2026-10-08T12:00:00Z").await;
    assert_eq!(r.sent.len(), 1);
    let env = f.envelope(&r.sent[0].delivery_id).await;
    assert_eq!(env["data"]["since"], "2026-10-05T08:00:00.000Z");
    assert_eq!(env["data"]["until"], "2026-10-08T09:00:00.000Z");
    assert_eq!(
        f.settings().await.next_run_at.as_deref(),
        Some("2026-10-09T09:00:00.000Z")
    );
}

// Ported from digest.test.ts "skips a disabled webhook but still advances the schedule"
#[tokio::test]
async fn run_due_skips_a_disabled_webhook_but_still_advances_the_schedule() {
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    f.sql(format!(
        "UPDATE webhooks SET enabled = FALSE WHERE id = '{w}'"
    ))
    .await;
    let r = f.run("2026-10-05T09:30:00Z").await;
    assert_eq!(
        r,
        DigestRunResult {
            skipped: vec![DigestSkipped {
                project_id: "p1".into(),
                reason: "webhook disabled".into()
            }],
            ..Default::default()
        }
    );
    assert_eq!(
        f.settings().await.next_run_at.as_deref(),
        Some("2026-10-06T09:00:00.000Z")
    );
    assert_eq!(
        f.count("SELECT COUNT(*) FROM webhook_deliveries WHERE event = 'project.digest'")
            .await,
        0
    );
}

fn boom(webhook: &str) -> String {
    format!(
        "CREATE TRIGGER boom BEFORE INSERT ON webhook_deliveries WHEN NEW.webhook_id = '{webhook}' BEGIN SELECT RAISE(ABORT, 'boom'); END"
    )
}

// Ported from digest.test.ts "a failing project is reported, rolled back (retried next tick) and does not stop the others"
#[tokio::test]
async fn a_failing_project_is_reported_rolled_back_and_does_not_stop_the_others() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    f.sql(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p2', 'second', 't', 't')",
    )
    .await;
    let wa = f.hook("a").await;
    let wb = f.hook_in("p2", "b", &["task.status_changed"]).await;
    f.set("0 9 * * *", None, &wa).await.unwrap();
    f.svc
        .set_settings(
            "p2",
            &SetProjectDigestInput {
                cron: "0 9 * * *".into(),
                timezone: None,
                webhook_id: wb,
            },
            &Actor::default(),
        )
        .await
        .unwrap();
    f.sql(boom(&wa)).await;
    let r = f.run("2026-10-05T09:30:00Z").await;
    assert_eq!(
        r.sent
            .iter()
            .map(|s| s.project_id.as_str())
            .collect::<Vec<_>>(),
        ["p2"]
    );
    assert_eq!(
        r.failed
            .iter()
            .map(|s| s.project_id.as_str())
            .collect::<Vec<_>>(),
        ["p1"]
    );
    assert_eq!(
        f.settings().await.next_run_at.as_deref(),
        Some("2026-10-05T09:00:00.000Z")
    ); // unchanged
    f.sql("DROP TRIGGER boom").await;
    let again = f.run("2026-10-05T09:31:00Z").await;
    assert_eq!(
        again
            .sent
            .iter()
            .map(|s| s.project_id.as_str())
            .collect::<Vec<_>>(),
        ["p1"]
    );
}

// Ported from digest.test.ts "records the failure, waits 1 min, doubles, and a success resets the streak"
#[tokio::test]
async fn a_failure_waits_one_minute_then_doubles_and_a_success_resets_the_streak() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    f.sql(boom(&w)).await;
    let r1 = f.run("2026-10-05T09:00:30Z").await;
    assert_eq!(
        (
            r1.failed[0].project_id.as_str(),
            r1.failed[0].failures,
            r1.failed[0].disabled
        ),
        ("p1", 1, false)
    );
    let s = f.settings().await;
    assert_eq!(s.consecutive_failures, 1);
    assert!(
        s.last_error.as_deref().is_some_and(|e| e.contains("boom")),
        "{:?}",
        s.last_error
    );
    assert_eq!(
        s.last_failed_at.as_deref(),
        Some("2026-10-05T09:00:30.000Z")
    );
    // within the 1 min backoff: not attempted
    assert_eq!(
        f.run("2026-10-05T09:01:00Z").await,
        DigestRunResult::default()
    );
    // after it: attempted again, 2nd failure waits 2 min
    assert_eq!(f.run("2026-10-05T09:01:30Z").await.failed[0].failures, 2);
    assert!(f.run("2026-10-05T09:03:00Z").await.failed.is_empty());
    f.sql("DROP TRIGGER boom").await;
    assert_eq!(f.run("2026-10-05T09:03:30Z").await.sent.len(), 1);
    let s = f.settings().await;
    assert_eq!(
        (s.consecutive_failures, s.last_error, s.last_failed_at),
        (0, None, None)
    );
}

// Ported from digest.test.ts "switches the digest off at the 10th failure in a row (activity digest.disabled) and saving re-enables it"
#[tokio::test]
async fn the_tenth_failure_in_a_row_switches_the_digest_off_and_saving_re_enables_it() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    f.sql(boom(&w)).await;
    let mut at = t("2026-10-05T09:00:30Z");
    let mut last = DigestRunResult::default();
    for _ in 0..10 {
        last = f.svc.run_due(Some(at)).await.unwrap();
        at += chrono::Duration::hours(2); // beyond any backoff
    }
    assert_eq!(
        (last.failed[0].failures, last.failed[0].disabled),
        (10, true)
    );
    let s = f.settings().await;
    assert_eq!((s.next_run_at, s.consecutive_failures), (None, 10));
    let payloads = f
        .strings("SELECT payload::text FROM activity WHERE type = 'digest.disabled'")
        .await;
    assert_eq!(payloads.len(), 1);
    let p: Value = serde_json::from_str(&payloads[0]).unwrap();
    assert_eq!(p["failures"], 10);
    assert!(p["error"].as_str().unwrap().contains("boom"));
    assert_eq!(
        f.svc.run_due(Some(at)).await.unwrap(),
        DigestRunResult::default()
    );
    f.sql("DROP TRIGGER boom").await;
    // an identical PUT re-enables
    let re = f.set("0 9 * * *", None, &w).await.unwrap();
    assert_eq!((re.consecutive_failures, re.last_error), (0, None));
    assert!(re.next_run_at.is_some());
}

// --- digest by email

/// Ola: opted in with an address; Bo: opted in without one; Cy: an address, not opted in.
async fn people(f: &Fx) -> String {
    let users = f.services.get::<crate::services::users::UsersService>();
    let notif = f.services.get::<NotificationsService>();
    let mut ids = Vec::new();
    for (name, email) in [
        ("Ola", Some("ola@example.com")),
        ("Bo", None),
        ("Cy", Some("cy@example.com")),
    ] {
        let u = users
            .create(CreateUserInput {
                name: name.into(),
                role: UserRole::Member,
                email: email.map(Into::into),
            })
            .await
            .unwrap()
            .user;
        ids.push(u.id);
    }
    let email_on = NotificationSettings {
        kinds: [(
            NotifyKind::ProjectDigest,
            NotificationKindSetting {
                channels: vec![NotificationChannel::Email],
                scope: None,
            },
        )]
        .into(),
    };
    for id in [&ids[0], &ids[1]] {
        notif.set_global(id, &email_on).await.unwrap();
    }
    ids.remove(0)
}

// Ported from digest.test.ts "runDue mails the same report to the opted-in users with an address only, next to the webhook delivery"
#[tokio::test]
async fn run_due_mails_the_same_report_to_the_opted_in_users_with_an_address_only() {
    let f = fx_with(true).await;
    let ola = people(&f).await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    let r = f.run("2026-10-05T09:30:00Z").await;
    assert!(r.failed.is_empty());
    assert_eq!(r.sent.len(), 1);
    let mails = f.digest_mails().await;
    assert_eq!(
        mails
            .iter()
            .map(|m| (m.1.as_str(), m.2.as_str(), m.3.as_str(), m.4.as_str()))
            .collect::<Vec<_>>(),
        [(ola.as_str(), "ola@example.com", "p1", "pending")]
    );
    assert_eq!(
        r.mailed,
        [DigestMailed {
            project_id: "p1".into(),
            delivery_ids: vec![mails[0].0.clone()]
        }]
    );
    let payload: String =
        awm_db::query_scalar("SELECT payload::text FROM mail_deliveries WHERE id = ?")
            .bind(&mails[0].0)
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    let digest: ProjectDigest = serde_json::from_str(&payload).unwrap();
    assert_eq!(
        (
            digest.project.id.as_str(),
            digest.project.name.as_str(),
            digest.since.as_str(),
            digest.until.as_str()
        ),
        (
            "p1",
            "demo",
            "2026-10-05T08:00:00.000Z",
            "2026-10-05T09:00:00.000Z"
        )
    );
    let env = f.envelope(&r.sent[0].delivery_id).await;
    assert_eq!(
        (&env["data"]["since"], &env["data"]["until"]),
        (&json!(digest.since), &json!(digest.until))
    );
}

// Ported from digest.test.ts "a disabled webhook with mail recipients is not skipped: mails only, the schedule advances"
#[tokio::test]
async fn a_disabled_webhook_with_mail_recipients_is_not_skipped() {
    let f = fx_with(true).await;
    people(&f).await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    f.sql(format!(
        "UPDATE webhooks SET enabled = FALSE WHERE id = '{w}'"
    ))
    .await;
    let r = f.run("2026-10-05T09:30:00Z").await;
    assert!(r.sent.is_empty() && r.skipped.is_empty() && r.failed.is_empty());
    assert_eq!(r.mailed.len(), 1);
    assert_eq!(f.digest_mails().await.len(), 1);
    assert_eq!(
        f.count("SELECT COUNT(*) FROM webhook_deliveries WHERE event = 'project.digest'")
            .await,
        0
    );
    assert_eq!(
        f.settings().await.next_run_at.as_deref(),
        Some("2026-10-06T09:00:00.000Z")
    );
}

// Ported from digest.test.ts "a project override mutes the digest mail; without any opted-in address a disabled webhook is skipped"
#[tokio::test]
async fn a_project_override_mutes_the_digest_mail() {
    let f = fx_with(true).await;
    let ola = people(&f).await;
    f.services
        .get::<NotificationsService>()
        .set_project_override(
            &ola,
            "p1",
            &ProjectNotificationOverride {
                kinds: Default::default(),
                muted: true,
            },
        )
        .await
        .unwrap();
    // Bo opted in but has no address: the router still lists him, the mailer skips him.
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    f.sql(format!(
        "UPDATE webhooks SET enabled = FALSE WHERE id = '{w}'"
    ))
    .await;
    let r = f.run("2026-10-05T09:30:00Z").await;
    assert_eq!(
        r,
        DigestRunResult {
            skipped: vec![DigestSkipped {
                project_id: "p1".into(),
                reason: "webhook disabled".into()
            }],
            ..Default::default()
        }
    );
    assert!(f.digest_mails().await.is_empty());
}

// Ported from digest.test.ts "settings list the recipients: the webhook first, then the opted-in users with an address"
#[tokio::test]
async fn settings_list_the_recipients_the_webhook_first_then_the_reachable_users() {
    let f = fx_with(true).await;
    let ola = people(&f).await;
    let w = f.hook("digest-hook").await;
    let s = f.set("0 9 * * *", None, &w).await.unwrap();
    // Bo opted in but has no address (the mailer skips him); Cy has an address but did not opt in.
    let want = vec![
        DigestRecipient::Webhook {
            id: w.clone(),
            name: "digest-hook".into(),
        },
        DigestRecipient::User {
            id: ola,
            name: "Ola".into(),
        },
    ];
    assert_eq!(s.recipients, Some(want.clone()));
    assert_eq!(f.settings().await.recipients, Some(want));
}

// Ported from digest.test.ts "settings list only the webhook while SMTP is off"
#[tokio::test]
async fn settings_list_only_the_webhook_while_smtp_is_off() {
    let f = fx().await;
    people(&f).await;
    let w = f.hook("digest-hook").await;
    let s = f.set("0 9 * * *", None, &w).await.unwrap();
    assert_eq!(
        s.recipients,
        Some(vec![DigestRecipient::Webhook {
            id: w,
            name: "digest-hook".into()
        }])
    );
}

// Ported from digest.test.ts "mail off (no SMTP): opted-in users get no rows"
#[tokio::test]
async fn with_smtp_off_opted_in_users_get_no_rows() {
    let f = fx().await;
    people(&f).await;
    let w = f.hook("digest-hook").await;
    f.set("0 9 * * *", None, &w).await.unwrap();
    assert!(f.run("2026-10-05T09:30:00Z").await.mailed.is_empty());
    f.send(json!({"webhookId": w})).await.unwrap();
    assert!(f.digest_mails().await.is_empty());
}

// Ported from digest.test.ts "sendNow mails the opted-in users unless email: false; the webhook part is unchanged"
#[tokio::test]
async fn send_now_mails_the_opted_in_users_unless_email_is_false() {
    let f = fx_with(true).await;
    let ola = people(&f).await;
    let w = f.hook("digest-hook").await;
    let d = f
        .send(json!({"webhookId": w, "since": "2026-09-29", "until": "2026-10-04"}))
        .await
        .unwrap();
    assert_eq!(
        (
            serde_json::to_value(d.event).unwrap(),
            serde_json::to_value(d.status).unwrap()
        ),
        (json!("project.digest"), json!("pending"))
    );
    let mails = f.digest_mails().await;
    assert_eq!(mails.iter().map(|m| m.1.clone()).collect::<Vec<_>>(), [ola]);
    let payload: Value = serde_json::from_str(
        &f.strings("SELECT payload::text FROM mail_deliveries WHERE kind = 'digest'")
            .await[0],
    )
    .unwrap();
    assert_eq!(payload["since"], "2026-09-29T00:00:00.000Z");
    assert_eq!(payload["until"], "2026-10-05T00:00:00.000Z");
    f.send(json!({"webhookId": w, "email": false}))
        .await
        .unwrap();
    assert_eq!(f.digest_mails().await.len(), 1);
    // A disabled webhook still fails the whole "Send now" (409), mails included.
    f.sql(format!(
        "UPDATE webhooks SET enabled = FALSE WHERE id = '{w}'"
    ))
    .await;
    is_conflict(f.send(json!({"webhookId": w})).await.unwrap_err());
    assert_eq!(f.digest_mails().await.len(), 1);
}
