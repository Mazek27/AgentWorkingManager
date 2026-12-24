//! Ported from `http/handoff-feedback.test.ts` (service level; the tasks service is not ported yet, so the handoff
//! is a raw `summary` column write and tasks are raw INSERTs).

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::{ServerEvent, ServerEventType, UserRole};
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: HandoffFeedbackService,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn sql(ctx: &ServiceContext, q: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    sql(
        &ctx,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't')",
    )
    .await;
    for t in ["t1", "t2", "t3"] {
        sql(&ctx, &format!("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('{t}', 'p1', '{t}', 't', 't')")).await;
    }
    let svc = HandoffFeedbackService::build(&Services::new(ctx.clone()));
    Fx { ctx, svc, events }
}

async fn handoff(f: &Fx, task: &str, at: &str) {
    let s = format!(
        r#"{{"changed":"Did it","files":["a.ts"],"remaining":"","agentId":null,"agentName":null,"createdAt":"{at}"}}"#
    );
    sql(
        &f.ctx,
        &format!("UPDATE tasks SET summary = '{s}' WHERE id = '{task}'"),
    )
    .await;
}

fn input(
    kind: HandoffFeedbackKind,
    reason: Option<HandoffFeedbackReason>,
    comment: Option<&str>,
) -> SetHandoffFeedbackInput {
    SetHandoffFeedbackInput {
        kind,
        reason,
        comment: comment.map(str::to_string),
    }
}

async fn count(f: &Fx) -> i64 {
    awm_db::query_scalar("SELECT COUNT(*) FROM handoff_feedback")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap()
}

// Ported from handoff-feedback.test.ts "rejects rating a task without a handoff (409)"
#[tokio::test]
async fn rejects_without_handoff() {
    let f = fx().await;
    let r = f
        .svc
        .set("t1", input(HandoffFeedbackKind::Up, None, None))
        .await;
    assert_eq!(
        r,
        Err(AwmError::Conflict("Task has no handoff to rate".into()))
    );
    assert_eq!(
        f.svc
            .set("nope", input(HandoffFeedbackKind::Up, None, None))
            .await
            .unwrap_err()
            .status(),
        404
    );
}

// Ported from handoff-feedback.test.ts "sets, replaces and clears a rating; the task detail carries it"
#[tokio::test]
async fn sets_replaces_and_clears() {
    let f = fx().await;
    handoff(&f, "t1", "2026-01-01T00:00:00.000Z").await;
    assert_eq!(f.svc.for_task("t1").await.unwrap(), None);

    let up = f
        .svc
        .set(
            "t1",
            input(
                HandoffFeedbackKind::Up,
                Some(HandoffFeedbackReason::Unclear),
                None,
            ),
        )
        .await
        .unwrap();
    assert_eq!(
        (up.kind, up.reason, up.comment, up.task_id.as_str()),
        (HandoffFeedbackKind::Up, None, None, "t1")
    );
    let ev = f.events.lock().unwrap().clone();
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0].r#type, ServerEventType::TaskChanged);
    assert_eq!(ev[0].task_id.as_deref(), Some("t1"));

    let down = f
        .svc
        .set(
            "t1",
            input(
                HandoffFeedbackKind::Down,
                Some(HandoffFeedbackReason::Other),
                Some("no files"),
            ),
        )
        .await
        .unwrap();
    assert_eq!(down.comment.as_deref(), Some("no files"));
    assert_eq!(
        f.svc.for_task("t1").await.unwrap().unwrap().reason,
        Some(HandoffFeedbackReason::Other)
    );
    assert_eq!(count(&f).await, 1, "the second set replaced the first");

    f.events.lock().unwrap().clear();
    f.svc.clear("t1").await.unwrap();
    assert_eq!(f.svc.for_task("t1").await.unwrap(), None);
    assert_eq!(f.events.lock().unwrap().len(), 1);
    f.svc.clear("t1").await.unwrap();
    assert_eq!(
        f.events.lock().unwrap().len(),
        1,
        "an idempotent clear emits nothing"
    );
}

// Ported from handoff-feedback.test.ts "a new handoff starts unrated"
#[tokio::test]
async fn new_handoff_starts_unrated() {
    let f = fx().await;
    handoff(&f, "t1", "2026-01-01T00:00:00.000Z").await;
    f.svc
        .set("t1", input(HandoffFeedbackKind::Up, None, None))
        .await
        .unwrap();
    handoff(&f, "t1", "2026-01-02T00:00:00.000Z").await;
    assert_eq!(f.svc.for_task("t1").await.unwrap(), None);
    assert_eq!(count(&f).await, 1, "the old rating stays");
}

// Ported from handoff-feedback.test.ts: raters are separate (the user behind the request)
#[tokio::test]
async fn one_row_per_rater() {
    let f = fx().await;
    handoff(&f, "t1", "2026-01-01T00:00:00.000Z").await;
    sql(
        &f.ctx,
        "INSERT INTO users (id, name, role, token_hash, created_at) VALUES ('u1', 'Karl', 'member', 'h', 't')",
    )
    .await;
    f.svc
        .set("t1", input(HandoffFeedbackKind::Up, None, None))
        .await
        .unwrap();
    let user = RequestUser {
        id: "u1".into(),
        name: "Karl".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    run_as_user(Some(user), async {
        assert_eq!(f.svc.for_task("t1").await.unwrap(), None);
        f.svc
            .set("t1", input(HandoffFeedbackKind::Down, None, None))
            .await
            .unwrap();
        assert_eq!(
            f.svc
                .for_task("t1")
                .await
                .unwrap()
                .unwrap()
                .user_id
                .as_deref(),
            Some("u1")
        );
    })
    .await;
    assert_eq!(count(&f).await, 2);
}

// Ported from handoff-feedback.test.ts "is aggregated in the project metrics: counts per kind and the top reasons of the downs"
#[tokio::test]
async fn aggregated_stats() {
    let f = fx().await;
    for t in ["t1", "t2", "t3"] {
        handoff(&f, t, "2026-01-01T00:00:00.000Z").await;
    }
    let tl = Some(HandoffFeedbackReason::TooLong);
    f.svc
        .set("t1", input(HandoffFeedbackKind::Down, tl, None))
        .await
        .unwrap();
    f.svc
        .set("t2", input(HandoffFeedbackKind::Down, tl, None))
        .await
        .unwrap();
    f.svc
        .set("t3", input(HandoffFeedbackKind::Up, None, None))
        .await
        .unwrap();
    let mut conn = f.ctx.db.pool().acquire().await.unwrap();
    let s = handoff_feedback_stats(
        &mut conn,
        "p1",
        "2000-01-01T00:00:00.000Z",
        "2999-01-01T00:00:00.000Z",
    )
    .await
    .unwrap();
    assert_eq!(
        s,
        HandoffFeedbackStats {
            up: 1,
            down: 2,
            top_reasons: vec![HandoffReasonCount {
                reason: HandoffFeedbackReason::TooLong,
                count: 2
            }]
        }
    );
    drop(conn);
    sql(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 't1'").await;
    let mut conn = f.ctx.db.pool().acquire().await.unwrap();
    let s = handoff_feedback_stats(
        &mut conn,
        "p1",
        "2000-01-01T00:00:00.000Z",
        "2999-01-01T00:00:00.000Z",
    )
    .await
    .unwrap();
    assert_eq!((s.up, s.down), (1, 1), "trashed tasks are left out");
}
