//! Ported cases of `commit-meta.test.ts`, `services.test.ts` (effort, actual time, handoffs), `comments.test.ts`,
//! `note-entries.test.ts`, `pr-status.test.ts` and `relations.test.ts` that exercise the reads of `task-queries.ts`
//! through `TasksService::get`. Rows other services own are written with plain `INSERT`s (those services are not
//! ported yet). Clock-dependent cases pin `now` with the `*_at` functions instead of faking `Date`.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::context::{Actor, ServiceContext};
use crate::services::tasks::{AddLinksOptions, GetTaskOptions, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<TasksService>(),
        services,
        ctx,
        events,
    }
}

impl Fx {
    async fn register(&self) -> (Agent, Project) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent, r.project)
    }

    async fn task(&self, project: &str, title: &str, subtasks: &[&str]) -> TaskDetail {
        self.svc
            .create(
                serde_json::from_value(
                    json!({"projectId": project, "title": title, "subtasks": subtasks}),
                )
                .unwrap(),
                &Actor::default(),
                crate::services::tasks::CreateOpts::default(),
            )
            .await
            .unwrap()
    }

    async fn get(&self, id: &str) -> TaskDetail {
        self.svc
            .must_get(id, GetTaskOptions::default())
            .await
            .unwrap()
    }

    async fn sql(&self, q: &str, binds: &[&str]) {
        let binds: Vec<Option<&str>> = binds.iter().map(|b| Some(*b)).collect();
        self.sqlo(q, &binds).await;
    }

    async fn sqlo(&self, q: &str, binds: &[Option<&str>]) {
        let mut query = awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()));
        for b in binds {
            query = query.bind(b.map(str::to_string));
        }
        query.execute(self.ctx.db.pool()).await.unwrap();
    }

    async fn row(&self, id: &str) -> awm_db::rows::TasksRow {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        awm_db::repo::tasks::get(&mut c, id).await.unwrap().unwrap()
    }

    async fn activity(
        &self,
        project: &str,
        task: &str,
        sub: Option<&str>,
        kind: &str,
        p: Value,
        at: &str,
    ) {
        self.sqlo(
            "INSERT INTO activity (id, project_id, task_id, subtask_id, type, payload, created_at) \
             VALUES (?, ?, ?, ?, ?, ?::jsonb, ?)",
            &[
                Some(&crate::util::new_id()),
                Some(project),
                Some(task),
                sub,
                Some(kind),
                Some(&p.to_string()),
                Some(at),
            ],
        )
        .await;
    }
}

fn ms(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

const FULL: &str = "abcdef1234567890abcdef1234567890abcdef12";

fn links(v: Value) -> awm_shared::model_c::AddLinksInput {
    serde_json::from_value(v).unwrap()
}

// --- commit metadata

// Ported from commit-meta.test.ts "stores and returns it on TaskDetail; committedAt is normalised, missing fields are null"
#[tokio::test]
async fn commit_meta_is_returned_normalised() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s1"]).await;
    f.svc
        .add_links(
            &t.task.id,
            &links(json!({"commits": ["ABCDEF1"], "commitMeta": [
                {"sha": "ABCDEF1", "subject": "Fix it", "committedAt": "2026-03-01T12:00:00+02:00"}]})),
            &Actor::default(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    let m = f.get(&t.task.id).await.commit_meta;
    assert_eq!(m.len(), 1);
    assert_eq!(m[0].sha, "abcdef1");
    assert_eq!(m[0].subject.as_deref(), Some("Fix it"));
    assert_eq!(
        (m[0].author.clone(), m[0].author_login.clone()),
        (None, None)
    );
    assert_eq!(
        m[0].committed_at.as_deref(),
        Some("2026-03-01T10:00:00.000Z")
    );
    assert_eq!(m[0].source, CommitMetaSource::Manual);
    assert_eq!(m[0].error, None);
}

// Ported from commit-meta.test.ts "keys a prefix by the longer stored sha"
#[tokio::test]
async fn commit_meta_keys_a_prefix_by_the_longer_sha() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s1"]).await;
    let add = |v: Value| {
        let (svc, id) = (f.svc.clone(), t.task.id.clone());
        async move {
            svc.add_links(
                &id,
                &links(v),
                &Actor::default(),
                &AddLinksOptions::default(),
            )
            .await
            .unwrap()
        }
    };
    add(json!({"commits": ["abcdef1"]})).await;
    add(json!({"commits": [FULL], "commitMeta": [{"sha": "abcdef1", "subject": "s"}]})).await;
    let shas: Vec<_> = f
        .get(&t.task.id)
        .await
        .commit_meta
        .into_iter()
        .map(|m| m.sha)
        .collect();
    assert_eq!(shas, [FULL]);
}

// Ported from commit-meta.test.ts "precedence: manual never overwrites plugin, plugin overwrites manual"
#[tokio::test]
async fn commit_meta_precedence() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s1"]).await;
    let add = |subject: &'static str, source: Option<CommitMetaSource>| {
        let (svc, id) = (f.svc.clone(), t.task.id.clone());
        async move {
            let opts = AddLinksOptions {
                commit_meta_source: source,
                ..Default::default()
            };
            svc.add_links(
                &id,
                &links(json!({"commits": ["abcdef1"], "commitMeta": [{"sha": "abcdef1", "subject": subject}]})),
                &Actor::default(),
                &opts,
            )
            .await
            .unwrap()
        }
    };
    add("manual 1", None).await;
    add("plugin", Some(CommitMetaSource::Plugin)).await;
    let m = &f.get(&t.task.id).await.commit_meta[0];
    assert_eq!(
        (m.subject.as_deref(), m.source),
        (Some("plugin"), CommitMetaSource::Plugin)
    );
    add("manual 2", None).await;
    let m = &f.get(&t.task.id).await.commit_meta[0];
    assert_eq!(
        (m.subject.as_deref(), m.source),
        (Some("plugin"), CommitMetaSource::Plugin)
    );
}

// Ported from commit-meta.test.ts "a subtask commit appears in the task commitMeta"
#[tokio::test]
async fn subtask_commit_meta_appears_on_the_task() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s1"]).await;
    f.svc
        .add_links(
            &t.task.id,
            &links(
                json!({"subtaskId": t.subtasks[0].id, "commits": ["1234567"],
                "commitMeta": [{"sha": "1234567", "subject": "sub"}]}),
            ),
            &Actor::default(),
            &AddLinksOptions::default(),
        )
        .await
        .unwrap();
    let m = f.get(&t.task.id).await.commit_meta;
    assert_eq!(
        (m.len(), m[0].sha.as_str(), m[0].subject.as_deref()),
        (1, "1234567", Some("sub"))
    );
}

// --- effort, actual time

fn effort_json(v: Value) -> String {
    let mut o = v;
    o["measuredAt"] = json!("2026-05-01T10:00:00.000Z");
    o["agentId"] = Value::Null;
    o.to_string()
}

// Ported from services.test.ts "TaskDetail.effort sums the live subtasks (null when none is measured)"
#[tokio::test]
async fn detail_effort_sums_the_live_subtasks() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["a", "b", "c", "d"]).await;
    assert_eq!(f.get(&t.task.id).await.effort, None);
    let ids: Vec<_> = t.subtasks.iter().map(|s| s.id.clone()).collect();
    let efforts = [
        json!({"seconds": 60, "inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 1000}),
        json!({"seconds": 30, "outputTokens": 5}),
        json!({"seconds": 15}),
        json!({"seconds": 999, "inputTokens": 999}),
    ];
    for (id, e) in ids.iter().zip(efforts) {
        f.sql(
            "UPDATE subtasks SET effort = ?::jsonb WHERE id = ?",
            &[&effort_json(e), id],
        )
        .await;
    }
    f.sql(
        "UPDATE subtasks SET deleted_at = ? WHERE id = ?",
        &["2026-05-01T10:00:00.000Z", &ids[3]],
    )
    .await;
    let e = f.get(&t.task.id).await.effort.unwrap();
    assert_eq!(
        serde_json::to_value(&e).unwrap(),
        json!({"seconds": 105, "inputTokens": 100, "outputTokens": 15, "cacheReadTokens": 1000,
               "measured": 3, "withTokens": 2, "costUsd": null})
    );
}

// Ported from services.test.ts "TaskDetail.effort.costUsd prices the entries whose model has a price"
#[tokio::test]
async fn detail_effort_cost_prices_the_entries_with_a_priced_model() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["a", "b", "c"]).await;
    let efforts = [
        json!({"seconds": 1, "inputTokens": 1_000_000, "outputTokens": 100_000,
               "cacheReadTokens": 1_000_000, "model": "claude-sonnet-5"}),
        json!({"seconds": 1, "inputTokens": 1_000_000, "model": "unknown-model"}),
        json!({"seconds": 1, "inputTokens": 1_000_000, "model": "claude-haiku-4-5"}),
    ];
    for (s, e) in t.subtasks.iter().zip(efforts) {
        f.sql(
            "UPDATE subtasks SET effort = ?::jsonb WHERE id = ?",
            &[&effort_json(e), &s.id],
        )
        .await;
    }
    let e = f.get(&t.task.id).await.effort.unwrap();
    assert_eq!(e.cost_usd, Some(Some(4.2)));
}

// Ported from services.test.ts "actualMinutes = time in_progress (blocked time excluded), else the summed subtask effort"
#[tokio::test]
async fn actual_minutes_is_time_in_progress_else_effort() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["a", "b"]).await;
    let other = f.task(&p.id, "U", &["x"]).await;
    let id = t.task.id.as_str();
    {
        let row = f.row(id).await;
        let mut c = f.ctx.db.pool().acquire().await.unwrap();
        assert_eq!(actual_of_task(&mut c, &row).await.unwrap(), None);
    }
    // The task's own rows replace the ones `create` wrote: created / claimed 10:00, blocked 10:30, back 12:00,
    // done 12:15; read at 15:00.
    f.sql("DELETE FROM activity WHERE task_id = ?", &[id]).await;
    f.activity(
        &p.id,
        id,
        None,
        "task.created",
        json!({"title": "T", "status": "todo"}),
        "2026-05-01T10:00:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        id,
        None,
        "task.claimed",
        json!({}),
        "2026-05-01T10:00:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        id,
        None,
        "task.status_changed",
        json!({"from": "in_progress", "to": "blocked"}),
        "2026-05-01T10:30:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        id,
        None,
        "task.status_changed",
        json!({"from": "blocked", "to": "in_progress"}),
        "2026-05-01T12:00:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        id,
        None,
        "task.status_changed",
        json!({"from": "in_progress", "to": "done"}),
        "2026-05-01T12:15:00.000Z",
    )
    .await;
    f.sql("UPDATE tasks SET status = 'done' WHERE id = ?", &[id])
        .await;
    let row = f.row(id).await;
    {
        let mut c = f.ctx.db.pool().acquire().await.unwrap();
        assert_eq!(
            actual_of_task_at(&mut c, &row, ms("2026-05-01T15:00:00.000Z"))
                .await
                .unwrap(),
            Some((45, ActualSource::Activity))
        );
    }
    // Never in progress: the measured effort of its subtasks.
    f.sql(
        "UPDATE subtasks SET effort = ?::jsonb WHERE id = ?",
        &[&effort_json(json!({"seconds": 600})), &other.subtasks[0].id],
    )
    .await;
    f.sql("DELETE FROM activity WHERE task_id = ?", &[&other.task.id])
        .await;
    let row = f.row(&other.task.id).await;
    {
        let mut c = f.ctx.db.pool().acquire().await.unwrap();
        assert_eq!(
            actual_of_task_at(&mut c, &row, ms("2026-05-01T15:00:00.000Z"))
                .await
                .unwrap(),
            Some((10, ActualSource::Effort))
        );
    }
    assert_eq!(f.get(&other.task.id).await.task.actual_minutes, Some(10));
    assert_eq!(
        f.get(&other.task.id).await.actual_source,
        Some(ActualSource::Effort)
    );
}

// Ported from services.test.ts "subtaskActualMinutes: measured effort first, else time in_progress"
#[tokio::test]
async fn subtask_actual_minutes_effort_first_else_time_in_progress() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["a", "b", "c"]).await;
    let (a, b) = (&t.subtasks[0], &t.subtasks[1]);
    f.sql("DELETE FROM activity WHERE task_id = ?", &[&t.task.id])
        .await;
    let tid = t.task.id.as_str();
    for s in &t.subtasks {
        f.activity(
            &p.id,
            tid,
            Some(&s.id),
            "subtask.created",
            json!({"title": s.title, "status": "todo"}),
            "2026-05-01T10:00:00.000Z",
        )
        .await;
    }
    f.activity(
        &p.id,
        tid,
        Some(&a.id),
        "subtask.status_changed",
        json!({"from": "todo", "to": "in_progress"}),
        "2026-05-01T10:00:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        tid,
        Some(&a.id),
        "subtask.status_changed",
        json!({"from": "in_progress", "to": "done"}),
        "2026-05-01T10:20:00.000Z",
    )
    .await;
    f.activity(
        &p.id,
        tid,
        Some(&b.id),
        "subtask.status_changed",
        json!({"from": "todo", "to": "in_progress"}),
        "2026-05-01T10:20:00.000Z",
    )
    .await;
    f.sql("UPDATE subtasks SET status = 'done' WHERE id = ?", &[&a.id])
        .await;
    f.sql(
        "UPDATE subtasks SET status = 'in_progress', effort = ?::jsonb WHERE id = ?",
        &[&effort_json(json!({"seconds": 300})), &b.id],
    )
    .await;
    let d = f.get(tid).await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let got = subtask_actuals_at(&mut c, tid, &d.subtasks, ms("2026-05-01T11:00:00.000Z"))
        .await
        .unwrap();
    assert_eq!(got.into_iter().collect::<Vec<_>>(), {
        let mut want = vec![(a.id.clone(), 20), (b.id.clone(), 5)];
        want.sort();
        want
    });
}

#[test]
fn task_actual_rounds_halves_up() {
    assert_eq!(
        task_actual(Some(90_000), None),
        Some((2, ActualSource::Activity))
    );
    assert_eq!(
        task_actual(Some(0), Some(30.0)),
        Some((1, ActualSource::Effort))
    );
    assert_eq!(task_actual(None, None), None);
}

// --- handoff summary

// Ported from services.test.ts "corrupt stored JSON reads as null and is skipped by recentHandoffs" (the detail part)
#[tokio::test]
async fn corrupt_summary_reads_as_null() {
    if crate::on_pg() {
        return; // SQLite-only: stores invalid JSON, which jsonb refuses.
    }
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &[]).await;
    f.sql(
        "UPDATE tasks SET summary = ?::jsonb WHERE id = ?",
        &["{not json", &t.task.id],
    )
    .await;
    assert_eq!(f.get(&t.task.id).await.summary, None);
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert_eq!(summary_of(&mut c, &t.task.id).await.unwrap(), None);
    assert_eq!(recent_handoffs(&mut c, &p.id, 5).await.unwrap(), []);
}

// --- liveness checks

// Ported from note-entries.test.ts "a trashed subtask hides its entries until restored" (assertLiveSubtaskOf /
// mustGetLiveTaskRef messages)
#[tokio::test]
async fn live_checks_name_the_restore_hint() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s"]).await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert_eq!(
        must_get_live_task_ref(&mut c, &t.task.id).await.unwrap(),
        (t.task.id.clone(), p.id.clone())
    );
    assert_eq!(
        must_get_live_task_ref(&mut c, "nope")
            .await
            .unwrap_err()
            .to_string(),
        "Task not found: nope"
    );
    assert_live_subtask_of(&mut c, &t.task.id, &t.subtasks[0].id)
        .await
        .unwrap();
    drop(c);
    f.sql(
        "UPDATE subtasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&t.subtasks[0].id],
    )
    .await;
    f.sql(
        "UPDATE tasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&t.task.id],
    )
    .await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert_eq!(
        must_get_live_task_ref(&mut c, &t.task.id)
            .await
            .unwrap_err()
            .to_string(),
        format!("Task not found: {} ({DELETED_TASK_HINT})", t.task.id)
    );
    assert_eq!(
        assert_live_subtask_of(&mut c, &t.task.id, &t.subtasks[0].id)
            .await
            .unwrap_err()
            .to_string(),
        format!(
            "Subtask not found: {} ({DELETED_SUBTASK_HINT})",
            t.subtasks[0].id
        )
    );
    assert!(
        assert_live_subtask_of(&mut c, "other", &t.subtasks[0].id)
            .await
            .is_err()
    );
}

macro_rules! enum_name {
    ($v:expr) => {
        serde_json::to_value(&$v)
            .unwrap()
            .as_str()
            .unwrap()
            .to_string()
    };
}

// --- relations

// Ported from relations.test.ts "relates is symmetric, duplicates is directed; both ends see it, in side order"
#[tokio::test]
async fn relations_are_seen_from_both_ends_in_side_order() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let a = f.task(&p.id, "A", &[]).await.task.id;
    let b = f.task(&p.id, "B", &[]).await.task.id;
    let c = f.task(&p.id, "C", &[]).await.task.id;
    let d = f.task(&p.id, "D", &[]).await.task.id;
    let e = f.task(&p.id, "E", &[]).await.task.id;
    let gone = f.task(&p.id, "G", &[]).await.task.id;
    let rel = |from: &str, to: &str, kind: &str, at: &str| {
        let q = "INSERT INTO task_relations (task_id, related_task_id, kind, created_at) VALUES (?, ?, ?, ?)";
        let (from, to, kind, at) = (
            from.to_string(),
            to.to_string(),
            kind.to_string(),
            at.to_string(),
        );
        let f = &f;
        async move { f.sql(q, &[&from, &to, &kind, &at]).await }
    };
    // a relates b and c (one row each), d duplicates a, a duplicates e, a relates a trashed task.
    for (x, y, at) in [(&a, &b, "1"), (&a, &c, "2")] {
        rel(x, y, "relates", at).await;
    }
    rel(&d, &a, "duplicates", "3").await;
    rel(&a, &e, "duplicates", "4").await;
    rel(&a, &gone, "relates", "5").await;
    f.sql(
        "UPDATE tasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&gone],
    )
    .await;
    let got: Vec<_> = f
        .get(&a)
        .await
        .relations
        .into_iter()
        .map(|r| (r.title, enum_name!(r.relation)))
        .collect();
    assert_eq!(
        got,
        [
            ("B", "relates"),
            ("C", "relates"),
            ("E", "duplicates"),
            ("D", "duplicatedBy")
        ]
        .map(|(t, r)| (t.to_string(), r.to_string()))
    );
    let from_b = f.get(&b).await.relations;
    assert_eq!(from_b.len(), 1);
    assert_eq!(enum_name!(from_b[0].relation), "relates");
    assert!(from_b[0].key.as_deref().is_some_and(|k| k.contains('-')));
}

// --- note entries, comments, documents, checks, questions, PR rows

// Ported from note-entries.test.ts "TaskDetail embeds the newest entries oldest first, with the total" and
// "a trashed subtask hides its entries until restored; the trash view still shows them"
#[tokio::test]
async fn detail_note_entries_newest_oldest_first_and_hidden_for_trashed_subtasks() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s"]).await;
    let id = t.task.id.as_str();
    let n = NOTE_ENTRIES_IN_DETAIL + 5;
    for i in 0..n {
        f.sql(
            "INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES (?, ?, NULL, ?, ?)",
            &[&format!("n{i:03}"), id, &format!("n{i}"), &format!("2026-01-01T00:{:02}:{:02}.000Z", i / 60, i % 60)],
        )
        .await;
    }
    let d = f.get(id).await;
    assert_eq!(d.note_entries.len() as i64, NOTE_ENTRIES_IN_DETAIL);
    assert_eq!(d.note_entries[0].body, "n5");
    assert_eq!(d.note_entries.last().unwrap().body, format!("n{}", n - 1));
    assert_eq!(d.note_entries_total, n);
    // An entry of a trashed subtask is hidden, also from the total.
    f.sql(
        "INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES ('sub1', ?, ?, 'step', '2027-01-01T00:00:00.000Z')",
        &[id, &t.subtasks[0].id],
    )
    .await;
    assert_eq!(f.get(id).await.note_entries_total, n + 1);
    f.sql(
        "UPDATE subtasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&t.subtasks[0].id],
    )
    .await;
    let d = f.get(id).await;
    assert_eq!(d.note_entries_total, n);
    assert!(d.note_entries.iter().all(|e| e.body != "step"));
}

// Ported from comments.test.ts "embeds the newest not-deleted comments oldest first in TaskDetail"
#[tokio::test]
async fn detail_comments_newest_not_deleted_oldest_first_with_mentions_and_reactions() {
    let f = fx().await;
    let (agent, p) = f.register().await;
    let t = f.task(&p.id, "T", &[]).await;
    let id = t.task.id.as_str();
    assert_eq!(f.get(id).await.comments_total, 0);
    let n = COMMENTS_IN_DETAIL + 2;
    for i in 0..n {
        f.sql(
            "INSERT INTO task_comments (id, task_id, body, created_at) VALUES (?, ?, ?, ?)",
            &[
                &format!("c{i:02}"),
                id,
                &format!("c{i}"),
                &format!("2026-01-01T00:00:{i:02}.000Z"),
            ],
        )
        .await;
    }
    f.sql(
        "UPDATE task_comments SET deleted_at = '2026-02-01T00:00:00.000Z' WHERE id = ?",
        &[&format!("c{:02}", n - 1)],
    )
    .await;
    f.sql(
        "INSERT INTO comment_mentions (comment_id, target_kind, target_id, target_name, task_id, created_at) \
         VALUES ('c01', 'agent', ?, 'alice', ?, '2026-01-01T00:00:01.000Z')",
        &[&agent.id, id],
    )
    .await;
    for (rid, who, name) in [
        ("r1", Some(agent.id.as_str()), Some("alice")),
        ("r2", None, None),
    ] {
        f.sqlo(
            "INSERT INTO reactions (id, project_id, target_kind, target_id, emoji, agent_id, user_id, name, created_at) \
             VALUES (?, ?, 'comment', 'c01', '👍', ?, NULL, ?, '2026-01-01T00:00:01.000Z')",
            &[Some(rid), Some(&p.id), who, name],
        )
        .await;
    }
    let d = f.get(id).await;
    assert_eq!(d.comments_total, n - 1);
    let bodies: Vec<_> = d.comments.iter().map(|c| c.body.clone()).collect();
    assert_eq!(
        bodies,
        (1..=COMMENTS_IN_DETAIL)
            .map(|i| format!("c{i}"))
            .collect::<Vec<_>>()
    );
    let c1 = &d.comments[0];
    assert_eq!(c1.mentions.len(), 1);
    assert_eq!(
        (c1.mentions[0].id.as_str(), c1.mentions[0].name.as_str()),
        (agent.id.as_str(), "alice")
    );
    assert_eq!(
        serde_json::to_value(&c1.reactions).unwrap(),
        json!([{"emoji": "👍", "count": 2, "mine": true, "by": ["alice", "You"]}])
    );
    assert!(d.comments[1].reactions.is_empty());
}

// Ported from services.test.ts documents `forDetail` (visible documents: task-level first, then subtask, by name)
#[tokio::test]
async fn detail_documents_are_metas_without_content_and_skip_trashed_subtasks() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &["s"]).await;
    let id = t.task.id.as_str();
    let sub = t.subtasks[0].id.as_str();
    for (doc, sub_id, name) in [
        ("d2", None, "b.md"),
        ("d1", None, "a.md"),
        ("d3", Some(sub), "a.md"),
    ] {
        f.sqlo(
            "INSERT INTO task_documents (id, project_id, task_id, subtask_id, name, content, size, version, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 'hello', 5, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            &[Some(doc), Some(&p.id), Some(id), sub_id, Some(name)],
        )
        .await;
    }
    let names: Vec<_> = f
        .get(id)
        .await
        .documents
        .into_iter()
        .map(|d| (d.id, d.size))
        .collect();
    assert_eq!(
        names,
        [
            ("d1".to_string(), 5),
            ("d2".to_string(), 5),
            ("d3".to_string(), 5)
        ]
    );
    f.sql(
        "UPDATE subtasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[sub],
    )
    .await;
    assert_eq!(f.get(id).await.documents.len(), 2);
}

#[tokio::test]
async fn detail_checks_newest_first_and_limited() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &[]).await;
    let id = t.task.id.as_str();
    for i in 0..(TASK_DETAIL_CHECKS_LIMIT + 3) {
        f.sql(
            "INSERT INTO task_checks (id, task_id, kind, status, command, failures, retried_pass, created_at) \
             VALUES (?, ?, 'test', 'passed', ?, '[]', '[]', ?)",
            &[&format!("k{i:02}"), id, &format!("cmd {i}"), &format!("2026-01-01T00:00:{i:02}.000Z")],
        )
        .await;
    }
    let checks = f.get(id).await.checks.unwrap();
    assert_eq!(checks.len() as i64, TASK_DETAIL_CHECKS_LIMIT);
    assert_eq!(
        checks[0].command,
        format!("cmd {}", TASK_DETAIL_CHECKS_LIMIT + 2)
    );
}

#[tokio::test]
async fn detail_questions_newest_first_with_names() {
    let f = fx().await;
    let (agent, p) = f.register().await;
    let t = f.task(&p.id, "T", &[]).await;
    let id = t.task.id.as_str();
    for (qid, text, at) in [
        ("q1", "first?", "2026-01-01T00:00:01.000Z"),
        ("q2", "second?", "2026-01-01T00:00:02.000Z"),
    ] {
        f.sql(
            "INSERT INTO questions (id, project_id, task_id, asked_by_agent_id, question, options, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, '[\"a\",\"b\"]', 'open', ?, ?)",
            &[qid, &p.id, id, &agent.id, text, at, at],
        )
        .await;
    }
    let qs = f.get(id).await.questions;
    assert_eq!(
        qs.iter().map(|q| q.question.as_str()).collect::<Vec<_>>(),
        ["second?", "first?"]
    );
    assert_eq!(qs[0].asked_by_name.as_deref(), Some("alice"));
    assert_eq!(
        qs[0].options.as_deref(),
        Some(&["a".to_string(), "b".to_string()][..])
    );
    assert_eq!(f.get(id).await.task.open_questions, 2);
}

// Ported from pr-status.test.ts "fills rows, rolls them up on list items and returns them on the detail in prs order"
#[tokio::test]
async fn pr_statuses_sources_and_rollup() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let t = f.task(&p.id, "T", &[]).await;
    let id = t.task.id.as_str();
    let u = |n: u32| format!("https://github.com/o/r/pull/{n}");
    let prs = json!([u(2), "https://gitlab.com/x/y/-/merge_requests/1", u(1)]).to_string();
    f.sql("UPDATE tasks SET prs = ?::jsonb WHERE id = ?", &[&prs, id])
        .await;
    {
        let d = f.get(id).await;
        assert_eq!((d.task.pr_state, d.task.pr_checks), (None, None));
        assert!(d.pr_statuses.is_empty());
    }
    for (n, state, checks) in [(1, "open", "success"), (2, "draft", "failure")] {
        f.sql(
            "INSERT INTO pr_statuses (url, repo, number, title, state, checks, fetched_at, checked_at) \
             VALUES (?, 'o/r', ?::bigint, NULL, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            &[&u(n), &n.to_string(), state, checks],
        )
        .await;
    }
    f.sql(
        "INSERT INTO task_pr_sources (task_id, url, source, matched_key, matched_in, linked_at) \
         VALUES (?, ?, 'key-match', 'AWM-1', 'branch', '2026-01-01T00:00:00.000Z')",
        &[id, &u(1)],
    )
    .await;
    f.sql(
        "INSERT INTO task_pr_sources (task_id, url, source, linked_at, removed_at) \
         VALUES (?, ?, 'manual', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
        &[id, &u(2)],
    )
    .await;
    let d = f.get(id).await;
    let st: Vec<_> = d
        .pr_statuses
        .iter()
        .map(|s| {
            (
                s.number,
                enum_name!(s.state),
                enum_name!(s.checks),
                s.error.clone(),
            )
        })
        .collect();
    assert_eq!(
        st,
        [
            (2, "draft".into(), "failure".into(), None),
            (1, "open".into(), "success".into(), None)
        ]
    );
    // Rolled up on the row: any open -> open; checks over the open / draft PRs: failure wins.
    assert_eq!(
        (
            d.task.pr_state.map(|s| enum_name!(s)),
            d.task.pr_checks.map(|s| enum_name!(s))
        ),
        (Some("open".to_string()), Some("failure".to_string()))
    );
    // Only the PR whose link was not removed has a source, in `prs` order.
    assert_eq!(d.pr_sources.len(), 1);
    assert_eq!(
        (
            d.pr_sources[0].url.clone(),
            d.pr_sources[0].matched_key.clone()
        ),
        (u(1), Some("AWM-1".into()))
    );
}

// Ported from services.test.ts `dependencyHandoffs` / `recentHandoffs` truncation to HANDOFF_BRIEF_TEXT_MAX
#[tokio::test]
async fn handoff_briefs_truncate_and_skip_corrupt() {
    let f = fx().await;
    let (_, p) = f.register().await;
    let a = f.task(&p.id, "A", &[]).await.task.id;
    let b = f.task(&p.id, "B", &[]).await.task.id;
    let long = "c".repeat(400);
    let s = |changed: &str, at: &str| {
        json!({"changed": changed, "files": [], "remaining": "", "agentId": null, "agentName": "alice",
               "userId": null, "userName": null, "createdAt": at})
        .to_string()
    };
    f.sql(
        "UPDATE tasks SET summary = ?::jsonb WHERE id = ?",
        &[&s(&long, "2026-01-01T00:01:00.000Z"), &a],
    )
    .await;
    f.sql(
        "UPDATE tasks SET summary = ?::jsonb WHERE id = ?",
        &[&s("newest", "2026-01-01T00:02:00.000Z"), &b],
    )
    .await;
    let next = f.task(&p.id, "next", &[]).await.task.id;
    for dep in [&a, &b] {
        f.sql("INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)", &[&next, dep, "2026-01-01T00:00:00.000Z"]).await;
    }
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let all = recent_handoffs(&mut c, &p.id, 5).await.unwrap();
    assert_eq!(
        all.iter().map(|h| h.task_id.clone()).collect::<Vec<_>>(),
        [b.clone(), a.clone()]
    );
    assert_eq!(all[1].changed.encode_utf16().count(), 300);
    assert!(all[1].changed.ends_with('…'));
    assert_eq!(recent_handoffs(&mut c, &p.id, 1).await.unwrap().len(), 1);
    let deps = dependency_handoffs(&mut c, &next, 5).await.unwrap();
    assert_eq!(
        deps.iter().map(|h| h.task_id.clone()).collect::<Vec<_>>(),
        [a, b]
    );
    assert_eq!(
        dependency_handoffs(&mut c, &next, 1).await.unwrap().len(),
        1
    );
}

// Ported from services.test.ts `milestoneNamesOf` / `labelNamesOf` use by register_agent (sorted name lists)
#[tokio::test]
async fn name_lists_are_sorted() {
    let f = fx().await;
    let (_, p) = f.register().await;
    for (i, name) in ["beta", "Alpha"].iter().enumerate() {
        f.sql(
            "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES (?, ?, ?, 'blue', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            &[&format!("l{i}"), &p.id, name],
        )
        .await;
    }
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    assert_eq!(
        label_names_of(&mut c, &p.id).await.unwrap(),
        ["Alpha", "beta"]
    );
    assert!(milestone_names_of(&mut c, &p.id).await.unwrap().is_empty());
    assert!(active_user_names(&mut c).await.unwrap().is_empty());
    let _ = &f.events;
}
