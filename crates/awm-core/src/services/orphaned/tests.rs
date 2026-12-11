//! Ported from `services.test.ts` ("orphaned is true only for non-done tasks assigned to a stale agent"), `digest.test.ts`
//! ("reports closed, opened, blocked, questions, orphaned and agents ...", "lists tasks in review ... never as
//! orphaned") and `review-gate.test.ts` ("is not claimable, not orphaned ..."), at the `orphaned_tasks` level.

use super::*;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;

async fn fx() -> awm_db::sqlx::SqlitePool {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let pool = db.pool().clone();
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't'), ('p2', 'two', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at, stale_at) VALUES \
         ('a-old', 'carol', 'p1', 't', 't', '2026-10-04T12:00:00.000Z'), \
         ('a-new', 'dave', 'p1', 't', 't', '2026-10-04T13:00:00.000Z'), \
         ('a-live', 'alice', 'p1', 't', 't', NULL), \
         ('a-other', 'erin', 'p2', 't', 't', '2026-10-01T00:00:00.000Z')",
    ] {
        exec(&pool, sql).await;
    }
    pool
}

async fn exec(pool: &awm_db::sqlx::SqlitePool, q: &str) {
    awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q))
        .execute(pool)
        .await
        .unwrap();
}

async fn task(
    pool: &awm_db::sqlx::SqlitePool,
    id: &str,
    project: &str,
    agent: Option<&str>,
    status: &str,
    extra: &str,
) {
    let agent = agent.map_or("NULL".to_string(), |a| format!("'{a}'"));
    exec(
        pool,
        &format!(
            "INSERT INTO tasks (id, project_id, title, status, assigned_agent_id, created_at, updated_at) \
             VALUES ('{id}', '{project}', 'Title {id}', '{status}', {agent}, 't', 't')"
        ),
    )
    .await;
    if !extra.is_empty() {
        exec(pool, &format!("UPDATE tasks SET {extra} WHERE id = '{id}'")).await;
    }
}

async fn orphaned(pool: &awm_db::sqlx::SqlitePool, project: &str, limit: i64) -> OrphanedTasks {
    let mut c = pool.acquire().await.unwrap();
    orphaned_tasks(&mut c, project, limit).await.unwrap()
}

fn ids(o: &OrphanedTasks) -> Vec<&str> {
    o.items.iter().map(|i| i.task_id.as_str()).collect()
}

// Ported from services.test.ts "orphaned is true only for non-done tasks assigned to a stale agent"
#[tokio::test]
async fn only_open_tasks_held_by_a_stale_agent_are_orphaned() {
    let pool = fx().await;
    task(&pool, "t1", "p1", Some("a-old"), "in_progress", "").await;
    task(&pool, "t2", "p1", Some("a-old"), "todo", "").await;
    task(&pool, "t3", "p1", Some("a-old"), "blocked", "").await;
    task(&pool, "done", "p1", Some("a-old"), "done", "").await;
    task(&pool, "free", "p1", None, "todo", "").await;
    task(&pool, "live", "p1", Some("a-live"), "in_progress", "").await;
    let o = orphaned(&pool, "p1", 10).await;
    assert_eq!(o.total, 3);
    assert_eq!(ids(&o), vec!["t1", "t2", "t3"]);
    assert_eq!(
        o.items[0],
        OrphanedTask {
            task_id: "t1".into(),
            title: "Title t1".into(),
            agent_name: "carol".into(),
            stale_since: "2026-10-04T12:00:00.000Z".into(),
        }
    );
}

// Ported from digest.test.ts "lists tasks in review (review gate): ... never as orphaned" and review-gate.test.ts "is not claimable, not orphaned and not counted in otherOpenCount"
#[tokio::test]
async fn a_task_in_review_is_never_orphaned() {
    let pool = fx().await;
    task(&pool, "r1", "p1", Some("a-old"), "in_review", "").await;
    task(&pool, "r2", "p1", Some("a-new"), "in_review", "").await;
    let o = orphaned(&pool, "p1", 10).await;
    assert_eq!((o.total, o.items.len()), (0, 0));
}

// Ported from services.test.ts "orphaned is true only for non-done tasks assigned to a stale agent" (deleted and archived tasks are not live)
#[tokio::test]
async fn deleted_and_archived_tasks_are_not_orphaned() {
    let pool = fx().await;
    task(&pool, "t1", "p1", Some("a-old"), "in_progress", "").await;
    task(
        &pool,
        "gone",
        "p1",
        Some("a-old"),
        "in_progress",
        "deleted_at = 't'",
    )
    .await;
    task(
        &pool,
        "arch",
        "p1",
        Some("a-old"),
        "in_progress",
        "archived_at = 't'",
    )
    .await;
    let o = orphaned(&pool, "p1", 10).await;
    assert_eq!(o.total, 1);
    assert_eq!(ids(&o), vec!["t1"]);
}

// Ported from digest.test.ts "reports closed, opened, blocked, questions, orphaned and agents for the window (fixed clock)" (the project scope)
#[tokio::test]
async fn only_the_tasks_of_the_project_count() {
    let pool = fx().await;
    task(&pool, "t1", "p1", Some("a-old"), "in_progress", "").await;
    task(&pool, "x1", "p2", Some("a-other"), "in_progress", "").await;
    assert_eq!(ids(&orphaned(&pool, "p1", 10).await), vec!["t1"]);
    assert_eq!(ids(&orphaned(&pool, "p2", 10).await), vec!["x1"]);
    let none = orphaned(&pool, "nope", 10).await;
    assert_eq!((none.total, none.items.len()), (0, 0));
}

// Ported from digest.test.ts "reports closed, opened, blocked, questions, orphaned and agents for the window (fixed clock)" (longest stale first, then id; total counts all, items are cut at the limit)
#[tokio::test]
async fn orders_by_stale_at_then_id_and_limits_the_items_not_the_total() {
    let pool = fx().await;
    task(&pool, "t-c", "p1", Some("a-new"), "in_progress", "").await;
    task(&pool, "t-b", "p1", Some("a-old"), "in_progress", "").await;
    task(&pool, "t-a", "p1", Some("a-new"), "in_progress", "").await;
    task(&pool, "t-d", "p1", Some("a-old"), "todo", "").await;
    let all = orphaned(&pool, "p1", 10).await;
    assert_eq!(ids(&all), vec!["t-b", "t-d", "t-a", "t-c"]);
    let cut = orphaned(&pool, "p1", 3).await;
    assert_eq!(cut.total, 4);
    assert_eq!(ids(&cut), vec!["t-b", "t-d", "t-a"]);
    assert_eq!(orphaned(&pool, "p1", 0).await.items.len(), 0);
}
