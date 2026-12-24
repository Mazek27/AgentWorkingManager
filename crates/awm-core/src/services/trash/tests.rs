//! Ported from `services.test.ts` ("trash.purge ..."). Rows are plain INSERTs (tasks / subtasks services are ported
//! separately); `cli/purge.test.ts` and the other tests that call `trash.purge` as cleanup belong to their own tickets.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TrashService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn sql(ctx: &ServiceContext, q: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn count(ctx: &ServiceContext, q: &str) -> i64 {
    awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(q.to_string()))
        .fetch_one(ctx.db.pool())
        .await
        .unwrap()
}

const OLD: &str = "2026-01-01T00:00:00.000Z";

/// Project `demo` (p1) with trashed old task `t` (2 subtasks), live task `other` (1 deleted old subtask, 1 live one),
/// a freshly trashed task `fresh`; project `second` (p2) with trashed old task `t2`.
async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let fresh = crate::util::now();
    for q in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't'), ('p2', 'second', 't', 't')".to_string(),
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('ag', 'alice', 'p1', 't', 't')".to_string(),
        format!("INSERT INTO tasks (id, project_id, title, created_at, updated_at, deleted_at) VALUES ('t', 'p1', 'T', 't', 't', '{OLD}'), ('t2', 'p2', 'P2 task', 't', 't', '{OLD}'), ('fresh', 'p1', 'Fresh', 't', 't', '{fresh}')"),
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('other', 'p1', 'Other', 't', 't')".to_string(),
        format!("INSERT INTO subtasks (id, task_id, title, created_at, updated_at, deleted_at) VALUES ('s1', 't', 'a', 't', 't', NULL), ('s2', 't', 'b', 't', 't', NULL), ('so1', 'other', 'gone', 't', 't', '{OLD}')"),
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('so2', 'other', 'kept', 't', 't')".to_string(),
        "INSERT INTO activity (id, project_id, task_id, subtask_id, agent_id, type, payload, created_at) VALUES \
         ('x1', 'p1', 't', NULL, 'ag', 'task.deleted', '{}', 't'), ('x2', 'p1', 'other', 'so1', 'ag', 'subtask.deleted', '{}', 't'), ('x3', 'p1', 't', 's1', 'ag', 'subtask.updated', '{}', 't')".to_string(),
    ] {
        sql(&ctx, &q).await;
    }
    let svc = Services::new(ctx.clone()).start().get::<TrashService>();
    Fx { ctx, svc, events }
}

fn row(id: &str, name: &str, tasks: i64, subtasks: i64) -> PurgeProjectResult {
    PurgeProjectResult {
        project_id: id.into(),
        project_name: name.into(),
        tasks,
        subtasks,
    }
}

// Ported from services.test.ts "trash.purge removes only soft-deleted rows older than the cutoff, nulls activity ids and records trash.purged per project"
#[tokio::test]
async fn purge_removes_only_old_soft_deleted_rows_nulls_activity_ids_and_records_per_project() {
    let f = fx().await;
    let now_ms = chrono::DateTime::parse_from_rfc3339("2026-03-01T00:00:00.000Z")
        .unwrap()
        .timestamp_millis();
    let r = f
        .svc
        .purge(PurgeOptions {
            older_than_days: Some(30),
            now_ms: Some(now_ms),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        r,
        PurgeResult {
            dry_run: false,
            projects: vec![row("p1", "demo", 1, 3), row("p2", "second", 1, 0)]
        }
    );
    let c = &f.ctx;
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM tasks WHERE id IN ('t', 't2')").await,
        0
    );
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM subtasks WHERE task_id = 't'").await,
        0
    );
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM tasks WHERE id = 'fresh'").await,
        1
    );
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM subtasks WHERE id = 'so2'").await,
        1
    );
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM subtasks WHERE id = 'so1'").await,
        0
    );
    assert_eq!(
        count(c, "SELECT COUNT(*) FROM activity WHERE task_id = 't'").await,
        0
    );
    assert_eq!(
        count(
            c,
            "SELECT COUNT(*) FROM activity WHERE subtask_id IN ('so1', 's1')"
        )
        .await,
        0
    );
    // The rows stay, detached.
    assert_eq!(
        count(
            c,
            "SELECT COUNT(*) FROM activity WHERE type = 'task.deleted' AND task_id IS NULL"
        )
        .await,
        1
    );
    let (ty, task_id, agent_id, payload): (String, Option<String>, Option<String>, String) =
        awm_db::query_as(
            "SELECT type, task_id, agent_id, payload FROM activity WHERE project_id = 'p1' AND type = 'trash.purged'",
        )
        .fetch_one(c.db.pool())
        .await
        .unwrap();
    assert_eq!(
        (ty.as_str(), task_id, agent_id),
        ("trash.purged", None, None)
    );
    assert_eq!(payload, r#"{"tasks":1,"subtasks":3,"olderThanDays":30}"#);
    let evs = f.events.lock().unwrap().clone();
    assert!(evs.contains(&ServerEvent::new(ServerEventType::TaskChanged, "p1")));
    assert!(evs.contains(&ServerEvent::new(ServerEventType::TaskChanged, "p2")));
}

// Ported from services.test.ts "trash.purge dryRun reports counts and writes nothing; projectId scopes it"
#[tokio::test]
async fn purge_dry_run_counts_writes_nothing_and_project_id_scopes_it() {
    let f = fx().await;
    sql(
        &f.ctx,
        "UPDATE tasks SET deleted_at = NULL WHERE id = 'fresh'",
    )
    .await;
    let before = count(&f.ctx, "SELECT COUNT(*) FROM activity").await;
    let dry = f
        .svc
        .purge(PurgeOptions {
            dry_run: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(dry.dry_run);
    // `so1` is a deleted subtask of the live task `other`: counted with the 2 subtasks of `t`.
    assert_eq!(
        dry.projects,
        vec![row("p1", "demo", 1, 3), row("p2", "second", 1, 0)]
    );
    assert_eq!(count(&f.ctx, "SELECT COUNT(*) FROM activity").await, before);
    assert_eq!(
        count(
            &f.ctx,
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NOT NULL"
        )
        .await,
        2
    );
    assert!(f.events.lock().unwrap().is_empty());

    let scoped = f
        .svc
        .purge(PurgeOptions {
            project_id: Some("p2".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(scoped.projects, vec![row("p2", "second", 1, 0)]);
    assert_eq!(
        count(&f.ctx, "SELECT COUNT(*) FROM tasks WHERE id = 't'").await,
        1
    );
    assert_eq!(
        count(&f.ctx, "SELECT COUNT(*) FROM tasks WHERE id = 't2'").await,
        0
    );
    // Nothing is a day old yet relative to a clock in the past.
    let none = f
        .svc
        .purge(PurgeOptions {
            older_than_days: Some(1),
            now_ms: Some(0),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(none.projects.is_empty());
    assert_eq!(
        f.svc
            .purge(PurgeOptions {
                project_id: Some("nope".into()),
                ..Default::default()
            })
            .await
            .unwrap_err(),
        AwmError::not_found("Project", "nope", None)
    );
}

// Ported from services.test.ts "trash.purge" with no age (`--all`): olderThanDays is null in the payload
#[tokio::test]
async fn purge_all_records_a_null_older_than_days() {
    let f = fx().await;
    f.svc.purge(PurgeOptions::default()).await.unwrap();
    let payload: String = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE project_id = 'p1' AND type = 'trash.purged'",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(payload, r#"{"tasks":2,"subtasks":3,"olderThanDays":null}"#);
}
