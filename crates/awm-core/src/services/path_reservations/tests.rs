//! Ported from `path-reservations.test.ts`.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::Agent;
use awm_shared::model_c::ListNoteEntriesQuery;

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    svc: Arc<PathReservationsService>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get(),
        services,
        ctx,
    }
}

fn paths(v: &[&str]) -> ReservePathsInput {
    ReservePathsInput {
        paths: v.iter().map(|s| s.to_string()).collect(),
    }
}

fn release_input(v: Option<&[&str]>) -> ReleasePathsInput {
    ReleasePathsInput {
        paths: v.map(|v| v.iter().map(|s| s.to_string()).collect()),
    }
}

fn patterns(r: &[PathReservation]) -> Vec<String> {
    let mut p: Vec<String> = r.iter().map(|r| r.pattern.clone()).collect();
    p.sort();
    p
}

impl Fx {
    async fn agent(&self, name: &str, project: &str) -> Agent {
        self.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
    }

    /// `(id, key)` of a new task.
    async fn task(&self, project_id: &str, title: &str) -> (String, String) {
        let t = self
            .services
            .get::<TasksService>()
            .create(
                serde_json::from_value(json!({"projectId": project_id, "title": title})).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        (t.task.id.clone(), t.task.key.clone().unwrap())
    }

    async fn claim(&self, task: &str, a: &Agent) {
        self.services
            .get::<TasksService>()
            .claim(task, &a.id)
            .await
            .unwrap();
    }

    async fn sql(&self, q: &'static str, id: &str) {
        awm_db::query(q)
            .bind(id)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn reserve(&self, task: &str, p: &[&str], a: &Agent) -> ReservePathsResult {
        self.svc
            .reserve(task, paths(p), &Actor::agent(&a.id))
            .await
            .unwrap()
    }

    async fn activity_types(&self, project_id: &str) -> Vec<String> {
        let list = self
            .services
            .get::<ActivityService>()
            .list_for_project(project_id, 200, None)
            .await
            .unwrap();
        list.iter()
            .map(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .filter(|t| t.starts_with("task.path"))
            .collect()
    }

    async fn notes(&self, task: &str) -> Vec<String> {
        let q: ListNoteEntriesQuery = serde_json::from_value(json!({})).unwrap();
        let page = self
            .services
            .get::<NoteEntriesService>()
            .list(task, &q)
            .await
            .unwrap();
        page.entries.into_iter().map(|e| e.body).collect()
    }

    async fn status(&self, task: &str) -> String {
        awm_db::query_scalar("SELECT status FROM tasks WHERE id = ?")
            .bind(task)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn normalises_and_is_idempotent_per_task_and_pattern() {
    // Ported from path-reservations.test.ts "normalises and is idempotent per task and pattern"
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let (t, key) = f.task(&a.project_id, "T").await;
    let r1 = f.reserve(&t, &["./src//a/", "src/a", "x.ts"], &a).await;
    assert_eq!(patterns(&r1.reservations), ["src/a", "x.ts"]);
    assert_eq!(r1.reservations[0].task_key.as_deref(), Some(key.as_str()));
    let r2 = f.reserve(&t, &["src/a"], &a).await;
    assert_eq!(r2.reservations.len(), 2);
    assert_eq!(
        f.activity_types(&a.project_id).await,
        ["task.paths_reserved"]
    );
}

#[tokio::test]
async fn overlap_warns_adds_notes_on_both_tasks_and_activity_never_fails() {
    // Ported from path-reservations.test.ts "an overlap with another open task warns, adds notes on both tasks and activity, never throws"
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let (t1, k1) = f.task(&a.project_id, "one").await;
    let (t2, k2) = f.task(&a.project_id, "two").await;
    f.claim(&t1, &a).await;
    let before = f.status(&t2).await;
    f.reserve(&t1, &["src/a"], &a).await;
    let r = f.reserve(&t2, &["src/a/b.ts", "other/y.ts"], &a).await;
    assert_eq!(r.warnings.len(), 1);
    let w = &r.warnings[0];
    assert_eq!(w.pattern, "src/a/b.ts");
    assert_eq!(w.other_task_id, t1);
    assert_eq!(w.other_task_key.as_deref(), Some(k1.as_str()));
    assert_eq!(w.other_pattern, "src/a");
    assert_eq!(
        w.message,
        format!("path src/a/b.ts reserved by {k1} (src/a) [1 path, 0m old]")
    );
    assert!(
        f.notes(&t2)
            .await
            .iter()
            .any(|n| n.starts_with("warn: path src/a/b.ts reserved by"))
    );
    assert!(
        f.notes(&t1)
            .await
            .iter()
            .any(|n| n.starts_with("warn:") && n.contains(&k2))
    );
    assert!(
        f.activity_types(&a.project_id)
            .await
            .contains(&"task.path_conflict".to_string())
    );
    assert_eq!(f.status(&t2).await, before);
    // a repeated call warns again but writes no second note
    let again = f.reserve(&t2, &["src/a/b.ts"], &a).await;
    assert_eq!(again.warnings.len(), 1);
    let warns = f.notes(&t2).await;
    assert_eq!(warns.iter().filter(|n| n.starts_with("warn:")).count(), 1);
}

#[tokio::test]
async fn ignores_reservations_of_done_tasks_and_of_other_projects() {
    // Ported from path-reservations.test.ts "ignores reservations of done tasks and of other projects"
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let b = f.agent("bob", "other").await;
    let (t1, _) = f.task(&a.project_id, "T").await;
    let (t2, _) = f.task(&a.project_id, "T").await;
    let (t3, _) = f.task(&b.project_id, "T").await;
    f.claim(&t1, &a).await;
    f.reserve(&t1, &["src"], &a).await;
    assert!(f.reserve(&t3, &["src"], &b).await.warnings.is_empty());
    f.services
        .get::<TasksService>()
        .update(
            &t1,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &Actor::agent(&a.id),
        )
        .await
        .unwrap();
    assert!(f.reserve(&t2, &["src"], &a).await.warnings.is_empty());
}

#[tokio::test]
async fn warns_only_for_tasks_with_a_live_assignee_or_in_review() {
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let b = f.agent("bob", "demo").await;
    let (other, key) = f.task(&a.project_id, "other").await;
    let (mine, _) = f.task(&a.project_id, "mine").await;
    f.reserve(&other, &["src/**", "docs"], &a).await;
    // Nobody assigned: listed, but no warning, no note.
    let r = f.reserve(&mine, &["src/x.ts"], &b).await;
    assert!(r.warnings.is_empty());
    assert!(f.notes(&other).await.is_empty());
    assert_eq!(
        f.svc
            .list_for_project(&a.project_id, Some(&mine))
            .await
            .unwrap()
            .len(),
        2
    );

    f.claim(&other, &a).await;
    f.sql(
        "UPDATE task_path_reservations SET created_at = '2020-01-01T00:00:00.000Z' WHERE task_id = ?",
        &other,
    )
    .await;
    let r = f.reserve(&mine, &["src/x.ts"], &b).await;
    let head = format!("path src/x.ts reserved by {key} (src/**) [2 paths, ");
    assert!(r.warnings[0].message.starts_with(&head));
    assert!(r.warnings[0].message.ends_with("d old]"));

    f.sql(
        "UPDATE agents SET stale_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
        &a.id,
    )
    .await;
    assert!(
        f.reserve(&mine, &["src/x.ts"], &b)
            .await
            .warnings
            .is_empty()
    );
    f.sql("UPDATE tasks SET status = 'in_review' WHERE id = ?", &other)
        .await;
    assert_eq!(f.reserve(&mine, &["src/x.ts"], &b).await.warnings.len(), 1);
}

#[test]
fn ages_read_in_minutes_hours_and_days() {
    let at = |s: &str| age(s, "2026-01-03T00:00:00.000Z");
    assert_eq!(at("2026-01-02T23:00:01.000Z"), "59m");
    assert_eq!(at("2026-01-02T23:00:00.000Z"), "1h");
    assert_eq!(at("2026-01-01T00:00:00.000Z"), "2d");
    assert_eq!(at("2026-01-03T00:00:05.000Z"), "0m");
}

#[tokio::test]
async fn releases_given_patterns_or_all() {
    // Ported from path-reservations.test.ts "releases given patterns or all"
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let (t, _) = f.task(&a.project_id, "T").await;
    let act = Actor::agent(&a.id);
    f.reserve(&t, &["a", "b", "c"], &a).await;
    let n = f
        .svc
        .release(&t, release_input(Some(&["./a", "zzz"])), &act)
        .await
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(
        f.svc.release(&t, release_input(None), &act).await.unwrap(),
        2
    );
    assert!(f.svc.list_for_task(&t).await.unwrap().is_empty());
    // newest first
    assert_eq!(
        f.activity_types(&a.project_id).await,
        [
            "task.paths_released",
            "task.paths_released",
            "task.paths_reserved"
        ]
    );
}

#[tokio::test]
async fn clears_on_done_release_and_delete_and_reserving_on_a_done_task_conflicts() {
    // Ported from path-reservations.test.ts "clears on done, release_task and delete; reserving on a done task is a ConflictError"
    let f = fx().await;
    let a = f.agent("alice", "demo").await;
    let (done, _) = f.task(&a.project_id, "T").await;
    let (rel, _) = f.task(&a.project_id, "T").await;
    let (del, _) = f.task(&a.project_id, "T").await;
    for t in [&done, &rel, &del] {
        f.reserve(t, &["p"], &a).await;
    }
    assert_eq!(
        f.svc
            .list_for_project(&a.project_id, None)
            .await
            .unwrap()
            .len(),
        3
    );

    let tasks = f.services.get::<TasksService>();
    let act = Actor::agent(&a.id);
    tasks
        .update(
            &done,
            serde_json::from_value(json!({"status": "done"})).unwrap(),
            &act,
        )
        .await
        .unwrap();
    tasks.claim(&rel, &a.id).await.unwrap();
    tasks.release(&rel, &a.id, None).await.unwrap();
    tasks.delete(&del, &act).await.unwrap();
    let (dropped, _) = f.task(&a.project_id, "dropped").await;
    tasks.claim(&dropped, &a.id).await.unwrap();
    f.reserve(&dropped, &["p"], &a).await;
    tasks
        .update(
            &dropped,
            serde_json::from_value(json!({"assignedAgentId": null})).unwrap(),
            &act,
        )
        .await
        .unwrap();
    assert!(
        f.svc
            .list_for_project(&a.project_id, None)
            .await
            .unwrap()
            .is_empty()
    );
    let err = f.svc.reserve(&done, paths(&["q"]), &act).await.unwrap_err();
    assert!(matches!(err, AwmError::Conflict(m) if m == "Task is done"));

    // the stored reasons
    let rows: Vec<String> = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE type = 'task.paths_released' ORDER BY rowid",
    )
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        rows,
        [
            r#"{"patterns":["p"],"reason":"task_done"}"#,
            r#"{"patterns":["p"],"reason":"task_released"}"#,
            r#"{"patterns":["p"],"reason":"task_deleted"}"#,
            r#"{"patterns":["p"],"reason":"task_unassigned"}"#,
        ]
    );
}
