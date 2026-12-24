//! Ported from `review.test.ts` ("review.build", "review settings", "review.runNow", "review.runDue"). The projects /
//! agents / tasks / questions / milestones services drive Node's fixtures; here the rows they would write are plain
//! `INSERT`s with the timestamps the Node test sets with its fake clock. `review-gate.test.ts` does not use
//! `ReviewService` (it is the second-model review gate of `gates`).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::ServerEventType as Ev;
use chrono::Duration;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ReviewService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    clock: Arc<Mutex<DateTime<Utc>>>,
}

fn t(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(Mutex::new(t("2026-10-05T08:00:00Z"))); // a Monday
    let c = clock.clone();
    let svc = Services::new(ctx.clone())
        .with_config(ReviewConfig {
            clock: Some(Arc::new(move || *c.lock().unwrap())),
        })
        .get::<ReviewService>();
    let f = Fx {
        ctx,
        svc,
        events,
        clock,
    };
    f.sql("INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'DEMO', 't', 't')")
        .await;
    for (id, name) in [("a1", "alice"), ("a2", "bob")] {
        f.sql(format!(
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('{id}', '{name}', 'p1', 't', 't')"
        ))
        .await;
    }
    f
}

const NO_ACTOR: fn() -> Actor = Actor::default;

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

    fn at(&self, s: &str) {
        *self.clock.lock().unwrap() = t(s);
    }

    /// A task created at `created` (`number` is its position, `set` extra column assignments).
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
    }

    /// `goodTodo`: a described task with two steps.
    async fn good_todo(&self, id: &str, title: &str, created: &str, set: &str) {
        let set = if set.is_empty() {
            String::new()
        } else {
            format!(", {set}")
        };
        self.task(
            id,
            title,
            "todo",
            created,
            &format!("description = 'Well described'{set}"),
        )
        .await;
        self.steps(id, 2).await;
    }

    async fn steps(&self, task: &str, n: usize) {
        for i in 0..n {
            self.sql(format!(
                "INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES ('{task}-s{i}', '{task}', 'step {i}', 'todo', {i}, 't', 't')"
            ))
            .await;
        }
    }

    async fn activity(&self, task: &str, at: &str) {
        self.sql(format!(
            "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('{}', 'p1', '{task}', 'task.updated', '{{}}', '{at}')",
            crate::util::new_id()
        ))
        .await;
    }

    async fn build(&self) -> ReviewReport {
        self.svc
            .build("p1", ThresholdOverrides::default(), None)
            .await
            .unwrap()
    }

    fn input(&self, v: serde_json::Value) -> SetReviewSettingsInput {
        serde_json::from_value(v).unwrap()
    }

    async fn settings(&self, v: serde_json::Value) -> ReviewSettings {
        self.svc
            .set_settings("p1", &self.input(v), &Actor::default())
            .await
            .unwrap()
    }

    fn event_types(&self) -> Vec<ServerEventType> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.r#type)
            .collect()
    }
}

fn kinds(r: &ReviewReport, kind: ReviewFindingKind) -> Vec<Option<String>> {
    r.findings
        .items
        .iter()
        .filter(|f| f.kind == kind)
        .map(|f| f.task_id.clone())
        .collect()
}

fn ids(v: &[&str]) -> Vec<Option<String>> {
    v.iter().map(|s| Some(s.to_string())).collect()
}

// Ported from review.test.ts "review.build" "flags each rule and ignores done, in-review, archived and deleted tasks"
#[tokio::test]
async fn build_flags_each_rule_and_ignores_finished_tasks() {
    let f = fx().await;
    f.good_todo(
        "stale",
        "Refactor the importer",
        "2026-09-20T09:00:00.000Z",
        "status = 'in_progress', assigned_agent_id = 'a1'",
    )
    .await;
    f.activity("stale", "2026-09-20T09:00:00.000Z").await;
    f.good_todo(
        "orphan",
        "Write the exporter",
        "2026-09-20T09:00:00.000Z",
        "status = 'in_progress', assigned_agent_id = 'a2'",
    )
    .await;
    f.good_todo(
        "asked",
        "Pick a chart library",
        "2026-09-20T09:00:00.000Z",
        "",
    )
    .await;
    f.sql("INSERT INTO questions (id, project_id, task_id, asked_by_agent_id, question, created_at, updated_at) VALUES ('q1', 'p1', 'asked', 'a1', 'Recharts or visx?', '2026-09-20T09:00:00.000Z', 't')").await;
    f.good_todo(
        "done",
        "Shipped thing",
        "2026-09-20T09:00:00.000Z",
        "status = 'done', assigned_agent_id = 'a1'",
    )
    .await;
    f.good_todo(
        "reviewed",
        "Waiting for review",
        "2026-09-20T09:00:00.000Z",
        "status = 'in_review', assigned_agent_id = 'a1'",
    )
    .await;
    f.task(
        "archived",
        "Archived thin todo",
        "todo",
        "2026-09-20T09:00:00.000Z",
        "archived_at = '2026-09-21T00:00:00.000Z'",
    )
    .await;
    f.task(
        "deleted",
        "Deleted thin todo",
        "todo",
        "2026-09-20T09:00:00.000Z",
        "deleted_at = '2026-09-21T00:00:00.000Z'",
    )
    .await;
    f.sql("INSERT INTO milestones (id, project_id, name, due_date, created_at, updated_at) VALUES ('m1', 'p1', 'v1', '2026-10-01', 't', 't'), ('m0', 'p1', 'v0', '2026-09-01', 't', 't')").await;
    f.task(
        "thin",
        "Thin todo",
        "todo",
        "2026-10-04T09:00:00.000Z",
        "milestone_id = 'm1'",
    )
    .await;
    f.steps("thin", 1).await;
    f.good_todo(
        "dup-old",
        "Add dark mode to the settings page",
        "2026-10-04T09:00:00.000Z",
        "",
    )
    .await;
    f.good_todo(
        "dup-new",
        "feat: add dark mode to settings page",
        "2026-10-05T07:00:00.000Z",
        "",
    )
    .await;
    f.sql("UPDATE agents SET stale_at = '2026-10-03T12:00:00.000Z' WHERE id = 'a2'")
        .await;

    let r = f.build().await;
    assert_eq!(
        r.settings,
        ReviewThresholds {
            stale_days: 3,
            question_days: 2,
            min_steps: 2,
            duplicate_threshold: 0.8
        }
    );
    assert_eq!(
        kinds(&r, ReviewFindingKind::StaleInProgress),
        ids(&["stale"])
    );
    assert_eq!(kinds(&r, ReviewFindingKind::Orphaned), ids(&["orphan"]));
    assert_eq!(kinds(&r, ReviewFindingKind::OldQuestion), ids(&["asked"]));
    assert_eq!(kinds(&r, ReviewFindingKind::ThinTodo), ids(&["thin"]));
    let thin = r
        .findings
        .items
        .iter()
        .find(|f| f.kind == ReviewFindingKind::ThinTodo)
        .unwrap();
    assert_eq!(thin.detail, "no description, 1 step (min 2)");
    let dup = r
        .findings
        .items
        .iter()
        .find(|f| f.kind == ReviewFindingKind::DuplicateTitle)
        .unwrap();
    assert_eq!(dup.task_id.as_deref(), Some("dup-new"));
    assert_eq!(dup.other_task_id.as_deref(), Some("dup-old"));
    assert_eq!(
        dup.other_title.as_deref(),
        Some("Add dark mode to the settings page")
    );
    assert!(dup.score.unwrap() >= 0.8);
    let overdue: Vec<&ReviewFinding> = r
        .findings
        .items
        .iter()
        .filter(|f| f.kind == ReviewFindingKind::OverdueMilestone)
        .collect();
    assert_eq!(overdue.len(), 1);
    assert_eq!(overdue[0].task_id, None);
    assert_eq!(overdue[0].title, "v1");
    assert_eq!(overdue[0].detail, "Due 2026-10-01, 1 open task");
    assert_eq!(overdue[0].age_days, Some(4));
    assert_eq!(
        serde_json::to_value(&r.counts).unwrap(),
        serde_json::json!({
            "stale_in_progress": 1, "thin_todo": 1, "duplicate_title": 1,
            "orphaned": 1, "old_question": 1, "overdue_milestone": 1,
            "unassigned_in_progress": 0
        })
    );
    assert_eq!((r.total, r.findings.total), (6, 6));
    let flagged: Vec<Option<String>> = r.findings.items.iter().map(|f| f.task_id.clone()).collect();
    for ignored in ["done", "reviewed", "archived", "deleted"] {
        assert!(!flagged.contains(&Some(ignored.to_string())), "{ignored}");
    }
    assert!(
        super::super::review_markdown::render_review_markdown(&r)
            .contains("## Stale in progress (1)")
    );
    let stale_number = f.count("SELECT number FROM tasks WHERE id = 'stale'").await;
    let stale = r
        .findings
        .items
        .iter()
        .find(|f| f.kind == ReviewFindingKind::StaleInProgress)
        .unwrap();
    assert_eq!(stale.task_key, Some(format!("DEMO-{stale_number}")));
    assert_eq!(overdue[0].task_key, None);
}

// Ported from review.test.ts "applies overrides and stored thresholds; caps each kind at listMax but counts all"
#[tokio::test]
async fn build_applies_overrides_and_stored_thresholds_and_caps_each_kind() {
    let f = fx().await;
    for i in 0..25 {
        f.task(
            &format!("t{i}"),
            &format!("Unrelated task number {i} {}", "x".repeat(i)),
            "todo",
            "2026-10-05T07:00:00.000Z",
            "",
        )
        .await;
    }
    let r = f.build().await;
    assert_eq!(r.counts["thin_todo"], 25);
    assert_eq!(kinds(&r, ReviewFindingKind::ThinTodo).len(), 20);
    let no_steps = ThresholdOverrides {
        min_steps: Some(0),
        ..Default::default()
    };
    assert_eq!(
        f.svc.build("p1", no_steps, None).await.unwrap().counts["thin_todo"],
        25
    ); // still no description
    f.settings(serde_json::json!({"enabled": false, "staleDays": 10}))
        .await;
    assert_eq!(f.build().await.settings.stale_days, 10);
    let o = ThresholdOverrides {
        stale_days: Some(1),
        ..Default::default()
    };
    let s = f.svc.build("p1", o, None).await.unwrap().settings;
    assert_eq!((s.stale_days, s.min_steps), (1, 2));
}

// Ported from review.test.ts "a recent activity keeps an in-progress task fresh; 404 for an unknown project"
#[tokio::test]
async fn recent_activity_keeps_an_in_progress_task_fresh_and_unknown_project_is_404() {
    let f = fx().await;
    f.good_todo(
        "busy",
        "Busy task",
        "2026-09-20T09:00:00.000Z",
        "status = 'in_progress', assigned_agent_id = 'a1'",
    )
    .await;
    f.activity("busy", "2026-10-04T09:00:00.000Z").await;
    assert_eq!(f.build().await.counts["stale_in_progress"], 0);
    let err = f
        .svc
        .build("nope", ThresholdOverrides::default(), None)
        .await
        .unwrap_err();
    assert_eq!(err, AwmError::NotFound("Project not found: nope".into()));
}

// Ported from review.test.ts "review settings" "defaults without a row; PUT stores, identical PUT is a no-op; DELETE resets"
#[tokio::test]
async fn settings_default_without_a_row_put_stores_identical_put_is_a_noop_delete_resets() {
    let f = fx().await;
    let d = f.svc.get_settings("p1").await.unwrap();
    assert!(!d.enabled);
    assert_eq!(
        (d.cron.as_str(), d.stale_days, d.post_message),
        ("0 8 * * 1-5", 3, true)
    );
    assert_eq!(d.unassign_days, 3);
    assert_eq!((d.created_at, d.last_result), (None, None));
    f.events.lock().unwrap().clear();
    let put = serde_json::json!({"enabled": true, "cron": "0 9 * * 1", "timezone": "Europe/Warsaw", "staleDays": 5,
        "unassignDays": 7});
    let saved = f.settings(put.clone()).await;
    assert_eq!(saved.unassign_days, 7);
    assert!(saved.enabled);
    assert_eq!(
        (saved.stale_days, saved.timezone.as_str()),
        (5, "Europe/Warsaw")
    );
    assert_eq!(
        saved.next_run_at.as_deref(),
        Some("2026-10-12T07:00:00.000Z")
    );
    let types = f.event_types();
    assert!(types.contains(&Ev::ReviewChanged) && types.contains(&Ev::ProjectChanged));
    let updated = || f.count("SELECT COUNT(*) FROM activity WHERE type = 'project.updated'");
    assert_eq!(updated().await, 1);
    f.events.lock().unwrap().clear();
    f.settings(put).await;
    assert_eq!(updated().await, 1);
    assert!(f.event_types().is_empty());
    assert_eq!(
        f.settings(serde_json::json!({"enabled": false}))
            .await
            .next_run_at,
        None
    );
    f.svc.clear_settings("p1", &NO_ACTOR()).await.unwrap();
    assert_eq!(f.svc.get_settings("p1").await.unwrap().created_at, None);
    assert_eq!(updated().await, 3);
    f.svc.clear_settings("p1", &NO_ACTOR()).await.unwrap(); // no-op
    assert_eq!(updated().await, 3);
    assert_eq!(
        f.svc.get_settings("nope").await.unwrap_err(),
        AwmError::NotFound("Project not found: nope".into())
    );
}

// Ported from review.test.ts "review.runNow" "stores the result, posts one message as AWM and records review.run"
#[tokio::test]
async fn run_now_stores_the_result_posts_one_message_as_awm_and_records_review_run() {
    let f = fx().await;
    f.task("thin", "Thin", "todo", "2026-10-05T07:00:00.000Z", "")
        .await;
    f.events.lock().unwrap().clear();
    let actor = Actor::agent("a1");
    let RunReviewResult { report, message_id } = f.svc.run_now("p1", &actor).await.unwrap();
    assert_eq!(report.total, 1);
    let message_id = message_id.unwrap();
    let (from_agent, from_user, from_name, text): (
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    ) = awm_db::query_as(
        "SELECT from_agent_id, from_user_id, from_name, text FROM messages WHERE id = ?",
    )
    .bind(&message_id)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        (from_agent, from_user, from_name.as_deref()),
        (None, None, Some("AWM"))
    );
    assert!(
        text.starts_with("Board review: 1 finding (1 thin todo)"),
        "{text}"
    );
    let (agent, payload): (Option<String>, String) =
        awm_db::query_as("SELECT agent_id, payload::text FROM activity WHERE type = 'review.run'")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(agent.as_deref(), Some("a1"));
    let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(
        (p["total"].as_i64(), p["scheduleRun"].as_str()),
        (Some(1), Some("manual"))
    );
    assert_eq!(p["messageId"].as_str(), Some(message_id.as_str()));
    crate::assert_stored_eq!(
        payload,
        format!(
            r#"{{"total":1,"counts":{{"stale_in_progress":0,"thin_todo":1,"duplicate_title":0,"orphaned":0,"old_question":0,"overdue_milestone":0,"unassigned_in_progress":0}},"scheduleRun":"manual","messageId":"{message_id}"}}"#
        )
    );
    assert!(f.event_types().contains(&Ev::ReviewChanged));
    let s = f.svc.get_settings("p1").await.unwrap();
    assert!(!s.enabled);
    assert_eq!(s.last_run_at.as_deref(), Some("2026-10-05T08:00:00.000Z"));
    assert_eq!(s.last_result.unwrap().total, 1);
}

// Ported from review.test.ts "posts nothing without findings or with postMessage off"
#[tokio::test]
async fn run_now_posts_nothing_without_findings_or_with_post_message_off() {
    let f = fx().await;
    assert_eq!(
        f.svc.run_now("p1", &NO_ACTOR()).await.unwrap().message_id,
        None
    );
    f.task("thin", "Thin", "todo", "2026-10-05T07:00:00.000Z", "")
        .await;
    f.settings(serde_json::json!({"enabled": false, "postMessage": false}))
        .await;
    assert_eq!(
        f.svc.run_now("p1", &NO_ACTOR()).await.unwrap().message_id,
        None
    );
    assert_eq!(f.count("SELECT COUNT(*) FROM messages").await, 0);
}

// Ported from review.test.ts "review.runDue" "runs a due review once (catch-up), advances nextRunAt and skips disabled ones"
#[tokio::test]
async fn run_due_runs_a_due_review_once_advances_next_run_and_skips_disabled_ones() {
    let f = fx().await;
    f.task("thin", "Thin", "todo", "2026-10-05T07:00:00.000Z", "")
        .await;
    f.settings(serde_json::json!({"enabled": true, "cron": "0 9 * * *"}))
        .await;
    assert!(
        f.svc
            .run_due(Some(t("2026-10-05T08:30:00Z")))
            .await
            .unwrap()
            .ran
            .is_empty()
    );
    f.at("2026-10-07T10:00:00Z"); // two runs missed
    let r = f.svc.run_due(None).await.unwrap();
    assert_eq!(r.ran.len(), 1);
    assert_eq!((r.ran[0].project_id.as_str(), r.ran[0].total), ("p1", 1));
    assert!(r.ran[0].message_id.is_some());
    let s = f.svc.get_settings("p1").await.unwrap();
    assert_eq!(s.last_run_at.as_deref(), Some("2026-10-07T10:00:00.000Z"));
    assert_eq!(s.next_run_at.as_deref(), Some("2026-10-08T09:00:00.000Z"));
    let (agent, payload): (Option<String>, String) =
        awm_db::query_as("SELECT agent_id, payload::text FROM activity WHERE type = 'review.run'")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(agent, None);
    assert!(
        // `jsonb` prints a space after the colon.
        payload
            .replace(": ", ":")
            .contains(r#""scheduleRun":"auto""#),
        "{payload}"
    );
    assert!(f.svc.run_due(None).await.unwrap().ran.is_empty());
    f.settings(serde_json::json!({"enabled": false, "cron": "0 9 * * *"}))
        .await;
    f.at("2026-10-09T10:00:00Z");
    assert!(f.svc.run_due(None).await.unwrap().ran.is_empty());
}

// Ported from review.test.ts "backs off after a failure and switches the schedule off after SCHEDULE_AUTO_DISABLE_AFTER in a row"
#[tokio::test]
async fn run_due_backs_off_after_a_failure_and_switches_off_after_ten_in_a_row() {
    if crate::on_pg() {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    f.task("thin", "Thin", "todo", "2026-10-05T07:00:00.000Z", "")
        .await;
    f.settings(serde_json::json!({"enabled": true, "cron": "* * * * *"}))
        .await;
    // Node mocks `messages.post` to throw 'boom'; here the message insert fails.
    f.sql("CREATE TRIGGER boom BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'boom'); END")
        .await;
    f.at("2026-10-05T08:01:00Z");
    let first = f.svc.run_due(None).await.unwrap();
    assert_eq!(first.failed.len(), 1);
    assert_eq!(
        (
            first.failed[0].project_id.as_str(),
            first.failed[0].failures,
            first.failed[0].disabled
        ),
        ("p1", 1, false)
    );
    let s = f.svc.get_settings("p1").await.unwrap();
    assert_eq!(s.consecutive_failures, 1);
    assert!(s.last_error.unwrap().contains("boom"));
    assert_eq!(s.last_run_at, None);
    assert!(f.svc.run_due(None).await.unwrap().failed.is_empty()); // backing off
    let mut now = t("2026-10-05T08:01:00Z");
    for i in 2..=SCHEDULE_AUTO_DISABLE_AFTER {
        now += Duration::hours(2);
        f.clock.lock().unwrap().clone_from(&now);
        let r = f.svc.run_due(None).await.unwrap();
        assert_eq!(r.failed[0].failures, i);
        assert_eq!(r.failed[0].disabled, i == SCHEDULE_AUTO_DISABLE_AFTER);
    }
    let s = f.svc.get_settings("p1").await.unwrap();
    assert!(s.enabled);
    assert_eq!(s.next_run_at, None);
    let payload: String =
        awm_db::query_scalar("SELECT payload::text FROM activity WHERE type = 'review.disabled'")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(p["failures"], SCHEDULE_AUTO_DISABLE_AFTER);
    assert!(p["error"].as_str().unwrap().contains("boom"));
    f.sql("DROP TRIGGER boom").await;
    // Saving again re-enables and clears the streak.
    let again = f
        .settings(serde_json::json!({"enabled": true, "cron": "* * * * *"}))
        .await;
    assert_eq!(again.consecutive_failures, 0);
    assert!(again.next_run_at.is_some());
}

#[test]
fn retry_delay_doubles_from_one_minute_up_to_one_hour() {
    assert_eq!(schedule_retry_delay_ms(1), 60_000);
    assert_eq!(schedule_retry_delay_ms(2), 120_000);
    assert_eq!(schedule_retry_delay_ms(6), 1_920_000);
    assert_eq!(schedule_retry_delay_ms(7), 3_600_000);
    assert_eq!(schedule_retry_delay_ms(50), 3_600_000);
}

#[tokio::test]
async fn in_progress_without_a_live_assignee_is_unassigned_not_stale() {
    let f = fx().await;
    let old = "2026-09-20T09:00:00.000Z";
    let recent = "2026-10-05T07:00:00.000Z";
    let wip = "status = 'in_progress'";
    // Notes (and links) after the last holder change do not reset the age.
    f.good_todo("none", "No holder", old, wip).await;
    f.activity("none", recent).await;
    f.good_todo(
        "gone",
        "Removed holder",
        old,
        "status = 'in_progress', assigned_agent_id = 'a1'",
    )
    .await;
    f.good_todo(
        "just-gone",
        "Just removed holder",
        old,
        "status = 'in_progress', assigned_agent_id = 'a2'",
    )
    .await;
    f.good_todo("released", "Just released", old, wip).await;
    f.good_todo("unset", "Just unassigned", old, wip).await;
    for (task, kind, payload) in [
        ("released", "task.released", "{}"),
        (
            "unset",
            "task.updated",
            r#"{"changed":["assignedAgentId"]}"#,
        ),
    ] {
        f.sql(format!(
            "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('{task}-a', 'p1', '{task}', '{kind}', '{payload}', '{recent}')"
        ))
        .await;
    }
    f.sql("UPDATE agents SET removed_at = '2026-10-02T08:00:00.000Z' WHERE id = 'a1'")
        .await;
    f.sql(format!(
        "UPDATE agents SET removed_at = '{recent}' WHERE id = 'a2'"
    ))
    .await;

    let r = f.build().await;
    assert_eq!(
        kinds(&r, ReviewFindingKind::UnassignedInProgress),
        ids(&["none", "gone"])
    );
    assert_eq!(r.counts["unassigned_in_progress"], 2);
    let stale = kinds(&r, ReviewFindingKind::StaleInProgress);
    assert!(!stale.iter().any(|id| ids(&["none", "gone"]).contains(id)));
    let gone = r
        .findings
        .items
        .iter()
        .find(|x| x.task_id.as_deref() == Some("gone"))
        .unwrap();
    assert_eq!(gone.age_days, Some(3));
}

#[tokio::test]
async fn thin_todo_skips_owner_action_tasks() {
    let f = fx().await;
    let at = "2026-10-05T07:00:00.000Z";
    f.task("mine", "Buy a domain", "todo", at, "owner_action = TRUE")
        .await;
    f.task("thin", "Thin", "todo", at, "").await;

    let r = f.build().await;
    assert_eq!(kinds(&r, ReviewFindingKind::ThinTodo), ids(&["thin"]));
    assert_eq!(r.counts["thin_todo"], 1);
}
