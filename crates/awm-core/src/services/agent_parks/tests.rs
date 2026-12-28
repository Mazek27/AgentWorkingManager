use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::subtasks::SubtasksService;
use crate::services::tasks::CreateOpts;
use awm_db::Db;
use awm_shared::model_b::TaskDetail;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

const DEADLINE: &str = "2030-01-01T00:00:00.000Z";

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    parks: Arc<AgentParksService>,
    tasks: Arc<TasksService>,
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
        parks: services.get(),
        tasks: services.get(),
        services,
        ctx,
        events,
    }
}

impl Fx {
    /// Registers an agent and returns its id.
    async fn agent(&self, input: Value) -> String {
        self.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(input).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
            .id
    }

    /// Agent `name` of project demo, holding a new task with one subtask.
    async fn holder(&self, name: &str) -> (String, TaskDetail) {
        let a = self.agent(json!({"name": name, "project": "demo"})).await;
        let agents = self.services.get::<AgentsService>();
        let project = agents.must_get(&a).await.unwrap().project_id;
        let t = self
            .tasks
            .create(
                serde_json::from_value(
                    json!({"projectId": project, "title": "T", "subtasks": ["step"]}),
                )
                .unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap();
        (a.clone(), self.tasks.claim(&t.task.id, &a).await.unwrap())
    }

    async fn park(&self, agent: &str, input: Value) -> Result<AgentPark, AwmError> {
        let mut v =
            json!({"kind": "command", "target": "tests", "resume": "go on", "deadline": DEADLINE});
        v.as_object_mut()
            .unwrap()
            .extend(input.as_object().unwrap().clone());
        self.parks
            .park(
                agent,
                serde_json::from_value(v).unwrap(),
                &Actor::agent(agent),
            )
            .await
    }

    async fn wake(&self, agent: &str, input: Value) -> Result<AgentPark, AwmError> {
        self.parks
            .wake(
                agent,
                serde_json::from_value(input).unwrap(),
                &Actor::agent(agent),
            )
            .await
    }

    async fn of_task(&self, task: &str) -> Vec<TaskParkDetail> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        AgentParksService::for_task(&mut c, task).await.unwrap()
    }

    async fn update(&self, task: &str, input: Value) {
        self.tasks
            .update(
                task,
                serde_json::from_value(input).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
    }

    async fn silence(&self, agent: &str) {
        awm_db::query("UPDATE agents SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
            .bind(agent)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// `(type, payload)` of the park rows of the task, oldest first.
    async fn rows(&self, task: &str) -> Vec<(String, Value)> {
        let rows: Vec<(String, String)> = awm_db::query_as(
            "SELECT type, payload::text FROM activity WHERE task_id = ? AND type IN ('task.parked', 'task.unparked') \
             ORDER BY rowid",
        )
        .bind(task)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(t, p)| (t, serde_json::from_str(&p).unwrap()))
            .collect()
    }

    /// The `reason` of every `task.unparked` row of the task.
    async fn reasons(&self, task: &str) -> Vec<String> {
        self.rows(task)
            .await
            .into_iter()
            .filter(|(t, _)| t == "task.unparked")
            .map(|(_, p)| p["reason"].as_str().unwrap().to_string())
            .collect()
    }

    /// Whether `task.changed` of the task was published since the last call.
    fn changed(&self, task: &str) -> bool {
        std::mem::take(&mut *self.events.lock().unwrap())
            .iter()
            .any(|e| e.r#type == ServerEventType::TaskChanged && e.task_id.as_deref() == Some(task))
    }
}

fn status<T: std::fmt::Debug>(r: Result<T, AwmError>) -> u16 {
    r.unwrap_err().status()
}

/// The harness id of a plugin subagent is in its name (`<parent>/sub-<8 chars>`); nobody else has one.
#[tokio::test]
async fn a_foreign_harness_agent_id_is_forbidden() {
    let f = fx().await;
    for (name, foreign) in [
        ("lead/sub-a13bf3ae", "bbbbbbbbbbbbbbbbb"),
        ("lead/sub-a13bf3ae", "a13"),
        ("alice", "a13bf3aee52c26090"),
    ] {
        let (a, t) = f.holder(name).await;
        let r = f
            .park(&a, json!({"taskId": t.task.id, "harnessAgentId": foreign}))
            .await;
        assert_eq!(status(r), 403, "{name} {foreign}");
        assert!(f.of_task(&t.task.id).await.is_empty());
    }
    let (a, t) = f.holder("lead/sub-a13bf3ae").await;
    for own in ["a13bf3aee52c26090", "agent-a13bf3aee52c26090"] {
        f.park(&a, json!({"taskId": t.task.id, "harnessAgentId": own}))
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn parks_and_unparks_with_activity_and_events() {
    let f = fx().await;
    let (a, t) = f.holder("lead/sub-h").await;
    let id = t.task.id.as_str();
    f.changed(id);
    let p = f
        .park(
            &a,
            json!({"taskId": id, "subtaskId": t.subtasks[0].id, "sessionId": "s", "harnessAgentId": "h"}),
        )
        .await
        .unwrap();
    assert!(f.changed(id));
    assert_eq!(p.task_id, id);
    assert_eq!(f.of_task(id).await, std::slice::from_ref(&p.detail));
    assert_eq!(
        json!(p),
        json!({"agentId": a, "agentName": "lead/sub-h", "subtaskId": t.subtasks[0].id, "kind": "command",
               "target": "tests", "since": p.detail.park.since, "deadline": DEADLINE, "wakeClaimedAt": null,
               "resume": "go on", "sessionId": "s", "harnessAgentId": "h", "taskId": id})
    );
    let me = Actor::agent(&a);
    assert!(f.parks.unpark(&a, &me).await.unwrap());
    assert!(f.changed(id));
    assert!(!f.parks.unpark(&a, &me).await.unwrap());
    assert!(f.of_task(id).await.is_empty());
    assert_eq!(
        f.rows(id).await,
        [
            (
                "task.parked".to_string(),
                json!({"kind": "command", "target": "tests", "deadline": DEADLINE})
            ),
            (
                "task.unparked".to_string(),
                json!({"reason": "wait_ended", "waitedSec": 0})
            ),
        ]
    );
}

#[tokio::test]
async fn only_the_assignee_or_a_delegated_agent_on_a_subtask_parks() {
    let f = fx().await;
    let (a, t) = f.holder("alice").await;
    let (id, sub) = (t.task.id.as_str(), t.subtasks[0].id.as_str());
    let child = f
        .agent(json!({"name": "child", "project": "demo", "parentAgentId": a}))
        .await;
    let (bob, other) = f.holder("bob").await;
    let on_step = json!({"taskId": id, "subtaskId": sub});
    assert_eq!(status(f.park(&bob, on_step.clone()).await), 403);
    assert_eq!(status(f.park(&child, json!({"taskId": id})).await), 403);
    f.park(&child, on_step.clone()).await.unwrap();
    f.park(&a, json!({"taskId": id})).await.unwrap();
    assert_eq!(f.of_task(id).await.len(), 2);

    let foreign = json!({"taskId": other.task.id, "subtaskId": sub});
    assert_eq!(status(f.park(&bob, foreign).await), 404);
    let eve = f.agent(json!({"name": "eve", "project": "else"})).await;
    assert_eq!(status(f.park(&eve, on_step).await), 409);
    f.update(&other.task.id, json!({"status": "blocked"})).await;
    let blocked = f.park(&bob, json!({"taskId": other.task.id})).await;
    assert_eq!(status(blocked), 409);
}

#[tokio::test]
async fn a_wake_is_claimed_once_and_only_by_its_agent_and_session() {
    let f = fx().await;
    let (a, t) = f.holder("alice").await;
    let (bob, _) = f.holder("bob").await;
    let id = t.task.id.as_str();
    assert_eq!(status(f.wake(&a, json!({"since": DEADLINE})).await), 404);
    let since = f
        .park(&a, json!({"taskId": id, "sessionId": "s"}))
        .await
        .unwrap()
        .detail
        .park
        .since;
    let ok = json!({"since": since, "sessionId": "s"});

    let input = || serde_json::from_value(ok.clone()).unwrap();
    for other in [Actor::agent(&bob), Actor::default()] {
        assert_eq!(status(f.parks.wake(&a, input(), &other).await), 403);
        assert_eq!(status(f.parks.unpark(&a, &other).await), 403);
    }
    assert_eq!(status(f.wake(&a, json!({"since": since})).await), 403);
    let wrong = json!({"since": since, "sessionId": "x"});
    assert_eq!(status(f.wake(&a, wrong).await), 403);

    f.changed(id);
    let (one, two) = tokio::join!(f.wake(&a, ok.clone()), f.wake(&a, ok.clone()));
    let (won, lost) = if one.is_ok() { (one, two) } else { (two, one) };
    let won = won.unwrap();
    assert_eq!(won.detail.resume, "go on");
    assert_eq!(status(lost), 409);
    assert!(f.changed(id));

    let claimed = won.detail.park.wake_claimed_at.unwrap();
    let back = |since: &str, at: &str| json!({"since": since, "sessionId": "s", "returnClaim": at});
    assert_eq!(status(f.wake(&a, back(&since, DEADLINE)).await), 409);
    assert_eq!(status(f.wake(&a, back(DEADLINE, &claimed)).await), 409);
    let given_back = f.wake(&a, back(&since, &claimed)).await.unwrap();
    assert_eq!(given_back.detail.park.wake_claimed_at, None);
    assert_eq!(status(f.wake(&a, back(&since, &claimed)).await), 409);
    f.wake(&a, ok).await.unwrap();
}

#[tokio::test]
async fn a_new_park_replaces_the_old_one_and_its_claim() {
    let f = fx().await;
    let (a, t) = f.holder("alice").await;
    let id = t.task.id.as_str();
    let first = f.park(&a, json!({"taskId": id})).await.unwrap().detail.park;
    f.wake(&a, json!({"since": first.since})).await.unwrap();
    let second = f.park(&a, json!({"taskId": id})).await.unwrap().detail.park;
    assert_ne!(first.since, second.since);
    assert_eq!(second.wake_claimed_at, None);
    assert_eq!(f.reasons(id).await, ["replaced"]);
    assert_eq!(status(f.wake(&a, json!({"since": first.since})).await), 409);
    f.wake(&a, json!({"since": second.since})).await.unwrap();
}

#[test]
fn a_park_in_the_same_millisecond_gets_another_since() {
    for _ in 0..1000 {
        let ts = now();
        assert_ne!(since_after(Some(&ts)), ts);
    }
}

#[tokio::test]
async fn every_way_a_task_ends_or_loses_its_agent_removes_the_record() {
    let f = fx().await;
    for (name, reason) in [
        ("done", "task_done"),
        ("bulk", "task_done"),
        ("release", "task_released"),
        ("unassign", "task_unassigned"),
        ("reassign", "task_unassigned"),
        ("trash", "task_deleted"),
        ("subtask", "subtask_deleted"),
        ("prune", "subtask_deleted"),
    ] {
        let (a, t) = f.holder(name).await;
        let id = t.task.id.as_str();
        let step = json!({"taskId": id, "subtaskId": t.subtasks[0].id});
        f.park(&a, step).await.unwrap();
        let human = Actor::default();
        let subtasks = f.services.get::<SubtasksService>();
        match name {
            "done" => f.update(id, json!({"status": "done"})).await,
            "bulk" => {
                let input = json!({"ids": [id], "patch": {"status": "done"}});
                let input = serde_json::from_value(input).unwrap();
                f.tasks
                    .bulk_update(&t.task.project_id, input, &human)
                    .await
                    .unwrap();
            }
            "release" => {
                f.tasks.release(id, &a, None).await.unwrap();
            }
            "unassign" => f.update(id, json!({"assignedAgentId": null})).await,
            "reassign" => {
                let to = f.agent(json!({"name": "next", "project": "demo"})).await;
                f.update(id, json!({"assignedAgentId": to})).await;
            }
            "trash" => f.tasks.delete(id, &human).await.unwrap(),
            "subtask" => subtasks.delete(&t.subtasks[0].id, &human).await.unwrap(),
            _ => {
                let input = json!({"items": [{"title": "new", "status": "todo"}], "prune": true});
                let input = serde_json::from_value(input).unwrap();
                subtasks
                    .sync(id, input, &human, Default::default())
                    .await
                    .unwrap();
            }
        }
        assert!(f.of_task(id).await.is_empty(), "{name}");
        assert_eq!(f.reasons(id).await, [reason], "{name}");
    }
}

#[tokio::test]
async fn a_claim_by_another_agent_returns_the_dead_wait_and_removes_it() {
    let f = fx().await;
    let (a, t) = f.holder("alice").await;
    let id = t.task.id.as_str();
    let (bob, _) = f.holder("bob").await;
    let parked = f.park(&a, json!({"taskId": id})).await.unwrap().detail;
    // A repeated claim of the holder keeps its own record.
    let own = f.tasks.claim_with_warnings(id, &a).await.unwrap();
    assert!(own.parked.is_empty());
    assert_eq!(f.of_task(id).await, std::slice::from_ref(&parked));
    assert_eq!(
        status(f.tasks.claim_with_warnings(id, &bob).await),
        409,
        "alice is live"
    );

    f.silence(&a).await;
    let agents = f.services.get::<AgentsService>();
    agents.sweep_stale(None, None).await.unwrap();
    assert_eq!(f.of_task(id).await.len(), 1, "the stale sweep keeps it");
    let out = f.tasks.claim_with_warnings(id, &bob).await.unwrap();
    assert_eq!(out.parked, [parked]);
    assert!(f.of_task(id).await.is_empty());
    assert_eq!(f.reasons(id).await, ["task_claimed"]);
}
