//! Ported from `services.test.ts` ("note versions"). The cases that need `tasks.update` / `subtasks.update` /
//! `trash.purge` call `snapshot` directly with the same arguments; the rest of them belong to those services.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::UserRole;
use serde_json::json;
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: NoteVersionsService,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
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
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't'), ('t2', 'p1', 'O', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't1', 'a', 't', 't'), ('s2', 't1', 'b', 't', 't'), ('x1', 't2', 'x', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    let svc = NoteVersionsService::build(&Services::new(ctx.clone()));
    Fx { ctx, svc, events }
}

impl Fx {
    async fn snap(
        &self,
        task: &str,
        sub: Option<&str>,
        prev: Option<&str>,
        actor: &Actor,
    ) -> Option<String> {
        let target = NoteTarget {
            task_id: task,
            subtask_id: sub,
        };
        self.svc
            .snapshot_standalone(target, prev, actor)
            .await
            .unwrap()
    }

    async fn count(&self) -> i64 {
        awm_db::query_scalar("SELECT COUNT(*) FROM note_versions")
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

fn bodies(v: &[NoteVersion]) -> Vec<&str> {
    v.iter().map(|v| v.body.as_str()).collect()
}

// Ported from "replacing task notes stores previous text and actor"
#[tokio::test]
async fn replacing_task_notes_stores_previous_text_and_actor() {
    let f = fx().await;
    let human = Actor::default();
    f.snap("t1", None, Some("first"), &Actor::agent("a1")).await;
    let versions = f.svc.list("t1", None, None).await.unwrap();
    assert_eq!(versions.len(), 1);
    let v = &versions[0];
    assert_eq!(
        (
            &v.task_id[..],
            &v.subtask_id,
            &v.body[..],
            v.agent_id.as_deref(),
            v.agent_name.as_deref()
        ),
        ("t1", &None, "first", Some("a1"), Some("alice"))
    );
    f.snap("t1", None, Some("second"), &human).await;
    let got: Vec<_> = f
        .svc
        .list("t1", None, None)
        .await
        .unwrap()
        .into_iter()
        .map(|v| (v.body, v.agent_name))
        .collect();
    assert_eq!(
        got,
        vec![
            ("second".into(), None),
            ("first".into(), Some("alice".into()))
        ]
    );
    // No activity, no events.
    assert!(f.events.lock().unwrap().is_empty());
}

// Ported from "first write to null/blank notes creates no version"
#[tokio::test]
async fn first_write_to_null_or_blank_notes_creates_no_version() {
    let f = fx().await;
    assert_eq!(f.snap("t1", None, None, &Actor::default()).await, None);
    assert_eq!(
        f.snap("t1", None, Some("   "), &Actor::default()).await,
        None
    );
    assert_eq!(f.snap("t1", None, Some(""), &Actor::default()).await, None);
    assert_eq!(f.svc.list("t1", None, None).await.unwrap(), vec![]);
}

// Ported from "clearing notes with null stores the old text"
#[tokio::test]
async fn clearing_notes_stores_the_old_text_and_body_reads_it() {
    let f = fx().await;
    let id = f
        .snap("t1", None, Some("keep me"), &Actor::default())
        .await
        .unwrap();
    assert_eq!(
        bodies(&f.svc.list("t1", None, None).await.unwrap()),
        ["keep me"]
    );
    assert_eq!(f.svc.body(&id).await.unwrap().as_deref(), Some("keep me"));
    assert_eq!(f.svc.body("gone").await.unwrap(), None);
}

// Ported from "subtask replace is scoped to the subtask; task list excludes subtask rows"
#[tokio::test]
async fn subtask_versions_are_scoped_to_the_subtask() {
    let f = fx().await;
    f.snap("t1", Some("s1"), Some("a1"), &Actor::agent("a1"))
        .await;
    f.snap("t1", Some("s2"), Some("b1"), &Actor::default())
        .await;
    let a = f.svc.list("t1", Some("s1"), None).await.unwrap();
    assert_eq!(
        (
            a.len(),
            a[0].task_id.as_str(),
            a[0].subtask_id.as_deref(),
            a[0].body.as_str(),
            a[0].agent_name.as_deref()
        ),
        (1, "t1", Some("s1"), "a1", Some("alice"))
    );
    assert_eq!(
        bodies(&f.svc.list("t1", Some("s2"), None).await.unwrap()),
        ["b1"]
    );
    assert_eq!(f.svc.list("t1", None, None).await.unwrap(), vec![]);
}

// Ported from "list throws NotFoundError for unknown task and for subtask of another task"
#[tokio::test]
async fn list_throws_not_found_for_unknown_task_and_foreign_subtask() {
    let f = fx().await;
    let e = f.svc.list("nope", None, None).await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)));
    let e = f.svc.list("t1", Some("x1"), None).await.unwrap_err();
    assert!(e.to_string().starts_with("Subtask not found"), "{e}");
    let e = f.svc.list("t1", Some("nope"), None).await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)));
}

// Ported from "retention keeps newest NOTE_VERSIONS_PER_TARGET"
#[tokio::test]
async fn retention_keeps_newest_versions_per_target() {
    let f = fx().await;
    f.snap("t1", Some("s1"), Some("sub"), &Actor::default())
        .await;
    let writes = NOTE_VERSIONS_PER_TARGET + 5;
    // Same millisecond is likely: the rowid tie-break keeps the order.
    for i in 0..writes {
        f.snap("t1", None, Some(&format!("v{i}")), &Actor::default())
            .await;
    }
    let versions = f.svc.list("t1", None, None).await.unwrap();
    assert_eq!(versions.len(), NOTE_VERSIONS_PER_TARGET);
    assert_eq!(versions[0].body, format!("v{}", writes - 1));
    assert_eq!(
        versions.last().unwrap().body,
        format!("v{}", writes - NOTE_VERSIONS_PER_TARGET)
    );
    assert_eq!(f.svc.list("t1", Some("s1"), None).await.unwrap().len(), 1);
    assert_eq!(f.count().await, NOTE_VERSIONS_PER_TARGET as i64 + 1);
    assert_eq!(f.svc.list("t1", None, Some(3)).await.unwrap().len(), 3);
}

// Ported from "failing update rolls back the snapshot"
#[tokio::test]
async fn a_failing_transaction_rolls_back_the_snapshot() {
    let f = fx().await;
    let svc = f.svc.clone();
    let res: Result<(), AwmError> = f
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                let target = NoteTarget {
                    task_id: "t1",
                    subtask_id: None,
                };
                svc.snapshot(tx, target, Some("old"), &Actor::default())
                    .await?;
                Err(AwmError::Internal("boom".into()))
            })
        })
        .await;
    assert!(res.is_err());
    assert_eq!(f.count().await, 0);
}

// Ported from "task delete, subtask delete and sync prune keep the rows; purge cascade-deletes them" (the cascade)
#[tokio::test]
async fn deleting_the_task_row_cascades_to_its_versions() {
    let f = fx().await;
    f.snap("t1", None, Some("1"), &Actor::default()).await;
    f.snap("t1", Some("s1"), Some("1"), &Actor::default()).await;
    assert_eq!(f.count().await, 2);
    exec(&f.ctx, "DELETE FROM subtasks WHERE id = 's1'").await;
    assert_eq!(f.count().await, 1);
    exec(&f.ctx, "DELETE FROM tasks WHERE id = 't1'").await;
    assert_eq!(f.count().await, 0);
}

// Ported from "users.test.ts" (human rows carry the request's user)
#[tokio::test]
async fn a_human_snapshot_carries_the_request_user() {
    let f = fx().await;
    let user = RequestUser {
        id: "u1".into(),
        name: "Karl".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    run_as_user(Some(user), f.snap("t1", None, Some("x"), &Actor::default())).await;
    let v = &f.svc.list("t1", None, None).await.unwrap()[0];
    assert_eq!(
        (v.user_id.as_deref(), v.user_name.as_deref()),
        (Some("u1"), Some("Karl"))
    );
    assert_eq!(v.agent_id, None);
}

// Ported from "task.updated activity never carries notes text (replaced notes are referenced by their version)"
#[test]
fn undo_data_references_non_blank_notes_by_version_and_keeps_blank_ones() {
    let cur = json!({"notes": "secret", "title": "T"});
    let cur = cur.as_object().unwrap();
    assert_eq!(
        Value::Object(undo_data(cur, &["notes"], Some("v1"))),
        json!({"notesVersionId": "v1"})
    );
    let cur = json!({"notes": null});
    assert_eq!(
        Value::Object(undo_data(cur.as_object().unwrap(), &["notes"], None)),
        json!({"before": {"notes": null}})
    );
    let cur = json!({"notes": "n", "title": "T"});
    assert_eq!(
        serde_json::to_string(&undo_data(
            cur.as_object().unwrap(),
            &["title", "notes", "gone"],
            Some("v2")
        ))
        .unwrap(),
        r#"{"before":{"title":"T","gone":null},"notesVersionId":"v2"}"#
    );
    assert!(undo_data(cur.as_object().unwrap(), &[], None).is_empty());
}
