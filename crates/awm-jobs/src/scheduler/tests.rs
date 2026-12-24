//! Ported from `server-scheduler-boot.test.ts` (a due schedule runs on a tick, catches up, runs the next due run) and
//! the job wrappers of `scheduler.test.ts` (failures are reported, ticks of the other jobs go on). The schedule rules
//! (cron, time zones, catch-up cap, retry backoff) are the cases of `cron.test.ts` / `schedules.test.ts` in
//! `awm-core` (`cron_due`, `schedules`).

use super::*;
use crate::testutil::{Fx, fx};
use awm_core::leader::now_ms;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_core::services::context::Actor;
use awm_core::services::digest::DigestService;
use awm_core::services::webhooks::WebhooksService;
use awm_integrations::github::GithubClientOptions;
use awm_shared::model_d::SetProjectDigestInput;

async fn schedule(f: &Fx, project: &str) -> String {
    f.services
        .get::<SchedulesService>()
        .create(
            project,
            serde_json::from_value(json!({"name": "n", "cron": "0 3 * * *", "title": "Nightly"}))
                .unwrap(),
            &Actor::default(),
        )
        .await
        .unwrap()
        .id
}

async fn make_due(f: &Fx) {
    f.sql("UPDATE schedules SET next_run_at = '2000-01-01T00:00:00.000Z'")
        .await;
}

async fn nightly(f: &Fx) -> i64 {
    f.count("SELECT count(*) FROM tasks WHERE title LIKE 'Nightly %'")
        .await
}

#[tokio::test]
async fn a_tick_creates_the_task_of_a_due_schedule_and_catches_up_once() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    schedule(&f, &project).await;
    let r = recurring_tasks_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!((r.created.len(), nightly(&f).await), (0, 0), "not due yet");
    make_due(&f).await; // as if the server had been down
    let r = recurring_tasks_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!((r.created.len(), nightly(&f).await), (1, 1));
    let r = recurring_tasks_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!(r.created.len(), 0, "the next run is in the future");
    make_due(&f).await;
    recurring_tasks_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!(nightly(&f).await, 2);
}

#[tokio::test]
async fn a_failing_schedule_is_reported_and_counted_without_stopping_the_tick() {
    if std::env::var("AWM_TEST_ON_PG").as_deref() == Ok("1") {
        return; // SQLite-only: sets up an SQLite trigger.
    }
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    schedule(&f, &project).await;
    f.sql("CREATE TRIGGER boom BEFORE INSERT ON tasks WHEN NEW.title LIKE 'Nightly%' BEGIN SELECT RAISE(ABORT, 'boom'); END")
        .await;
    make_due(&f).await;
    let r = recurring_tasks_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!(r.created.len(), 0);
    assert_eq!(r.failed.len(), 1);
    assert_eq!((r.failed[0].name.as_str(), r.failed[0].failures), ("n", 1));
    assert_eq!(nightly(&f).await, 0);
}

#[tokio::test]
async fn due_notifications_are_recorded_once_per_due_date() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let today = awm_core::leader::iso(now_ms())[..10].to_string();
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, status, due_date, created_at, updated_at) \
         VALUES ('t1', '{project}', 'x', 'todo', '{today}', 't', 't')"
    ))
    .await;
    let q = "SELECT count(*) FROM activity WHERE type = 'task.due_soon'";
    due_notifications_tick(&f.services, now_ms()).await;
    assert_eq!(f.count(q).await, 1);
    due_notifications_tick(&f.services, now_ms()).await;
    assert_eq!(f.count(q).await, 1, "already notified for this due date");
}

#[tokio::test]
async fn the_github_pollers_and_orphan_resume_do_nothing_when_github_is_off_or_nothing_is_due() {
    let f = fx().await;
    f.register("alice", "demo").await;
    let github = GithubClient::new(GithubClientOptions {
        enabled: false,
        ..GithubClientOptions::default()
    });
    let pause = MemoryRatePause::default();
    pr_key_sync_tick(&f.services, &github, &pause, now_ms()).await;
    pr_status_tick(&f.services, &github, &pause).await;
    commit_meta_tick(&f.services, &github, &pause).await;
    orphan_resume_tick(&f.services, now_ms()).await;
    assert_eq!(pause.until(), 0);
}

// Ported from `server-digest-boot.test.ts`: a digest that was due while the server was down is queued by the first
// tick, with the public URL of the board in its links, and runs once.
#[tokio::test]
async fn a_due_digest_is_queued_with_the_public_url_and_runs_once() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let webhooks = f.services.get::<WebhooksService>();
    webhooks.update_settings(|s| s.public_url = Some("http://localhost:4123".into()));
    let hook = webhooks
        .create(
            &project,
            serde_json::from_value(json!({
                "name": "chat", "url": "https://hooks.example.com/services/T0/B0/abcdefgh",
                "events": ["task.status_changed"], "format": "slack"
            }))
            .unwrap(),
            &Actor::default(),
        )
        .await
        .unwrap();
    f.services
        .get::<DigestService>()
        .set_settings(
            &project,
            &SetProjectDigestInput {
                cron: "0 9 * * 1".into(),
                timezone: None,
                webhook_id: hook.id,
            },
            &Actor::default(),
        )
        .await
        .unwrap();
    let r = project_digest_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!(r.sent.len(), 0, "not due yet");
    f.sql("UPDATE project_digests SET next_run_at = '2000-01-02T00:00:00.000Z', last_run_at = '2000-01-01T00:00:00.000Z'")
        .await;
    let r = project_digest_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!((r.sent.len(), r.failed.len()), (1, 0));
    let q = "SELECT count(*) FROM webhook_deliveries WHERE event = 'project.digest'";
    assert_eq!(f.count(q).await, 1);
    let envelope: String = awm_db::query_scalar(
        "SELECT envelope::text FROM webhook_deliveries WHERE event = 'project.digest'",
    )
    .fetch_one(f.db.pool())
    .await
    .unwrap();
    let url = serde_json::from_str::<serde_json::Value>(&envelope).unwrap()["url"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(url.starts_with("http://localhost:4123/projects/"), "{url}");
    let r = project_digest_tick(&f.services, now_ms()).await.unwrap();
    assert_eq!(r.sent.len(), 0, "the next run is in the future");
    assert_eq!(f.count(q).await, 1);
}

#[tokio::test]
async fn tips_are_made_once_per_local_day_from_the_daily_hour_on() {
    let f = fx().await;
    f.register("alice", "demo").await; // activity in the last 24 h
    let reports = || f.count("SELECT count(*) FROM tips_reports");
    let today = chrono::Utc::now().date_naive();
    let at = |h: u32| {
        today
            .and_hms_opt(h, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp_millis()
    };
    // The activity of the registration lies in the 24 h before every tick below.
    let earlier = iso(DateTime::from_timestamp_millis(at(TIPS_DAILY_HOUR) - 3_600_000).unwrap());
    f.sql(&format!("UPDATE activity SET created_at = '{earlier}'"))
        .await;
    tips_tick(&f.services, at(TIPS_DAILY_HOUR) - 1).await;
    assert_eq!(reports().await, 0, "before the daily hour");
    tips_tick(&f.services, at(TIPS_DAILY_HOUR)).await;
    assert_eq!(reports().await, 2, "the project and the global report");
    tips_tick(&f.services, at(TIPS_DAILY_HOUR + 1)).await;
    assert_eq!(reports().await, 2, "kept for the rest of the day");
}

#[tokio::test]
async fn project_review_does_nothing_when_no_review_is_due() {
    let f = fx().await;
    f.register("alice", "demo").await;
    project_review_tick(&f.services, now_ms()).await;
    assert_eq!(f.count("SELECT count(*) FROM messages").await, 0);
}
