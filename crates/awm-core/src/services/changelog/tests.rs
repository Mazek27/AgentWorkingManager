//! Ported from `changelog.test.ts` (the `pickSummary`, `noteSummary`, `resolveChangelogRange`, "changelog service" and
//! "changelog cost" groups; the renderer's cases are in `changelog_markdown/tests.rs`). The projects / agents / tasks
//! services drive Node's fixtures; here the parent rows and the activity rows they would write are plain `INSERT`s.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ChangelogService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn run(ctx: &ServiceContext, sql: String) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Services::new(ctx.clone()).get::<ChangelogService>();
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't'), ('p2', 'plain', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
    ] {
        run(&ctx, sql.to_string()).await;
    }
    Fx { ctx, svc, events }
}

const T0: &str = "2026-03-01T10:00:00.000Z";

impl Fx {
    async fn sql(&self, sql: String) {
        run(&self.ctx, sql).await;
    }

    async fn task(&self, id: &str, title: &str, status: &str, created: &str) {
        self.task_in("p1", id, title, status, created, "").await;
    }

    async fn task_in(
        &self,
        project: &str,
        id: &str,
        title: &str,
        status: &str,
        created: &str,
        set: &str,
    ) {
        self.sql(format!(
            "INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES ('{id}', '{project}', '{title}', '{status}', '{created}', '{created}')"
        ))
        .await;
        if !set.is_empty() {
            self.sql(format!("UPDATE tasks SET {set} WHERE id = '{id}'"))
                .await;
        }
    }

    /// An activity row of the task (`agent` = `a1` / alice).
    async fn act(&self, task: &str, ty: &str, payload: &str, at: &str, agent: bool) {
        let (aid, aname) = if agent {
            ("'a1'", "'alice'")
        } else {
            ("NULL", "NULL")
        };
        let id = crate::util::new_id();
        self.sql(format!(
            "INSERT INTO activity (id, project_id, task_id, type, payload, created_at, agent_id, agent_name) VALUES ('{id}', 'p1', '{task}', '{ty}', '{payload}', '{at}', {aid}, {aname})"
        ))
        .await;
    }

    async fn created(&self, task: &str, status: &str, at: &str, agent: bool) {
        self.act(
            task,
            "task.created",
            &format!(r#"{{"title":"x","status":"{status}"}}"#),
            at,
            agent,
        )
        .await;
    }

    async fn moved(&self, task: &str, from: &str, to: &str, at: &str, agent: bool) {
        self.act(
            task,
            "task.status_changed",
            &format!(r#"{{"from":"{from}","to":"{to}"}}"#),
            at,
            agent,
        )
        .await;
    }

    async fn subtask(&self, id: &str, task: &str, title: &str, status: &str, pos: i64) {
        self.sql(format!(
            "INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES ('{id}', '{task}', '{title}', '{status}', {pos}, '{T0}', '{T0}')"
        ))
        .await;
    }

    async fn entry(&self, task: &str, subtask: Option<&str>, body: &str, at: &str) {
        let sub = subtask.map_or("NULL".to_string(), |s| format!("'{s}'"));
        let id = crate::util::new_id();
        self.sql(format!(
            "INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES ('{id}', '{task}', {sub}, '{body}', '{at}')"
        ))
        .await;
    }

    async fn build(&self, opts: ChangelogOptions) -> ProjectChangelog {
        self.svc.build_changelog("p1", &opts).await.unwrap()
    }

    async fn activity_count(&self) -> i64 {
        awm_db::query_scalar("SELECT COUNT(*) FROM activity")
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

fn titles(c: &ProjectChangelog) -> Vec<&str> {
    c.entries.iter().map(|e| e.title.as_str()).collect()
}

fn range(since: Option<&str>, until: Option<&str>) -> ChangelogOptions {
    ChangelogOptions {
        since: since.map(Into::into),
        until: until.map(Into::into),
        ..Default::default()
    }
}

// --- pure helpers

// Ported from changelog.test.ts "pickSummary" / "returns the last timestamped note without its prefix"
#[test]
fn pick_summary_returns_the_last_timestamped_note_without_its_prefix() {
    assert_eq!(
        pick_summary(Some(
            "[2026-01-01T00:00:00Z] first\n\n[2026-01-02T00:00:00Z] final summary\nline 2"
        ))
        .as_deref(),
        Some("final summary\nline 2")
    );
}

// Ported from changelog.test.ts "pickSummary" / "falls back to the whole untimestamped notes"
#[test]
fn pick_summary_falls_back_to_the_whole_untimestamped_notes() {
    assert_eq!(
        pick_summary(Some("  Replaced notes\n\nsecond paragraph  ")).as_deref(),
        Some("Replaced notes\n\nsecond paragraph")
    );
}

// Ported from changelog.test.ts "pickSummary" / "uses the last timestamped paragraph after replaced notes"
#[test]
fn pick_summary_uses_the_last_timestamped_paragraph_after_replaced_notes() {
    assert_eq!(
        pick_summary(Some("Replaced\n\n[2026-01-02T00:00:00Z] appended")).as_deref(),
        Some("appended")
    );
}

// Ported from changelog.test.ts "pickSummary" / "is null for empty notes"
#[test]
fn pick_summary_is_none_for_empty_notes() {
    assert_eq!(pick_summary(None), None);
    assert_eq!(pick_summary(Some("   ")), None);
    assert_eq!(pick_summary(Some("[2026-01-02T00:00:00Z] ")), None);
}

// Ported from changelog.test.ts "pickSummary" / "truncates at the cap"
#[test]
fn pick_summary_truncates_at_the_cap() {
    let s = pick_summary(Some(&"x".repeat(EXPORT_SUMMARY_MAX_CHARS + 50))).unwrap();
    assert_eq!(s.encode_utf16().count(), EXPORT_SUMMARY_MAX_CHARS);
    assert!(s.ends_with('…'));
}

// Ported from changelog.test.ts "noteSummary" / "uses the newest entry body, else pickSummary of the legacy notes"
#[test]
fn note_summary_uses_the_newest_entry_body_else_the_legacy_notes() {
    assert_eq!(
        note_summary(Some("  entry body "), Some("[2026-01-01T00:00:00Z] old")).as_deref(),
        Some("entry body")
    );
    assert_eq!(
        note_summary(None, Some("[2026-01-01T00:00:00Z] old")).as_deref(),
        Some("old")
    );
    assert_eq!(note_summary(Some("   "), None), None);
}

// Ported from changelog.test.ts "resolveChangelogRange" / "date-only bounds are inclusive UTC days; datetimes are normalised"
#[test]
fn resolve_changelog_range_date_only_bounds_are_inclusive_utc_days() {
    assert_eq!(
        resolve_changelog_range(Some("2026-01-01"), Some("2026-01-31")).unwrap(),
        (
            Some("2026-01-01T00:00:00.000Z".into()),
            Some("2026-01-31T23:59:59.999Z".into())
        )
    );
    assert_eq!(
        resolve_changelog_range(Some("2026-01-01T12:00:00+02:00"), None).unwrap(),
        (Some("2026-01-01T10:00:00.000Z".into()), None)
    );
    assert_eq!(resolve_changelog_range(None, None).unwrap(), (None, None));
    assert!(resolve_changelog_range(Some("nope"), None).is_err());
}

// --- the service

// Ported from changelog.test.ts "changelog service" / "lists only done tasks, newest completion first, with agent and
// handoff summary"
#[tokio::test]
async fn lists_only_done_tasks_newest_first_with_agent_and_handoff_summary() {
    let f = fx().await;
    f.task("a", "A", "done", T0).await;
    f.task("b", "B", "done", T0).await;
    f.task("o", "open", "todo", T0).await;
    f.sql(r#"UPDATE tasks SET due_date = '2026-03-05', summary = '{"changed":"Did A","files":["a.ts"],"remaining":"docs","agentId":null,"agentName":null,"createdAt":"2026-03-02T09:00:00.000Z"}', files = '["a.ts"]' WHERE id = 'a'"#.into()).await;
    for t in ["a", "b", "o"] {
        f.created(t, "todo", T0, false).await;
    }
    f.moved("a", "todo", "done", "2026-03-02T09:00:00.000Z", true)
        .await;
    f.moved("b", "todo", "done", "2026-03-03T09:00:00.000Z", false)
        .await;
    let c = f.build(ChangelogOptions::default()).await;
    assert_eq!(c.total, 2);
    assert_eq!(titles(&c), ["B", "A"]);
    let a = &c.entries[1];
    assert_eq!(a.completed_at, "2026-03-02T09:00:00.000Z");
    assert_eq!(a.completed_by.as_deref(), Some("alice"));
    assert_eq!(a.summary.as_deref(), Some("Did A"));
    assert_eq!(a.summary_source, Some(ChangelogSummarySource::Handoff));
    assert_eq!(a.remaining, "docs");
    assert_eq!(a.files, ["a.ts"]);
    assert_eq!(a.due_date.as_deref(), Some("2026-03-05"));
    assert_eq!(c.entries[0].due_date, None);
    // Completed from the UI: no agent, no summary.
    let b = &c.entries[0];
    assert_eq!(
        (
            b.completed_by.as_deref(),
            b.summary.as_deref(),
            b.summary_source
        ),
        (None, None, None)
    );
    assert!(b.subtasks.is_none());
    // The JSON shape validates against the contract (camelCase, `costUsd` null).
    let v = serde_json::to_value(&c).unwrap();
    assert_eq!(v["entries"][0]["costUsd"], json!(null));
    assert_eq!(v["costUsd"], json!(null));
    assert!(v["entries"][0].get("subtasks").is_none());
}

// Ported from changelog.test.ts "changelog service" / "falls back to the last note when there is no handoff"
#[tokio::test]
async fn falls_back_to_the_last_note_when_there_is_no_handoff() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.entry("t", None, "progress", "2026-03-01T10:00:00.000Z")
        .await;
    f.entry("t", None, "Final: shipped it", "2026-03-01T10:00:01.000Z")
        .await;
    f.moved("t", "todo", "done", T0, true).await;
    let e = &f.build(ChangelogOptions::default()).await.entries[0];
    assert_eq!(e.summary.as_deref(), Some("Final: shipped it"));
    assert_eq!(e.summary_source, Some(ChangelogSummarySource::Notes));
}

// Ported from changelog.test.ts "changelog service" / "prefers the newest task-level note entry over subtask entries
// and the notes text"
#[tokio::test]
async fn prefers_the_newest_task_level_note_entry_over_subtask_entries_and_notes() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.subtask("s1", "t", "s", "todo", 0).await;
    f.sql(
        "UPDATE tasks SET notes = '[2026-01-01T00:00:00Z] legacy paragraph' WHERE id = 't'".into(),
    )
    .await;
    f.entry("t", None, "Final: entry", "2026-03-01T10:00:00.000Z")
        .await;
    f.entry(
        "t",
        Some("s1"),
        "subtask detail",
        "2026-03-01T11:00:00.000Z",
    )
    .await;
    f.moved("t", "todo", "done", "2026-03-01T12:00:00.000Z", true)
        .await;
    let e = &f.build(ChangelogOptions::default()).await.entries[0];
    assert_eq!(e.summary.as_deref(), Some("Final: entry"));
    assert_eq!(e.summary_source, Some(ChangelogSummarySource::Notes));
}

// Ported from changelog.test.ts "changelog service" / "falls back to the notes text of boards from before note entries"
#[tokio::test]
async fn falls_back_to_the_notes_text_of_boards_from_before_note_entries() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.sql("UPDATE tasks SET notes = '[2026-01-01T00:00:00Z] old\n\n[2026-01-02T00:00:00Z] legacy final' WHERE id = 't'".into())
        .await;
    f.moved("t", "todo", "done", T0, false).await;
    let e = &f.build(ChangelogOptions::default()).await.entries[0];
    assert_eq!(e.summary.as_deref(), Some("legacy final"));
    assert_eq!(e.summary_source, Some(ChangelogSummarySource::Notes));
}

// Ported from changelog.test.ts "changelog service" / "uses the latest done transition after a reopen"
#[tokio::test]
async fn uses_the_latest_done_transition_after_a_reopen() {
    let f = fx().await;
    f.task("t", "T", "todo", T0).await;
    f.created("t", "todo", T0, false).await;
    f.moved("t", "todo", "done", T0, false).await;
    f.moved("t", "done", "todo", "2026-03-05T00:00:00.000Z", false)
        .await;
    f.sql("UPDATE tasks SET status = 'todo'".into()).await;
    assert_eq!(f.build(ChangelogOptions::default()).await.total, 0);
    f.moved("t", "todo", "done", "2026-03-06T00:00:00.000Z", true)
        .await;
    f.sql("UPDATE tasks SET status = 'done'".into()).await;
    let c = f.build(ChangelogOptions::default()).await;
    assert_eq!(c.entries.len(), 1);
    assert_eq!(c.entries[0].completed_at, "2026-03-06T00:00:00.000Z");
    assert_eq!(c.entries[0].completed_by.as_deref(), Some("alice"));
}

// Ported from changelog.test.ts "changelog service" / "review gate: completedBy is the agent who submitted for review,
// completedAt the approval; without the gate unchanged"
#[tokio::test]
async fn review_gate_credits_the_submitter_and_dates_the_approval() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.created("t", "todo", T0, false).await;
    f.act("t", "task.claimed", r#"{"from":"todo"}"#, T0, true)
        .await;
    f.moved(
        "t",
        "in_progress",
        "in_review",
        "2026-03-02T00:00:00.000Z",
        true,
    )
    .await;
    f.moved("t", "in_review", "done", "2026-03-03T00:00:00.000Z", false)
        .await;
    let e = &f.build(ChangelogOptions::default()).await.entries[0];
    assert_eq!(e.completed_at, "2026-03-03T00:00:00.000Z");
    assert_eq!(e.completed_by.as_deref(), Some("alice"));
    f.task_in("p2", "u", "U", "done", T0, "").await;
    f.sql("INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('x1', 'p2', 'u', 'task.status_changed', '{\"from\":\"todo\",\"to\":\"done\"}', '2026-03-02T00:00:00.000Z')".into()).await;
    let plain = f
        .svc
        .build_changelog("p2", &ChangelogOptions::default())
        .await
        .unwrap();
    assert_eq!(plain.entries[0].completed_by, None);
}

// Ported from changelog.test.ts "changelog service" / "created-as-done counts with its creation row; without a status
// row it falls back to createdAt"
#[tokio::test]
async fn created_as_done_counts_and_a_legacy_task_falls_back_to_created_at() {
    let f = fx().await;
    f.task("via", "agent", "done", "2026-03-02T00:00:00.000Z")
        .await;
    f.created("via", "done", "2026-03-02T00:00:00.000Z", true)
        .await;
    f.task("legacy", "legacy", "done", "2026-03-03T00:00:00.000Z")
        .await;
    let by_id: HashMap<String, ChangelogEntry> = f
        .build(ChangelogOptions::default())
        .await
        .entries
        .into_iter()
        .map(|e| (e.task_id.clone(), e))
        .collect();
    assert_eq!(by_id["via"].completed_at, "2026-03-02T00:00:00.000Z");
    assert_eq!(by_id["via"].completed_by.as_deref(), Some("alice"));
    assert_eq!(by_id["legacy"].completed_at, "2026-03-03T00:00:00.000Z");
    assert_eq!(by_id["legacy"].completed_by, None);
}

// Ported from changelog.test.ts "changelog service" / "filters by since / until (inclusive UTC days)"
#[tokio::test]
async fn filters_by_since_and_until_as_inclusive_utc_days() {
    let f = fx().await;
    for (id, day) in [
        ("d1", "2026-03-01T23:59:00.000Z"),
        ("d2", "2026-03-02T00:00:00.000Z"),
        ("d3", "2026-03-03T23:59:59.000Z"),
        ("d4", "2026-03-04T00:00:00.000Z"),
    ] {
        f.task(id, id, "done", day).await;
        f.created(id, "done", day, false).await;
    }
    let t = |c: ProjectChangelog| c.entries.into_iter().map(|e| e.title).collect::<Vec<_>>();
    assert_eq!(
        t(f.build(range(Some("2026-03-02"), Some("2026-03-03"))).await),
        ["d3", "d2"]
    );
    assert_eq!(
        t(f.build(range(Some("2026-03-03"), None)).await),
        ["d4", "d3"]
    );
    assert_eq!(t(f.build(range(None, Some("2026-03-01"))).await), ["d1"]);
    assert_eq!(
        t(f.build(range(
            Some("2026-03-02T00:00:00.001Z"),
            Some("2026-03-03T23:59:59Z")
        ))
        .await),
        ["d3"]
    );
}

// Ported from changelog.test.ts "changelog service" / "with a window reads only the history of tasks with activity (or
// created) in it"
#[tokio::test]
async fn with_a_window_reads_only_the_history_of_tasks_with_activity_in_it() {
    if crate::on_pg() {
        return; // SQLite-only: stores invalid JSON, which jsonb refuses.
    }
    let f = fx().await;
    let feb = "2026-02-01T00:00:00.000Z";
    f.task("old", "old", "done", feb).await;
    f.created("old", "todo", feb, true).await;
    f.moved("old", "todo", "done", feb, true).await;
    // Created long before the window, finished inside it after a reopen: its whole history still counts.
    f.task("re", "reopened", "done", feb).await;
    f.subtask("s1", "re", "s", "done", 0).await;
    f.created("re", "todo", feb, true).await;
    f.moved("re", "todo", "done", feb, true).await;
    f.moved("re", "done", "todo", "2026-03-04T00:00:00.000Z", false)
        .await;
    f.moved("re", "todo", "done", "2026-03-05T00:00:00.000Z", true)
        .await;
    // Finished inside the window, reopened and finished again after it: not in the window.
    f.task("later", "later", "done", T0).await;
    f.created("later", "todo", T0, false).await;
    f.moved("later", "todo", "done", T0, false).await;
    f.moved("later", "done", "todo", "2026-03-10T00:00:00.000Z", false)
        .await;
    f.moved("later", "todo", "done", "2026-03-10T00:00:00.000Z", false)
        .await;
    // Legacy task without activity, created in the window: completedAt falls back to createdAt.
    f.task("legacy", "legacy", "done", "2026-03-06T00:00:00.000Z")
        .await;
    // Rows of the task finished before the window are unreadable: building the window must not touch them.
    f.sql("UPDATE activity SET payload = '{' WHERE task_id = 'old'".into())
        .await;

    let c = f
        .build(ChangelogOptions {
            include_subtasks: true,
            ..range(Some("2026-03-03"), Some("2026-03-07"))
        })
        .await;
    assert_eq!(titles(&c), ["legacy", "reopened"]);
    let r = &c.entries[1];
    assert_eq!(r.completed_at, "2026-03-05T00:00:00.000Z");
    assert_eq!(r.completed_by.as_deref(), Some("alice"));
    let subs = r.subtasks.as_ref().unwrap();
    assert_eq!((subs.len(), subs[0].title.as_str()), (1, "s"));
    assert!(
        f.svc
            .build_changelog("p1", &ChangelogOptions::default())
            .await
            .is_err()
    );
}

// Ported from changelog.test.ts "changelog service" / "counts open subtasks and lists only done subtasks with
// includeSubtasks"
#[tokio::test]
async fn counts_open_subtasks_and_lists_only_done_ones_with_include_subtasks() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.subtask("s1", "t", "one", "todo", 0).await;
    f.subtask("s2", "t", "two", "done", 1).await;
    f.subtask("s3", "t", "three", "todo", 2).await;
    f.moved("t", "todo", "done", T0, false).await;
    assert_eq!(
        f.build(ChangelogOptions::default()).await.entries[0].open_subtasks,
        2
    );
    let with = f
        .build(ChangelogOptions {
            include_subtasks: true,
            ..Default::default()
        })
        .await;
    let subs = with.entries[0].subtasks.as_ref().unwrap();
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].title, "two");
    assert_eq!(
        serde_json::to_value(subs).unwrap(),
        json!([{"title": "two", "status": "done"}])
    );
}

// Ported from changelog.test.ts "changelog service" / "includes archived tasks by default; includeArchived false leaves
// them out"
#[tokio::test]
async fn includes_archived_tasks_by_default() {
    let f = fx().await;
    f.task_in(
        "p1",
        "t",
        "old",
        "done",
        T0,
        "archived_at = '2026-03-01T11:00:00.000Z'",
    )
    .await;
    f.created("t", "done", T0, false).await;
    let e = f.build(ChangelogOptions::default()).await.entries.remove(0);
    assert_eq!((e.title.as_str(), e.archived), ("old", true));
    let none = f
        .build(ChangelogOptions {
            include_archived: Some(false),
            ..Default::default()
        })
        .await;
    assert_eq!(none.total, 0);
}

// Ported from changelog.test.ts "changelog service" / "carries linked commits"
#[tokio::test]
async fn carries_linked_commits() {
    let f = fx().await;
    let sha = "abcdef1234567890abcdef1234567890abcdef12";
    f.task_in(
        "p1",
        "t",
        "T",
        "done",
        T0,
        &format!("commits = '[\"{sha}\"]'"),
    )
    .await;
    f.created("t", "done", T0, false).await;
    assert_eq!(
        f.build(ChangelogOptions::default()).await.entries[0].commits,
        [sha]
    );
}

// Ported from changelog.test.ts "changelog service" / "unknown project throws NotFoundError"
#[tokio::test]
async fn unknown_project_is_not_found() {
    let f = fx().await;
    let err = f
        .svc
        .build_changelog("nope", &ChangelogOptions::default())
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)), "{err:?}");
}

// Ported from changelog.test.ts "changelog service" / "writes no activity and emits no events"
#[tokio::test]
async fn writes_no_activity_and_emits_no_events() {
    let f = fx().await;
    f.task("t", "T", "done", T0).await;
    f.created("t", "done", T0, false).await;
    let before = f.activity_count().await;
    f.events.lock().unwrap().clear();
    f.build(ChangelogOptions {
        include_subtasks: true,
        ..Default::default()
    })
    .await;
    assert_eq!(f.activity_count().await, before);
    assert!(f.events.lock().unwrap().is_empty());
}

// Ported from changelog.test.ts "changelog cost" / "prices each entry from its subtask effort, totals them and shows
// cost in Markdown only when priced"
#[tokio::test]
async fn prices_each_entry_from_its_subtask_effort_and_totals_them() {
    use super::super::changelog_markdown::render_changelog_markdown;
    let f = fx().await;
    f.task("priced", "Priced", "done", T0).await;
    f.task("plain", "Plain", "done", T0).await;
    f.subtask("a", "priced", "a", "todo", 0).await;
    f.sql(r#"UPDATE subtasks SET effort = '{"seconds":1,"inputTokens":1000000,"model":"claude-haiku-4-5","measuredAt":"2026-03-01T10:00:00.000Z","agentId":null}' WHERE id = 'a'"#.into())
        .await;
    f.moved("priced", "todo", "done", T0, false).await;
    f.moved("plain", "todo", "done", T0, false).await;
    let mut log = f.build(ChangelogOptions::default()).await;
    let cost = |log: &ProjectChangelog, id: &str| {
        log.entries
            .iter()
            .find(|e| e.task_id == id)
            .unwrap()
            .cost_usd
    };
    assert_eq!(cost(&log, "priced"), Some(Some(1.0)));
    assert_eq!(cost(&log, "plain"), Some(None));
    assert_eq!(log.cost_usd, Some(Some(1.0)));
    let md = render_changelog_markdown(&log);
    assert!(md.contains("_Cost: ~$1.00_"));
    assert_eq!(md.matches("_Cost:").count(), 1);
    assert!(md.contains("2 tasks · ~$1.00_"));
    log.cost_usd = Some(None);
    for e in &mut log.entries {
        e.cost_usd = Some(None);
    }
    assert!(!render_changelog_markdown(&log).contains("Cost"));
}
