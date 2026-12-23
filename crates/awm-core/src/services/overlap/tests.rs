//! Ported from `overlap.test.ts`. Tasks and subtasks are plain rows (the tasks / subtasks services are not ported);
//! `addLinks` / `claimWithWarnings` are replaced by the `warn_file_overlaps` call they make, and the list-item case
//! (`svc.tasks.list`) by `overlap_refs_for`, its service-level part.

use super::*;
use crate::events::EventBus;
use crate::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<OverlapService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    for sql in [
        "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'DEM', 't', 't'), ('p2', 'other', 'OTH', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bob', 'p1', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Services::new(ctx.clone()).start().get::<OverlapService>();
    Fx { ctx, svc, events }
}

fn json_list(files: &[&str]) -> String {
    serde_json::to_string(files).unwrap()
}

impl Fx {
    /// A task of project `p1` numbered like its creation order; `files` and the live subtasks' files as given.
    async fn mk(&self, id: &str, number: i64, status: &str, files: &[&str], subs: &[&[&str]]) {
        self.mk_in("p1", id, number, status, files, subs).await;
    }

    async fn mk_in(
        &self,
        project: &str,
        id: &str,
        number: i64,
        status: &str,
        files: &[&str],
        subs: &[&[&str]],
    ) {
        awm_db::sqlx::query(
            "INSERT INTO tasks (id, project_id, title, status, files, number, assigned_agent_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, 'a1', 't', 't')",
        )
        .bind(id)
        .bind(project)
        .bind(id)
        .bind(status)
        .bind(json_list(files))
        .bind(number)
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
        for (i, s) in subs.iter().enumerate() {
            awm_db::sqlx::query(
                "INSERT INTO subtasks (id, task_id, title, files, created_at, updated_at) VALUES (?, ?, 's', ?, 't', 't')",
            )
            .bind(format!("{id}-s{i}"))
            .bind(id)
            .bind(json_list(s))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
        }
    }

    async fn set_files(&self, id: &str, files: &[&str]) {
        awm_db::sqlx::query("UPDATE tasks SET files = ? WHERE id = ?")
            .bind(json_list(files))
            .bind(id)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn find(&self, task: &str, files: Option<&[&str]>) -> Vec<FileOverlap> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        let input = FindFileOverlapsInput {
            project_id: "p1".into(),
            task_id: task.into(),
            files: files.map(|f| f.iter().map(|s| s.to_string()).collect()),
        };
        find_file_overlaps(&mut c, &input).await.unwrap()
    }

    async fn warn(
        &self,
        task: &str,
        number: i64,
        status: Status,
        files: Option<&[&str]>,
        write: bool,
    ) -> Vec<OverlapWarning> {
        let svc = self.svc.clone();
        let mut input = WarnFileOverlapsInput::new(
            OverlapTask {
                id: task.into(),
                project_id: "p1".into(),
                number: Some(number),
                status,
            },
            Actor::agent("a1"),
        );
        input.files = files.map(|f| f.iter().map(|s| s.to_string()).collect());
        input.write = write;
        self.ctx
            .mutate(|tx| Box::pin(async move { svc.warn_file_overlaps(tx, input).await }))
            .await
            .unwrap()
    }

    async fn warn_notes(&self, task: &str) -> Vec<String> {
        awm_db::sqlx::query_scalar(
            "SELECT body FROM note_entries WHERE task_id = ? AND body LIKE 'warn: %' ORDER BY created_at, rowid",
        )
        .bind(task)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn warned_rows(&self, task: &str) -> Vec<String> {
        awm_db::sqlx::query_scalar(
            "SELECT payload FROM activity WHERE task_id = ? AND type = 'task.overlap_warned' ORDER BY rowid",
        )
        .bind(task)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn count(&self, sql: &str) -> i64 {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(sql))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

// Ported from overlap.test.ts "finds open tasks sharing task and subtask files, sorted by number with sorted files"
#[tokio::test]
async fn finds_open_tasks_sharing_task_and_subtask_files() {
    let f = fx().await;
    f.mk("me", 1, "in_progress", &["a.ts", "b.ts"], &[&["c.ts"]])
        .await;
    f.mk("o2", 2, "in_progress", &["c.ts", "x.ts"], &[]).await;
    f.mk("o1", 3, "in_review", &["z.ts"], &[&["b.ts", "a.ts"]])
        .await;
    f.mk("nothing", 4, "in_progress", &["q.ts"], &[]).await;

    let res = f.find("me", None).await;
    let shape: Vec<_> = res
        .iter()
        .map(|r| {
            (
                r.other_task_id.as_str(),
                r.other_status.as_str(),
                r.files.clone(),
            )
        })
        .collect();
    assert_eq!(
        shape,
        [
            ("o2", "in_progress", vec!["c.ts".to_string()]),
            (
                "o1",
                "in_review",
                vec!["a.ts".to_string(), "b.ts".to_string()]
            ),
        ]
    );
    assert_eq!(res[0].other_key, "DEM-2");
    assert_eq!(res[0].other_title, "o2");
}

// Ported from overlap.test.ts "limits the check to the given files"
#[tokio::test]
async fn limits_the_check_to_the_given_files() {
    let f = fx().await;
    f.mk("me", 1, "in_progress", &["a.ts", "b.ts"], &[]).await;
    f.mk("o", 2, "in_progress", &["a.ts", "b.ts"], &[]).await;
    let res = f.find("me", Some(&["b.ts", "nope.ts"])).await;
    assert_eq!(res.len(), 1);
    assert_eq!(res[0].files, ["b.ts"]);
    assert_eq!(f.find("me", Some(&[])).await, vec![]);
}

// Ported from overlap.test.ts "ignores todo, done, archived, trashed, itself and other projects"
#[tokio::test]
async fn ignores_todo_done_archived_trashed_itself_and_other_projects() {
    let f = fx().await;
    f.mk("me", 1, "in_progress", &["a.ts"], &[]).await;
    f.mk("todo", 2, "todo", &["a.ts"], &[]).await;
    f.mk("done", 3, "done", &["a.ts"], &[]).await;
    f.mk("arch", 4, "in_progress", &["a.ts"], &[]).await;
    exec(
        &f.ctx,
        "UPDATE tasks SET archived_at = 't' WHERE id = 'arch'",
    )
    .await;
    f.mk("trash", 5, "in_progress", &["a.ts"], &[]).await;
    exec(
        &f.ctx,
        "UPDATE tasks SET deleted_at = 't' WHERE id = 'trash'",
    )
    .await;
    f.mk_in("p2", "foreign", 1, "in_progress", &["a.ts"], &[])
        .await;
    assert_eq!(f.find("me", None).await, vec![]);
}

// Ported from overlap.test.ts "ignores trashed subtasks of the other task"
#[tokio::test]
async fn ignores_trashed_subtasks_of_the_other_task() {
    let f = fx().await;
    f.mk("me", 1, "in_progress", &["a.ts"], &[]).await;
    f.mk("o", 2, "in_progress", &[], &[&["a.ts"]]).await;
    assert_eq!(f.find("me", None).await.len(), 1);
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = 't' WHERE task_id = 'o'",
    )
    .await;
    assert_eq!(f.find("me", None).await, vec![]);
}

// Ported from overlap.test.ts "writes a note and task.overlap_warned on both tasks and returns warnings; deduped per (pair, file)"
#[tokio::test]
async fn writes_notes_and_overlap_warned_on_both_tasks_deduped_per_pair_and_file() {
    let f = fx().await;
    f.mk("other", 1, "in_progress", &["a.ts", "b.ts"], &[])
        .await;
    f.mk("me", 2, "in_progress", &[], &[]).await;
    f.set_files("me", &["a.ts", "z.ts"]).await;
    f.events.lock().unwrap().clear();

    let res = f
        .warn("me", 2, Status::InProgress, Some(&["a.ts", "z.ts"]), true)
        .await;
    assert_eq!(
        res,
        [OverlapWarning {
            kind: OverlapKind::FileOverlap,
            other_task_id: "other".into(),
            other_key: "DEM-1".into(),
            other_title: "other".into(),
            other_status: Status::InProgress,
            files: vec!["a.ts".into()],
            message: "a.ts also linked by DEM-1 (in_progress)".into(),
        }]
    );
    assert_eq!(
        f.warn_notes("me").await,
        ["warn: a.ts also linked by DEM-1 (in_progress)"]
    );
    assert_eq!(
        f.warn_notes("other").await,
        ["warn: a.ts also linked by DEM-2 (in_progress)"]
    );
    assert_eq!(
        f.warned_rows("me").await,
        [r#"{"taskId":"me","otherTaskId":"other","otherKey":"DEM-1","files":["a.ts"]}"#]
    );
    assert_eq!(
        f.warned_rows("other").await,
        [r#"{"taskId":"other","otherTaskId":"me","otherKey":"DEM-2","files":["a.ts"]}"#]
    );
    // note.added + task.overlap_warned per side, then task.changed for the other task and for the linking one.
    let changed: Vec<String> = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.r#type == ServerEventType::TaskChanged)
        .filter_map(|e| e.task_id.clone())
        .collect();
    assert_eq!(changed, ["other", "me"]);
    let note_added: i64 = f
        .count("SELECT count(*) FROM activity WHERE type = 'note.added'")
        .await;
    assert_eq!(note_added, 2);

    // The other task links z.ts: new for the pair, so one note on each side, written from its side.
    f.set_files("other", &["a.ts", "b.ts", "z.ts"]).await;
    f.warn("other", 1, Status::InProgress, Some(&["z.ts"]), true)
        .await;
    assert_eq!(f.warn_notes("me").await.len(), 2);
    assert_eq!(
        f.warn_notes("other").await,
        [
            "warn: a.ts also linked by DEM-2 (in_progress)",
            "warn: z.ts also linked by DEM-2 (in_progress)",
        ]
    );

    // A new file between the same pair -> exactly one more note on each side.
    f.set_files("me", &["a.ts", "z.ts", "b.ts"]).await;
    let res2 = f
        .warn("me", 2, Status::InProgress, Some(&["b.ts"]), true)
        .await;
    assert_eq!(res2[0].files, ["b.ts"]);
    assert_eq!(f.warn_notes("me").await.len(), 3);
    assert_eq!(
        f.warn_notes("me").await[2],
        "warn: b.ts also linked by DEM-1 (in_progress)"
    );
    assert_eq!(f.warn_notes("other").await.len(), 3);

    // Never a status change, a question or an agent pause.
    assert_eq!(
        f.count("SELECT count(*) FROM tasks WHERE status <> 'in_progress'")
            .await,
        0
    );
    assert_eq!(f.count("SELECT count(*) FROM questions").await, 0);
    assert_eq!(
        f.count("SELECT count(*) FROM agents WHERE paused_at IS NOT NULL OR stop_requested_at IS NOT NULL")
            .await,
        0
    );
}

// Ported from overlap.test.ts "a subtask link of an already-warned file returns the warning but writes nothing new"
#[tokio::test]
async fn an_already_warned_file_returns_the_warning_but_writes_nothing_new() {
    let f = fx().await;
    f.mk("other", 1, "in_progress", &["a.ts", "b.ts"], &[])
        .await;
    f.mk("me", 2, "in_progress", &["a.ts"], &[&[]]).await;
    f.warn("me", 2, Status::InProgress, Some(&["a.ts"]), true)
        .await;
    let res = f
        .warn("me", 2, Status::InProgress, Some(&["a.ts"]), true)
        .await;
    assert_eq!(res[0].other_task_id, "other");
    assert_eq!(f.warn_notes("me").await.len(), 1);
    assert_eq!(f.warned_rows("other").await.len(), 1);
}

// Ported from overlap.test.ts "no warnings without new overlapping files, nor for a done task"
#[tokio::test]
async fn no_warnings_without_overlapping_files_nor_for_a_done_task() {
    let f = fx().await;
    f.mk("other", 1, "in_progress", &["a.ts", "b.ts"], &[])
        .await;
    f.mk("me", 2, "in_progress", &["q.ts"], &[]).await;
    assert_eq!(
        f.warn("me", 2, Status::InProgress, Some(&["q.ts"]), true)
            .await,
        vec![]
    );
    f.mk("done", 3, "done", &["a.ts"], &[]).await;
    assert_eq!(
        f.warn("done", 3, Status::Done, Some(&["a.ts"]), true).await,
        vec![]
    );
    assert!(f.warn_notes("done").await.is_empty());
}

// Ported from overlap.test.ts "claim warns about all the task files once; a repeat claim only returns the warnings"
#[tokio::test]
async fn claim_warns_about_all_the_task_files_once_and_a_repeat_only_returns_them() {
    let f = fx().await;
    f.mk("other", 1, "in_progress", &["a.ts", "b.ts"], &[])
        .await;
    f.mk("me", 2, "in_progress", &["b.ts", "c.ts"], &[]).await;
    let w = f.warn("me", 2, Status::InProgress, None, true).await;
    assert_eq!(
        w.iter()
            .map(|w| (w.other_task_id.as_str(), w.files.clone()))
            .collect::<Vec<_>>(),
        [("other", vec!["b.ts".to_string()])]
    );
    assert_eq!(
        f.warn_notes("me").await,
        ["warn: b.ts also linked by DEM-1 (in_progress)"]
    );
    assert_eq!(f.warned_rows("other").await.len(), 1);

    // write = false: warnings only.
    let again = f.warn("me", 2, Status::InProgress, None, false).await;
    assert_eq!(again.len(), 1);
    assert_eq!(f.warn_notes("me").await.len(), 1);
    // Trashed linking task: nothing, not even warnings.
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 'me'").await;
    assert_eq!(
        f.warn("me", 2, Status::InProgress, None, true).await,
        vec![]
    );
}

// Ported from overlap.test.ts "marks open tasks that share files, drops them once the other task is done"
#[tokio::test]
async fn overlap_refs_mark_open_tasks_that_share_files_and_drop_done_ones() {
    let f = fx().await;
    f.mk("a", 1, "in_progress", &["a.ts"], &[]).await;
    f.mk("b", 2, "in_review", &["x.ts"], &[&["a.ts"]]).await;
    f.mk("c", 3, "in_progress", &["q.ts"], &[]).await;
    f.mk("todo", 4, "todo", &["a.ts"], &[]).await;
    let rows = |statuses: [&str; 4]| -> Vec<OverlapRow> {
        ["a", "b", "c", "todo"]
            .iter()
            .zip(statuses)
            .map(|(id, status)| OverlapRow {
                id: id.to_string(),
                project_id: "p1".into(),
                status: status.into(),
            })
            .collect()
    };
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let map = overlap_refs_for(
        &mut c,
        &rows(["in_progress", "in_review", "in_progress", "todo"]),
    )
    .await
    .unwrap();
    drop(c); // a :memory: database has one connection
    assert_eq!(
        map["a"],
        [TaskOverlapRef {
            other_task_id: "b".into(),
            other_key: "DEM-2".into(),
            other_status: Status::InReview
        }]
    );
    assert_eq!(map["b"][0].other_task_id, "a");
    assert_eq!(map["b"][0].other_status, Status::InProgress);
    assert!(!map.contains_key("c"));
    // a todo task sees the open ones, but is never listed as their other side
    let others: Vec<&str> = map["todo"]
        .iter()
        .map(|o| o.other_task_id.as_str())
        .collect();
    assert_eq!(others, ["a", "b"]);

    exec(&f.ctx, "UPDATE tasks SET status = 'done' WHERE id = 'b'").await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let map = overlap_refs_for(
        &mut c,
        &rows(["in_progress", "done", "in_progress", "todo"]),
    )
    .await
    .unwrap();
    assert!(!map.contains_key("a"));
}

// current_overlap_warnings: the read-only warning shape of the task detail
#[tokio::test]
async fn current_overlap_warnings_are_read_only() {
    let f = fx().await;
    f.mk("other", 1, "in_review", &["a.ts"], &[]).await;
    f.mk("me", 2, "in_progress", &["a.ts"], &[]).await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let w = current_overlap_warnings(&mut c, "me", "p1").await.unwrap();
    drop(c); // a :memory: database has one connection
    assert_eq!(w.len(), 1);
    assert_eq!(w[0].message, "a.ts also linked by DEM-1 (in_review)");
    assert_eq!(f.count("SELECT count(*) FROM activity").await, 0);
}

#[tokio::test]
async fn an_epic_or_an_abandoned_in_progress_task_is_never_a_source() {
    let f = fx().await;
    f.mk("me", 1, "in_progress", &["a.ts"], &[]).await;
    f.mk("epic", 2, "in_progress", &["a.ts"], &[]).await;
    f.mk("child", 3, "todo", &[], &[]).await;
    f.mk("unassigned", 4, "in_progress", &["a.ts"], &[]).await;
    f.mk("stale", 5, "in_progress", &["a.ts"], &[]).await;
    f.mk("review", 6, "in_review", &["a.ts"], &[]).await;
    for sql in [
        "UPDATE tasks SET parent_id = 'epic' WHERE id = 'child'",
        "UPDATE tasks SET assigned_agent_id = NULL WHERE id IN ('unassigned', 'review')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at, stale_at) VALUES ('a2', 'eve', 'p1', 't', 't', 't')",
        "UPDATE tasks SET assigned_agent_id = 'a2' WHERE id = 'stale'",
    ] {
        exec(&f.ctx, sql).await;
    }
    let ids: Vec<_> = f.find("me", None).await;
    assert_eq!(
        ids.iter()
            .map(|o| o.other_task_id.as_str())
            .collect::<Vec<_>>(),
        ["review"]
    );
    assert_eq!(
        f.warn("epic", 2, Status::InProgress, None, true).await,
        vec![]
    );
    let rows = [OverlapRow {
        id: "me".into(),
        project_id: "p1".into(),
        status: "in_progress".into(),
    }];
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let map = overlap_refs_for(&mut c, &rows).await.unwrap();
    assert_eq!(map["me"].len(), 1);
    assert_eq!(map["me"][0].other_task_id, "review");
}
