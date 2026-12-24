//! Ported from `note-entries.test.ts`. The cases that go through `tasks.addNote` / `tasks.release` / `tasks.get` /
//! `trash.purge` use `add` / `for_detail` directly; those services' own parts belong to their tickets.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use serde_json::json;
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: NoteEntriesService,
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
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't'), ('o1', 'p1', 'O', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't1', 'a', 't', 't'), ('s2', 't1', 'b', 't', 't'), ('x1', 'o1', 'x', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    let svc = NoteEntriesService::build(&Services::new(ctx.clone()));
    Fx { ctx, svc, events }
}

impl Fx {
    async fn add(&self, task: &str, text: &str, sub: Option<&str>, at: Option<&str>) -> NoteEntry {
        self.svc
            .add_standalone(task, text, sub, &Actor::default(), at)
            .await
            .unwrap()
    }

    async fn list(&self, task: &str, q: serde_json::Value) -> Result<NoteEntriesPage, AwmError> {
        let q: ListNoteEntriesQuery = serde_json::from_value(q).unwrap();
        self.svc.list(task, &q).await
    }
}

fn bodies(p: &NoteEntriesPage) -> Vec<&str> {
    p.entries.iter().map(|e| e.body.as_str()).collect()
}

// Ported from "add writes a task-level or subtask entry with its author; no activity and no events of its own"
#[tokio::test]
async fn add_writes_an_entry_with_its_author_and_no_events_or_activity() {
    let f = fx().await;
    let own = f
        .svc
        .add_standalone("t1", "task note", None, &Actor::agent("a1"), None)
        .await
        .unwrap();
    let sub = f.add("t1", "step note", Some("s1"), None).await;
    assert_eq!(
        (
            own.task_id.as_str(),
            own.subtask_id.as_deref(),
            own.body.as_str(),
            own.agent_name.as_deref()
        ),
        ("t1", None, "task note", Some("alice"))
    );
    assert_eq!(
        (
            sub.subtask_id.as_deref(),
            sub.agent_id.as_deref(),
            sub.agent_name.as_deref()
        ),
        (Some("s1"), None, None)
    );
    assert!(f.events.lock().unwrap().is_empty());
    let n: i64 = awm_db::query_scalar("SELECT COUNT(*) FROM activity")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}

// Ported from "add rejects a subtask of another task, a trashed subtask and a deleted task with NotFoundError"
#[tokio::test]
async fn add_rejects_foreign_trashed_subtask_and_deleted_task() {
    let f = fx().await;
    let add = |task: &'static str, sub: Option<&'static str>| {
        let svc = f.svc.clone();
        async move {
            svc.add_standalone(task, "x", sub, &Actor::default(), None)
                .await
                .unwrap_err()
                .to_string()
        }
    };
    assert!(add("t1", Some("x1")).await.starts_with("Subtask not found"));
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = 'd' WHERE id = 's2'",
    )
    .await;
    assert!(
        add("t1", Some("s2"))
            .await
            .contains("restore_task with subtaskId")
    );
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 'd' WHERE id = 'o1'").await;
    let e = add("o1", None).await;
    assert!(
        e.starts_with("Task not found: o1 (deleted; restore_task to undo)"),
        "{e}"
    );
    let e = f.list("nope", json!({})).await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)));
    // a failed add left nothing behind
    assert_eq!(f.list("t1", json!({})).await.unwrap().total, 0);
}

// Ported from "list pages newest first by before / limit; total counts all; subtaskId filters"
#[tokio::test]
async fn list_pages_newest_first_by_before_and_limit() {
    let f = fx().await;
    for i in 0..4 {
        f.add(
            "t1",
            &format!("n{i}"),
            None,
            Some(&format!("2026-10-08T10:0{i}:00.000Z")),
        )
        .await;
    }
    f.add("t1", "sub", Some("s1"), Some("2026-10-08T10:09:00.000Z"))
        .await;
    let first = f.list("t1", json!({"limit": 2})).await.unwrap();
    assert_eq!(bodies(&first), ["sub", "n3"]);
    assert_eq!(first.total, 5);
    let before = first.entries.last().unwrap().created_at.clone();
    let next = f
        .list("t1", json!({"limit": 2, "before": before}))
        .await
        .unwrap();
    assert_eq!(bodies(&next), ["n2", "n1"]);
    assert_eq!(next.total, 5);
    let only = f.list("t1", json!({"subtaskId": "s1"})).await.unwrap();
    assert_eq!((bodies(&only), only.total), (vec!["sub"], 1));
}

// Ported from "list pages by beforeId without skipping entries written in the same millisecond"
#[tokio::test]
async fn list_pages_by_before_id_within_one_millisecond() {
    let f = fx().await;
    for i in 0..5 {
        f.add(
            "t1",
            &format!("n{i}"),
            None,
            Some("2026-10-08T10:00:00.000Z"),
        )
        .await;
    }
    let first = f.list("t1", json!({"limit": 2})).await.unwrap();
    assert_eq!(bodies(&first), ["n4", "n3"]);
    let id = first.entries.last().unwrap().id.clone();
    let second = f
        .list("t1", json!({"limit": 2, "beforeId": id}))
        .await
        .unwrap();
    assert_eq!(bodies(&second), ["n2", "n1"]);
    let id = second.entries.last().unwrap().id.clone();
    let last = f
        .list("t1", json!({"limit": 2, "beforeId": id}))
        .await
        .unwrap();
    assert_eq!(bodies(&last), ["n0"]);
    assert_eq!(last.total, 5);
    // The cursor must be an entry of this task.
    let foreign = f.add("o1", "x", None, None).await;
    let e = f
        .list("t1", json!({"beforeId": foreign.id}))
        .await
        .unwrap_err();
    assert!(e.to_string().starts_with("Note entry not found"), "{e}");
    let e = f.list("t1", json!({"beforeId": "nope"})).await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)));
}

// Ported from "TaskDetail embeds the newest NOTE_ENTRIES_IN_DETAIL entries oldest first, with the total"
#[tokio::test]
async fn task_detail_embeds_the_newest_entries_oldest_first_with_the_total() {
    let f = fx().await;
    for i in 0..NOTE_ENTRIES_IN_DETAIL + 5 {
        f.add("t1", &format!("n{i}"), None, None).await;
    }
    let d = f.svc.for_detail("t1").await.unwrap();
    assert_eq!(d.note_entries.len(), NOTE_ENTRIES_IN_DETAIL);
    assert_eq!(d.note_entries[0].body, "n5");
    assert_eq!(
        d.note_entries.last().unwrap().body,
        format!("n{}", NOTE_ENTRIES_IN_DETAIL + 4)
    );
    assert_eq!(d.note_entries_total, NOTE_ENTRIES_IN_DETAIL as i64 + 5);
}

// Ported from "a trashed subtask hides its entries until restored; the trash view still shows them; purge deletes them"
#[tokio::test]
async fn a_trashed_subtask_hides_its_entries_until_restored() {
    let f = fx().await;
    f.add("t1", "task", None, None).await;
    f.add("t1", "step", Some("s1"), None).await;
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = 'd' WHERE id = 's1'",
    )
    .await;
    let d = f.svc.for_detail("t1").await.unwrap();
    assert_eq!(
        d.note_entries
            .iter()
            .map(|e| e.body.as_str())
            .collect::<Vec<_>>(),
        ["task"]
    );
    assert_eq!(f.list("t1", json!({})).await.unwrap().total, 1);
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = NULL WHERE id = 's1'",
    )
    .await;
    assert_eq!(f.svc.for_detail("t1").await.unwrap().note_entries_total, 2);
    // A deleted task: `list` refuses, the trash view (`for_detail`) still shows its entries.
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 'd' WHERE id = 't1'").await;
    assert!(f.list("t1", json!({})).await.is_err());
    assert_eq!(f.svc.for_detail("t1").await.unwrap().note_entries_total, 2);
    // Purge (row delete) cascades.
    exec(&f.ctx, "DELETE FROM tasks WHERE id = 't1'").await;
    let n: i64 = awm_db::query_scalar("SELECT COUNT(*) FROM note_entries")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}
