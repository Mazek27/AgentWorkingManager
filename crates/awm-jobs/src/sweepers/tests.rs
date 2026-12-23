//! Ported from `stale-sweeper.test.ts`, `archive-sweeper.test.ts`, `message-retention-sweeper.test.ts` and
//! `maintenance-sweeper.test.ts`. The Node tests drive fake services on fake timers; here a tick runs against the
//! real services at a time passed in, and the timers themselves are the runner's tests (`tests.rs`).

use super::*;
use crate::testutil::{Fx, TempDir, fx, fx_at};
use awm_core::leader::now_ms;
use awm_shared::model_d::ServerSettingsPatch;

const MIN: i64 = 60_000;
const DAY: i64 = 86_400_000;

async fn open_task(f: &Fx, id: &str, project: &str, status: &str, agent: Option<&str>, at: &str) {
    let agent = agent.map_or("NULL".to_string(), |a| format!("'{a}'"));
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, status, assigned_agent_id, created_at, updated_at) \
         VALUES ('{id}', '{project}', 'x', '{status}', {agent}, '{at}', '{at}')"
    ))
    .await;
}

async fn set(f: &Fx, patch: serde_json::Value) {
    f.services
        .get::<ServerSettingsService>()
        .update(serde_json::from_value::<ServerSettingsPatch>(patch).unwrap())
        .await
        .unwrap();
}

// --- stale-sweeper.test.ts

#[tokio::test]
async fn stale_tick_marks_silent_agents_orphans_their_tasks_and_reports_to_the_metrics() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    open_task(
        &f,
        "t1",
        &project,
        "in_progress",
        Some(&agent),
        "2020-01-01T00:00:00.000Z",
    )
    .await;
    let r = stale_tick(&f.services, &f.metrics, now_ms() + 20 * MIN).await;
    assert_eq!(
        (r.agents_marked_stale, r.tasks_orphaned, r.failed),
        (1, 1, false)
    );
    let text = f.metrics.render();
    assert!(text.contains("awm_stale_sweeps_total 1"), "{text}");
    assert!(text.contains("awm_stale_sweep_errors_total 0"), "{text}");
    // marked once: the next tick finds nothing new
    let again = stale_tick(&f.services, &f.metrics, now_ms() + 21 * MIN).await;
    assert_eq!((again.agents_marked_stale, again.tasks_orphaned), (0, 0));
    assert!(f.metrics.render().contains("awm_stale_sweeps_total 2"));
}

#[tokio::test]
async fn stale_tick_with_the_threshold_off_skips_the_stale_sweep_but_still_runs() {
    let f = fx().await;
    f.register("alice", "demo").await;
    set(&f, serde_json::json!({"staleAfterMin": 0})).await;
    let r = stale_tick(&f.services, &f.metrics, now_ms() + 600 * MIN).await;
    assert_eq!((r.agents_marked_stale, r.failed), (0, false));
    assert!(f.metrics.render().contains("awm_stale_sweeps_total 1"));
    // the stored setting wins over the default and is read on every tick
    set(&f, serde_json::json!({"staleAfterMin": 5})).await;
    let r = stale_tick(&f.services, &f.metrics, now_ms() + 10 * MIN).await;
    assert_eq!(r.agents_marked_stale, 1);
}

#[tokio::test]
async fn stale_tick_does_not_mark_a_recently_seen_agent() {
    let f = fx().await;
    f.register("alice", "demo").await;
    let r = stale_tick(&f.services, &f.metrics, now_ms() + 14 * MIN).await;
    assert_eq!(r.agents_marked_stale, 0);
}

#[tokio::test]
async fn stale_tick_unassigns_the_todo_of_an_agent_gone_for_more_than_three_days() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let at = "2020-01-01T00:00:00.000Z";
    open_task(&f, "todo", &project, "todo", Some(&agent), at).await;
    open_task(&f, "busy", &project, "in_progress", Some(&agent), at).await;
    let t0 = now_ms() + DAY;
    let held = "SELECT count(*) FROM tasks WHERE assigned_agent_id IS NOT NULL";
    stale_tick(&f.services, &f.metrics, t0).await; // marks the agent stale
    stale_tick(&f.services, &f.metrics, t0 + 3 * DAY).await;
    assert_eq!(f.count(held).await, 2);
    let r = stale_tick(&f.services, &f.metrics, t0 + 3 * DAY + MIN).await;
    assert!(!r.failed);
    assert_eq!(f.count(held).await, 1);
    assert_eq!(
        f.count("SELECT count(*) FROM activity WHERE type = 'task.released' AND task_id = 'todo'")
            .await,
        1
    );
}

#[tokio::test]
async fn stale_tick_keeps_an_agent_listed_until_its_todo_is_unassigned() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let at = "2020-01-01T00:00:00.000Z";
    open_task(&f, "todo", &project, "todo", Some(&agent), at).await;
    let listed = "SELECT count(*) FROM agents WHERE removed_at IS NULL";
    let held = "SELECT count(*) FROM tasks WHERE assigned_agent_id IS NOT NULL";
    let t0 = now_ms() + DAY;
    let r = stale_tick(&f.services, &f.metrics, t0).await;
    assert_eq!((r.agents_marked_stale, f.count(listed).await), (1, 1));
    stale_tick(&f.services, &f.metrics, t0 + 3 * DAY + MIN).await; // unassigns, after the removal step
    assert_eq!((f.count(held).await, f.count(listed).await), (0, 1));
    stale_tick(&f.services, &f.metrics, t0 + 3 * DAY + 2 * MIN).await;
    assert_eq!(f.count(listed).await, 0);
}

#[tokio::test]
async fn stale_tick_reports_a_failing_step_and_still_counts_the_tick() {
    let f = fx().await;
    f.sql("DROP TABLE agents").await;
    let r = stale_tick(&f.services, &f.metrics, now_ms()).await;
    assert!(r.failed);
    let text = f.metrics.render();
    assert!(text.contains("awm_stale_sweeps_total 1"), "{text}");
    assert!(text.contains("awm_stale_sweep_errors_total 1"), "{text}");
}

// --- archive-sweeper.test.ts

#[tokio::test]
async fn archive_tick_archives_old_done_tasks_with_the_stored_setting() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    open_task(
        &f,
        "old",
        &project,
        "done",
        None,
        "2020-01-01T00:00:00.000Z",
    )
    .await;
    let recent = awm_core::leader::iso(now_ms());
    open_task(&f, "new", &project, "done", None, &recent).await;
    open_task(
        &f,
        "todo",
        &project,
        "todo",
        None,
        "2020-01-01T00:00:00.000Z",
    )
    .await;
    set(&f, serde_json::json!({"archiveAfterDays": 0})).await;
    assert_eq!(
        archive_tick(&f.services).await,
        0,
        "0 days turns the sweep off"
    );
    set(&f, serde_json::json!({"archiveAfterDays": 14})).await;
    assert_eq!(archive_tick(&f.services).await, 1);
    assert_eq!(
        f.count("SELECT count(*) FROM tasks WHERE archived_at IS NOT NULL")
            .await,
        1
    );
    assert_eq!(
        archive_tick(&f.services).await,
        0,
        "nothing left to archive"
    );
    let row: String =
        awm_db::sqlx::query_scalar("SELECT id FROM tasks WHERE archived_at IS NOT NULL")
            .fetch_one(f.db.pool())
            .await
            .unwrap();
    assert_eq!(row, "old");
}

// --- message-retention-sweeper.test.ts

#[test]
fn message_retention_days_parses_the_variable() {
    assert_eq!(message_retention_days(None), 14.0);
    assert_eq!(message_retention_days(Some("  ")), 14.0);
    assert_eq!(message_retention_days(Some("off")), 0.0);
    assert_eq!(message_retention_days(Some("OFF")), 0.0);
    assert_eq!(message_retention_days(Some("0")), 0.0);
    assert_eq!(message_retention_days(Some("30")), 30.0);
    assert_eq!(message_retention_days(Some("0.5")), 0.5);
    assert_eq!(message_retention_days(Some("-1")), 14.0);
    assert_eq!(message_retention_days(Some("abc")), 14.0);
}

#[tokio::test]
async fn message_retention_tick_deletes_old_agent_broadcasts_only() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let now = now_ms();
    let (old, fresh) = (
        awm_core::leader::iso(now - 20 * DAY),
        awm_core::leader::iso(now - DAY),
    );
    let ins = |id: &str, from: &str, to: &str, at: &str| {
        format!(
            "INSERT INTO messages (id, project_id, from_agent_id, to_agent_id, text, created_at) \
             VALUES ('{id}', '{project}', {from}, {to}, 'x', '{at}')"
        )
    };
    let a = format!("'{agent}'");
    f.sql(&ins("m-old-broadcast", &a, "NULL", &old)).await;
    f.sql(&ins("m-fresh-broadcast", &a, "NULL", &fresh)).await;
    f.sql(&ins("m-old-direct", &a, &a, &old)).await;
    f.sql(&ins("m-old-human", "NULL", "NULL", &old)).await;
    assert_eq!(
        message_retention_tick(&f.services, 0.0, now).await,
        0,
        "off"
    );
    assert_eq!(message_retention_tick(&f.services, 14.0, now).await, 1);
    assert_eq!(f.count("SELECT count(*) FROM messages").await, 3);
    assert_eq!(message_retention_tick(&f.services, 14.0, now).await, 0);
}

// --- notification and device-code sweeps

#[tokio::test]
async fn notification_and_device_code_ticks_run_without_rows() {
    let f = fx().await;
    assert_eq!(notification_tick(&f.services, now_ms()).await, 0);
    assert_eq!(device_code_tick(&f.services).await, 0);
}

// --- maintenance-sweeper.test.ts

#[test]
fn maintenance_interval_ms_parses_the_variable() {
    let day = 24 * 3_600_000;
    assert_eq!(maintenance_interval_ms(None), day);
    assert_eq!(maintenance_interval_ms(Some("")), day);
    assert_eq!(maintenance_interval_ms(Some("6")), 6 * 3_600_000);
    assert_eq!(maintenance_interval_ms(Some("0.5")), 1_800_000);
    assert_eq!(maintenance_interval_ms(Some("0")), 0);
    assert_eq!(maintenance_interval_ms(Some("-1")), day);
    assert_eq!(maintenance_interval_ms(Some("soon")), day);
}

async fn due(f: &Fx) -> Option<String> {
    awm_db::sqlx::query_scalar::<_, String>(
        "SELECT expires_at FROM leases WHERE name = 'maintenance'",
    )
    .fetch_optional(f.db.pool())
    .await
    .unwrap()
}

#[tokio::test]
async fn maintenance_runs_when_the_stored_due_time_passed_and_moves_it_on() {
    let dir = TempDir::new("maint");
    let f = fx_at(dir.path().join("awm.db").to_str().unwrap(), |s| s).await;
    let (every, t0) = (3_600_000, 1_800_000_000_000_i64);
    maintenance_seed(&f.db, "a:1:x", every, t0).await;
    assert_eq!(due(&f).await.unwrap(), awm_core::leader::iso(t0 + every));
    // not due yet: nothing runs and the due time stays
    assert!(
        maintenance_tick(&f.db, "a:1:x", every, t0 + every - 1)
            .await
            .is_none()
    );
    assert_eq!(due(&f).await.unwrap(), awm_core::leader::iso(t0 + every));
    // due: one pass, the due time moves one interval past `now`
    let r = maintenance_tick(&f.db, "a:1:x", every, t0 + every)
        .await
        .expect("pass ran");
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(
        due(&f).await.unwrap(),
        awm_core::leader::iso(t0 + 2 * every)
    );
    assert!(
        maintenance_tick(&f.db, "a:1:x", every, t0 + every + 1)
            .await
            .is_none()
    );
}

#[tokio::test]
async fn seeding_keeps_an_earlier_due_time_and_pulls_a_later_one_in() {
    let dir = TempDir::new("seed");
    let f = fx_at(dir.path().join("awm.db").to_str().unwrap(), |s| s).await;
    let (every, t0) = (3_600_000, 1_800_000_000_000_i64);
    maintenance_seed(&f.db, "a:1:x", every, t0).await;
    maintenance_seed(&f.db, "b:2:y", every, t0 + 600_000).await; // a restart: the stored one is earlier, it stays
    assert_eq!(due(&f).await.unwrap(), awm_core::leader::iso(t0 + every));
    maintenance_seed(&f.db, "b:2:y", 600_000, t0).await; // a shorter interval pulls it in
    assert_eq!(due(&f).await.unwrap(), awm_core::leader::iso(t0 + 600_000));
}

#[tokio::test]
async fn only_one_of_two_processes_fires_a_due_pass() {
    let dir = TempDir::new("race");
    let path = dir.path().join("awm.db");
    let f = fx_at(path.to_str().unwrap(), |s| s).await;
    let other = awm_db::Db::<ServerEvent>::open(&path).await.unwrap(); // the second process on the same file
    let (every, t0) = (3_600_000, 1_800_000_000_000_i64);
    maintenance_seed(&f.db, "a:1:x", every, t0).await;
    let now = t0 + every;
    let (a, b) = tokio::join!(
        maintenance_tick(&f.db, "a:1:x", every, now),
        maintenance_tick(&other, "b:2:y", every, now)
    );
    assert_eq!(
        [a.is_some(), b.is_some()].iter().filter(|r| **r).count(),
        1,
        "exactly one process runs the pass"
    );
}
