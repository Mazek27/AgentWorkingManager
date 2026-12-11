//! Ported from `server-scheduler-boot.test.ts` (a due schedule runs on a tick, catches up, runs the next due run) and
//! the job wrappers of `scheduler.test.ts` (failures are reported, ticks of the other jobs go on). The schedule rules
//! (cron, time zones, catch-up cap, retry backoff) are the cases of `cron.test.ts` / `schedules.test.ts` in
//! `awm-core` (`cron_due`, `schedules`).

use super::*;
use crate::testutil::{Fx, fx};
use awm_core::leader::now_ms;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_core::services::context::Actor;
use awm_integrations::github::GithubClientOptions;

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
