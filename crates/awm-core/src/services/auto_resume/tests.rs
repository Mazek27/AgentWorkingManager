//! Ported from `auto-resume.test.ts`. The Node test fakes `Date`; the Rust services read the real clock, so the
//! staleness of an agent is set to the real "now" (after a short sleep, so it is later than every activity row written
//! so far) and `run_due` gets an explicit `at` that many minutes ahead.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<AutoResumeService>,
    activity: Arc<ActivityService>,
    notes: Arc<NoteEntriesService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// The agent goes stale now (later than everything recorded before).
    async fn stale(&self, agent: &str) {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        self.sql(&format!(
            "UPDATE agents SET stale_at = '{}' WHERE id = '{agent}'",
            crate::util::now()
        ))
        .await;
    }

    async fn run(&self, ahead_min: i64) -> AutoResumeRunResult {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        self.svc
            .run_due(Utc::now() + chrono::Duration::minutes(ahead_min))
            .await
            .unwrap()
    }

    async fn claim(&self, agent: &str) {
        self.sql(&format!(
            "UPDATE tasks SET assigned_agent_id = '{agent}' WHERE id = 't1'"
        ))
        .await;
    }

    /// `task.auto_resume*` rows of the project, oldest first.
    async fn auto_activity(&self) -> Vec<Value> {
        let mut rows: Vec<Value> = self
            .activity
            .list_for_project("p1", 200, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .is_some_and(|t| t.starts_with("task.auto_resume"))
            })
            .map(|a| {
                json!({
                    "type": a.activity_type,
                    "taskId": a.task_id,
                    "agentId": a.agent_id,
                    "payload": a.payload,
                })
            })
            .collect();
        rows.reverse();
        rows
    }

    async fn notes(&self) -> Vec<String> {
        let q = serde_json::from_value(json!({})).unwrap();
        self.notes
            .list("t1", &q)
            .await
            .unwrap()
            .entries
            .into_iter()
            .map(|e| e.body)
            .collect()
    }

    async fn label_names(&self) -> Vec<String> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        repo::task_labels(&mut c, "t1")
            .await
            .unwrap()
            .into_iter()
            .map(|(_, n)| n)
            .collect()
    }

    async fn listed_attempts(&self) -> Option<i64> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        crate::services::task_queries::tasks_in_project(&mut c, "p1", None, true)
            .await
            .unwrap()[0]
            .auto_resume_attempts
    }

    async fn task_col(&self, col: &str) -> String {
        let (v,): (String,) = awm_db::query_as(awm_db::sqlx::AssertSqlSafe(format!(
            "SELECT {col} FROM tasks WHERE id = 't1'"
        )))
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap();
        v
    }
}

/// Project `demo` (auto-resume as given), marker label `agent-ready` (l1), two worker slots (w1, w2) and a task
/// alice holds.
async fn setup(auto_resume: Value) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    let f = Fx {
        svc: services.get::<AutoResumeService>(),
        activity: services.get::<ActivityService>(),
        notes: services.get::<NoteEntriesService>(),
        ctx,
        events,
    };
    f.sql(&format!(
        "INSERT INTO projects (id, name, created_at, updated_at, auto_resume) VALUES ('p1', 'demo', 't', 't', '{auto_resume}')"
    ))
    .await;
    f.sql("INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('l1', 'p1', 'agent-ready', 'gray', 't', 't')").await;
    for (id, name) in [
        ("alice", "alice"),
        ("w1", "worker-box-1"),
        ("w2", "worker-box-2"),
    ] {
        f.sql(&format!(
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('{id}', '{name}', 'p1', 't', 't')"
        ))
        .await;
    }
    for (id, slot) in [("w1", 1), ("w2", 2)] {
        f.sql(&format!(
            "INSERT INTO workers (agent_id, project_id, host, slot, version, label_id, started_at) VALUES ('{id}', 'p1', 'box', {slot}, '0.60.0', 'l1', 't')"
        ))
        .await;
    }
    f.sql("INSERT INTO tasks (id, project_id, title, status, assigned_agent_id, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 'in_progress', 'alice', 't', 't')").await;
    f
}

fn on(extra: Value) -> Value {
    let mut v = json!({"enabled": true, "delayMin": 30, "maxAttempts": 2});
    v.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    v
}

fn run_of(resumed: &[&str], gave_up: &[&str], skipped: &[&str]) -> AutoResumeRunResult {
    let v = |x: &[&str]| x.iter().map(ToString::to_string).collect();
    AutoResumeRunResult {
        resumed: v(resumed),
        gave_up: v(gave_up),
        skipped: v(skipped),
    }
}

// Ported from auto-resume.test.ts "leaves a project with auto-resume off untouched"
#[tokio::test]
async fn leaves_a_project_with_auto_resume_off_untouched() {
    let f = setup(json!({"enabled": false, "delayMin": 30, "maxAttempts": 2})).await;
    f.stale("alice").await;
    assert_eq!(f.run(60).await, run_of(&[], &[], &[]));
    assert!(f.auto_activity().await.is_empty());
    assert!(f.label_names().await.is_empty());
}

// Ported from auto-resume.test.ts "hands over after delayMin, once per staleness, then gives up after maxAttempts"
#[tokio::test]
async fn hands_over_after_delay_min_once_per_staleness_then_gives_up_after_max_attempts() {
    let f = setup(on(json!({}))).await;
    f.stale("alice").await;

    // Before the delay: nothing.
    assert_eq!(f.run(20).await, run_of(&[], &[], &[]));

    // After the delay: label added, note, attempt 1/2.
    f.events.lock().unwrap().clear();
    assert_eq!(f.run(31).await.resumed, vec!["t1"]);
    assert_eq!(f.label_names().await, vec!["agent-ready"]);
    assert!(
        f.notes()
            .await
            .contains(&"auto-resumed by AWM (attempt 1/2)".to_string())
    );
    assert_eq!(
        f.auto_activity().await,
        vec![json!({
            "type": "task.auto_resumed",
            "taskId": "t1",
            "agentId": null,
            "payload": {"attempt": 1, "maxAttempts": 2, "labelId": "l1", "labelAdded": true, "staleAgentId": "alice"},
        })]
    );
    assert!(f.events.lock().unwrap().iter().any(|e| {
        e.r#type == ServerEventType::TaskChanged && e.task_id.as_deref() == Some("t1")
    }));
    assert_eq!(f.task_col("status").await, "in_progress");
    assert_eq!(f.task_col("assigned_agent_id").await, "alice");

    // Next tick: already handed over, no duplicate.
    assert!(f.run(32).await.resumed.is_empty());
    assert_eq!(f.auto_activity().await.len(), 1);

    // Worker slot 1 picks it up and goes stale too: attempt 2 (label already there), through slot 2.
    f.claim("w1").await;
    f.stale("w1").await;
    assert_eq!(f.run(31).await.resumed, vec!["t1"]);
    assert!(
        f.notes()
            .await
            .contains(&"auto-resumed by AWM (attempt 2/2)".to_string())
    );
    let rows = f.auto_activity().await;
    assert_eq!(rows[1]["type"], "task.auto_resumed");
    assert_eq!(
        rows[1]["payload"],
        json!({"attempt": 2, "maxAttempts": 2, "labelId": "l1", "labelAdded": false, "staleAgentId": "w1"})
    );
    assert!(f.run(32).await.resumed.is_empty());

    // Slot 2 takes it and goes stale: out of attempts, gives up once and removes the label it added.
    f.claim("w2").await;
    f.stale("w2").await;
    assert_eq!(f.run(31).await, run_of(&[], &["t1"], &[]));
    assert!(f.label_names().await.is_empty());
    assert!(
        f.notes().await.contains(
            &"auto-resume gave up after 2/2 attempts; the task stays orphaned".to_string()
        )
    );
    assert_eq!(
        f.auto_activity().await[2],
        json!({
            "type": "task.auto_resume_gave_up",
            "taskId": "t1",
            "agentId": null,
            "payload": {"attempts": 2, "maxAttempts": 2, "removedLabelIds": ["l1"]},
        })
    );
    assert_eq!(f.task_col("status").await, "in_progress");
    assert_eq!(f.task_col("assigned_agent_id").await, "w2");

    assert_eq!(f.run(120).await, run_of(&[], &[], &[]));
    assert_eq!(f.auto_activity().await.len(), 3);

    // The list item carries the count until the task is done.
    assert_eq!(f.listed_attempts().await, Some(2));
    f.sql("UPDATE tasks SET status = 'done' WHERE id = 't1'")
        .await;
    assert_eq!(f.listed_attempts().await, None);
}

// Ported from auto-resume.test.ts "skips the task when no live worker with a marker label runs (nothing written, not counted)"
#[tokio::test]
async fn skips_the_task_when_no_live_worker_with_a_marker_label_runs() {
    let f = setup(on(json!({"maxAttempts": 1}))).await;
    f.sql("UPDATE workers SET stopped_at = 't2'").await;
    f.stale("alice").await;
    assert_eq!(f.run(30).await, run_of(&[], &[], &["t1"]));
    assert!(f.auto_activity().await.is_empty());
    assert!(f.label_names().await.is_empty());
    assert!(f.notes().await.is_empty());
}

// Ported from auto-resume.test.ts "keeps a marker label a human had put on the task when giving up"
#[tokio::test]
async fn keeps_a_marker_label_a_human_had_put_on_the_task_when_giving_up() {
    let f = setup(on(json!({"maxAttempts": 1}))).await;
    f.sql("INSERT INTO task_labels (task_id, label_id, created_at) VALUES ('t1', 'l1', 't')")
        .await;
    f.stale("alice").await;
    assert_eq!(f.run(31).await.resumed, vec!["t1"]);
    f.claim("w1").await;
    f.stale("w1").await;
    assert_eq!(f.run(31).await.gave_up, vec!["t1"]);
    assert_eq!(f.label_names().await, vec!["agent-ready"]);
    assert_eq!(
        f.auto_activity().await.last().unwrap()["payload"],
        json!({"attempts": 1, "maxAttempts": 1, "removedLabelIds": []})
    );
}

#[tokio::test]
async fn skips_a_parked_task_until_its_deadline() {
    let f = setup(on(json!({}))).await;
    // alice -> nested -> impl; `other` shares no line with alice.
    for (id, parent) in [
        ("nested", "'alice'"),
        ("impl", "'nested'"),
        ("other", "NULL"),
    ] {
        f.sql(&format!(
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at, parent_agent_id) VALUES ('{id}', '{id}', 'p1', 't', 't', {parent})"
        ))
        .await;
    }
    // Without milliseconds, as a client may send it.
    let deadline = (Utc::now() + chrono::Duration::minutes(60))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let park = |agent: &str| {
        format!(
            "INSERT INTO agent_parks (agent_id, task_id, kind, target, resume, since, deadline) VALUES ('{agent}', 't1', 'command', 'x', 'y', 't', '{deadline}')"
        )
    };
    f.stale("alice").await;

    for agent in ["alice", "nested", "impl"] {
        f.sql(&park(agent)).await;
        assert_eq!(f.run(31).await, run_of(&[], &[], &[]), "{agent}");
        f.sql("DELETE FROM agent_parks").await;
    }

    f.sql(&park("impl")).await;
    assert_eq!(f.run(31).await, run_of(&[], &[], &[]));
    assert_eq!(f.run(61).await.resumed, vec!["t1"]);

    f.sql("DELETE FROM agent_parks").await;
    f.sql("DELETE FROM activity WHERE type = 'task.auto_resumed'")
        .await;
    f.sql(&park("other")).await;
    assert_eq!(f.run(31).await.resumed, vec!["t1"]);
}
