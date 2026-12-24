//! Ported from `services.test.ts` (`agents`, `stale agents`, `stale threshold config`) and `agent-cleanup.test.ts`
//! (sweepRemoved, restoring, removal on task done). Cases that need the tasks / messages / overview services are
//! replaced by raw `INSERT INTO tasks` and the `restore_if_working` / `remove_after_task_done` hooks inside
//! `ctx.mutate`.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::Activity;

const MIN: i64 = 60_000;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<AgentsService>,
    activity: Arc<ActivityService>,
    projects: Arc<ProjectsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    fx_with(AgentsConfig::default()).await
}

async fn fx_with(cfg: AgentsConfig) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).with_config(cfg).start();
    Fx {
        svc: services.get::<AgentsService>(),
        activity: services.get::<ActivityService>(),
        projects: services.get::<ProjectsService>(),
        ctx,
        events,
    }
}

fn input(v: Value) -> RegisterAgentInput {
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn register_in(&self, name: &str, project: &str) -> RegisterResult {
        self.register_v(json!({"name": name, "project": project}))
            .await
    }

    async fn register(&self, name: &str) -> RegisterResult {
        self.register_in(name, "demo").await
    }

    async fn register_v(&self, v: Value) -> RegisterResult {
        self.svc
            .register(input(v), RegisterOptions::default())
            .await
            .unwrap()
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn task(&self, id: &str, project_id: &str, status: &str, agent_id: Option<&str>) {
        let agent = agent_id.map_or("NULL".to_string(), |a| format!("'{a}'"));
        self.sql(&format!(
            "INSERT INTO tasks (id, project_id, title, status, assigned_agent_id, created_at, updated_at) \
             VALUES ('{id}', '{project_id}', 'x', '{status}', {agent}, 't', 't')"
        ))
        .await;
    }

    async fn last_seen(&self, agent_id: &str, minutes_ago: f64) {
        let at = iso_of_ms(now_ms() - (minutes_ago * MIN as f64) as i64);
        self.sql(&format!(
            "UPDATE agents SET last_seen_at = '{at}' WHERE id = '{agent_id}'"
        ))
        .await;
    }

    async fn enable(&self, project_id: &str, cleanup: Value) {
        let mut c = json!({"enabled": true});
        c.as_object_mut()
            .unwrap()
            .extend(cleanup.as_object().unwrap().clone());
        self.update_project(project_id, json!({"agentCleanup": c}))
            .await;
    }

    async fn update_project(&self, project_id: &str, v: Value) {
        self.projects
            .update(
                project_id,
                serde_json::from_value(v).unwrap(),
                &Actor::default(),
                Default::default(),
            )
            .await
            .unwrap();
    }

    async fn get(&self, id: &str) -> Agent {
        self.svc.get(id).await.unwrap().unwrap()
    }

    async fn acts(&self, pid: &str) -> Vec<Activity> {
        self.activity
            .list_for_project(pid, 100, None)
            .await
            .unwrap()
    }

    /// Activity types of the project, newest first.
    async fn types(&self, pid: &str) -> Vec<String> {
        self.acts(pid)
            .await
            .into_iter()
            .map(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }

    async fn latest(&self, pid: &str, ty: &str) -> Activity {
        self.acts(pid)
            .await
            .into_iter()
            .find(|a| serde_json::to_value(a.activity_type).unwrap() == json!(ty))
            .unwrap_or_else(|| panic!("no {ty} activity"))
    }

    fn payload(a: &Activity) -> Value {
        serde_json::to_value(&a.payload).unwrap()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn no_events(&self) -> bool {
        self.events.lock().unwrap().is_empty()
    }

    fn has_agent_changed(&self, pid: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .contains(&ServerEvent::new(ServerEventType::AgentChanged, pid))
    }

    fn has_task_changed(&self, pid: &str, task_id: &str, status: &str) -> bool {
        self.events.lock().unwrap().iter().any(|e| {
            e.r#type == ServerEventType::TaskChanged
                && e.project_id == pid
                && e.task_id.as_deref() == Some(task_id)
                && serde_json::to_value(e.status).unwrap() == json!(status)
        })
    }

    /// Runs `remove_after_task_done` in a transaction (what the tasks service does when a task moves to done).
    async fn removed_after_done(&self, task_id: &str, pid: &str, agent: Option<&str>) -> bool {
        let (svc, t, p, a) = (
            self.svc.clone(),
            task_id.to_string(),
            pid.to_string(),
            agent.map(str::to_string),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { svc.remove_after_task_done(tx, &t, &p, a.as_deref()).await })
            })
            .await
            .unwrap()
    }

    async fn restored_if_working(&self, agent_id: &str) -> bool {
        let (svc, a) = (self.svc.clone(), agent_id.to_string());
        self.ctx
            .mutate(|tx| Box::pin(async move { svc.restore_if_working(tx, &a).await }))
            .await
            .unwrap()
    }
}

fn is_err_conflict<T: std::fmt::Debug>(r: Result<T, AwmError>) -> bool {
    matches!(r, Err(AwmError::Conflict(_)))
}

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

// Ported from services.test.ts "register creates project + agent and returns claimable tasks"
#[tokio::test]
async fn register_creates_project_and_agent() {
    let f = fx().await;
    let r = f.register("alice").await;
    assert_eq!(r.project.name, "demo");
    assert_eq!(r.agent.name, "alice");
    assert_eq!(r.agent.project_id, r.project.id);
    assert_eq!(r.agent.session_label, None);
    assert!(r.tail.claimable_tasks.is_empty());
    assert_eq!(r.tail.other_open_count, 0);
    let types = f.types(&r.project.id).await;
    assert!(types.contains(&"project.created".to_string()));
    assert!(types.contains(&"agent.registered".to_string()));
    assert!(f.has_agent_changed(&r.project.id));
}

// Ported from services.test.ts "register stores the optional role, keeps it when omitted and replaces it when given (CONTRACT "Agent roles")"
#[tokio::test]
async fn register_stores_keeps_and_replaces_role() {
    let f = fx().await;
    let first = f
        .register_v(json!({"name": "alice", "project": "demo", "role": "implementer"}))
        .await;
    assert_eq!(first.agent.role, Some(AgentRole::Implementer));
    let reg = f.latest(&first.project.id, "agent.registered").await;
    assert_eq!(Fx::payload(&reg)["role"], json!("implementer"));
    assert_eq!(
        f.register("alice").await.agent.role,
        Some(AgentRole::Implementer)
    );
    let changed = f
        .register_v(json!({"name": "alice", "project": "demo", "role": "reviewer"}))
        .await;
    assert_eq!(changed.agent.id, first.agent.id);
    assert_eq!(f.get(&first.agent.id).await.role, Some(AgentRole::Reviewer));
    assert_eq!(f.register("bob").await.agent.role, None);
    let mut listed: Vec<(String, Option<AgentRole>)> = f
        .svc
        .list(Some(&first.project.id), false)
        .await
        .unwrap()
        .into_iter()
        .map(|a| (a.name, a.role))
        .collect();
    listed.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        listed,
        vec![
            ("alice".to_string(), Some(AgentRole::Reviewer)),
            ("bob".to_string(), None)
        ]
    );
    let cleared = f
        .register_v(json!({"name": "alice", "project": "demo", "role": null}))
        .await;
    assert_eq!(cleared.agent.role, None);
    assert_eq!(f.get(&first.agent.id).await.role, None);
}

// Ported from services.test.ts "updateDescription sets and clears the text with agent.description_changed, and the same text is a no-op"
#[tokio::test]
async fn update_description_sets_clears_and_same_is_noop() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, pid) = (&r.agent, &r.project.id);
    f.clear();
    let text = "Moves the map to a canvas.";
    let got = f
        .svc
        .update_description(&agent.id, Some(text), Some(&agent.id))
        .await
        .unwrap();
    assert_eq!(got.description.as_deref(), Some(text));
    let row = f.latest(pid, "agent.description_changed").await;
    assert_eq!(row.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(
        Fx::payload(&row),
        json!({"agentId": agent.id, "name": "alice", "to": text})
    );
    assert!(f.has_agent_changed(pid));

    f.clear();
    let same = f
        .svc
        .update_description(&agent.id, Some(text), Some(&agent.id))
        .await
        .unwrap();
    assert_eq!(same.description.as_deref(), Some(text));
    assert!(f.no_events());
    let cleared = f
        .svc
        .update_description(&agent.id, None, Some(&agent.id))
        .await
        .unwrap();
    assert_eq!(cleared.description, None);
}

// Ported from services.test.ts "updateRole sets and clears the role with agent.role_changed + agent.changed; same role is a no-op"
#[tokio::test]
async fn update_role_sets_clears_and_same_is_noop() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, pid) = (&r.agent, &r.project.id);
    let actor = f.register("orchestrator").await.agent;
    f.clear();
    let got = f
        .svc
        .update_role(&agent.id, Some(AgentRole::Planner), None)
        .await
        .unwrap();
    assert_eq!(got.role, Some(AgentRole::Planner));
    let row = f.acts(pid).await.remove(0);
    assert_eq!(
        serde_json::to_value(row.activity_type).unwrap(),
        json!("agent.role_changed")
    );
    assert_eq!(row.agent_id, None);
    assert_eq!(
        Fx::payload(&row),
        json!({"agentId": agent.id, "name": "alice", "from": null, "to": "planner"})
    );
    assert!(f.has_agent_changed(pid));

    f.clear();
    f.svc
        .update_role(&agent.id, Some(AgentRole::Planner), None)
        .await
        .unwrap();
    assert!(f.no_events());
    assert_eq!(f.acts(pid).await.remove(0).id, row.id);

    let got = f
        .svc
        .update_role(&agent.id, None, Some(&actor.id))
        .await
        .unwrap();
    assert_eq!(got.role, None);
    let row = f.acts(pid).await.remove(0);
    assert_eq!(
        serde_json::to_value(row.activity_type).unwrap(),
        json!("agent.role_changed")
    );
    assert_eq!(row.agent_id.as_deref(), Some(actor.id.as_str()));
    let p = Fx::payload(&row);
    assert_eq!((&p["from"], &p["to"]), (&json!("planner"), &json!(null)));
    assert_eq!(f.get(&agent.id).await.role, None);
    assert!(matches!(
        f.svc
            .update_role("nope", Some(AgentRole::Other), None)
            .await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "setPaused pauses and resumes (human only), emits agent.changed + task.changed, no-op on the same state"
// (the claim / create / release parts need the tasks service; the pause guard is checked with assert_agent_active)
#[tokio::test]
async fn set_paused_pauses_and_resumes_human_only() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, pid) = (&r.agent, &r.project.id);
    f.task("t1", pid, "todo", Some(&agent.id)).await;
    f.clear();
    let human = Actor::default();
    let paused = f
        .svc
        .set_paused(&agent.id, true, Some("  hold on "), &human)
        .await
        .unwrap();
    assert!(paused.paused_at.is_some());
    assert_eq!(paused.pause_reason.as_deref(), Some("hold on"));
    assert_eq!(paused.paused_by, None);
    assert!(f.has_agent_changed(pid));
    assert!(f.has_task_changed(pid, "t1", "todo"));
    let row = f.latest(pid, "agent.paused").await;
    assert_eq!(row.agent_id, None);
    assert_eq!(
        Fx::payload(&row),
        json!({"agentId": agent.id, "name": "alice", "reason": "hold on"})
    );

    f.clear();
    let again = f
        .svc
        .set_paused(&agent.id, true, Some("other"), &human)
        .await
        .unwrap();
    assert_eq!(again.pause_reason.as_deref(), Some("hold on"));
    assert!(f.no_events());

    assert!(is_err_conflict(
        f.svc
            .set_paused(&agent.id, false, None, &Actor::agent(&agent.id))
            .await
    ));
    let mcp = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    assert!(is_err_conflict(
        f.svc.set_paused(&agent.id, false, None, &mcp).await
    ));
    let err = f.svc.assert_agent_active(&agent.id).await.unwrap_err();
    assert!(err.to_string().contains("is paused: hold on"), "{err}");

    let resumed = f
        .svc
        .set_paused(&agent.id, false, None, &human)
        .await
        .unwrap();
    assert_eq!(
        (resumed.paused_at, resumed.pause_reason, resumed.paused_by),
        (None, None, None)
    );
    let row = f.latest(pid, "agent.unpaused").await;
    assert_eq!(
        Fx::payload(&row),
        json!({"agentId": agent.id, "name": "alice", "pausedSince": paused.paused_at})
    );
    f.svc.assert_agent_active(&agent.id).await.unwrap();
    assert!(matches!(
        f.svc.set_paused("nope", true, None, &human).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "requestStop / cancelStop / ackStop; the request survives re-register; register reports the flags"
#[tokio::test]
async fn request_stop_cancel_stop_ack_stop() {
    let f = fx().await;
    let r = f.register("alice").await;
    let (agent, pid) = (&r.agent, &r.project.id);
    let human = Actor::default();
    let first = f
        .svc
        .request_stop(&agent.id, Some("wrap up"), &human)
        .await
        .unwrap();
    assert!(first.stop_requested_at.is_some());
    assert_eq!(first.stop_reason.as_deref(), Some("wrap up"));
    let again = f
        .svc
        .request_stop(&agent.id, Some("again"), &human)
        .await
        .unwrap();
    assert_eq!(again.stop_requested_at, first.stop_requested_at);
    assert_eq!(again.stop_reason.as_deref(), Some("wrap up"));
    assert!(is_err_conflict(
        f.svc
            .request_stop(&agent.id, None, &Actor::agent(&agent.id))
            .await
    ));
    let err = f.svc.assert_agent_active(&agent.id).await.unwrap_err();
    assert!(
        err.to_string().contains("has a stop request: wrap up"),
        "{err}"
    );
    assert_eq!(
        f.register("alice").await.agent.stop_requested_at,
        first.stop_requested_at
    );

    f.clear();
    let acked = f
        .svc
        .ack_stop(&agent.id, &["t1".to_string()])
        .await
        .unwrap();
    assert_eq!(acked.stop_requested_at, None);
    assert!(f.has_agent_changed(pid));
    let row = f.latest(pid, "agent.stop_acknowledged").await;
    assert_eq!(row.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(
        Fx::payload(&row),
        json!({"agentId": agent.id, "name": "alice", "releasedTaskIds": ["t1"]})
    );
    f.clear();
    f.svc.ack_stop(&agent.id, &[]).await.unwrap();
    assert!(f.no_events());

    f.svc.request_stop(&agent.id, None, &human).await.unwrap();
    assert_eq!(
        f.svc
            .cancel_stop(&agent.id, &human)
            .await
            .unwrap()
            .stop_requested_at,
        None
    );
    assert_eq!(f.types(pid).await[0], "agent.stop_cancelled");
    let mcp = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    assert!(is_err_conflict(f.svc.cancel_stop(&agent.id, &mcp).await));
    assert_eq!(
        f.svc.control_of(&f.svc.must_get(&agent.id).await.unwrap()),
        AgentControl {
            paused: false,
            pause_reason: None,
            paused_by: None,
            paused_at: None,
            stop_requested: false,
            stop_reason: None,
            stop_requested_at: None,
        }
    );
}

// Ported from services.test.ts "register reuses an agent with the same name+project and bumps lastSeenAt"
// (the claimableTasks part belongs to the tasks service; Date is not fakeable, so a short sleep orders the times)
#[tokio::test]
async fn register_reuses_agent_and_bumps_last_seen() {
    let f = fx().await;
    let first = f.register("alice").await;
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    let second = f.register("alice").await;
    assert_eq!(second.agent.id, first.agent.id);
    assert!(second.agent.last_seen_at > first.agent.last_seen_at);
    assert_eq!(second.agent.registered_at, first.agent.registered_at);
    assert_eq!(
        f.svc
            .list(Some(&first.project.id), false)
            .await
            .unwrap()
            .len(),
        1
    );
}

// Ported from services.test.ts "register returns protocolVersion and status current when client matches"
#[tokio::test]
async fn register_protocol_current() {
    let f = fx().await;
    let v = i64::from(crate::PROTOCOL_VERSION);
    let r = f
        .register_v(json!({"name": "alice", "project": "demo", "protocolVersion": v}))
        .await;
    assert_eq!(r.protocol_version, v);
    assert_eq!(r.protocol_status, ProtocolStatus::Current);
    let act = f.latest(&r.project.id, "agent.registered").await;
    assert_eq!(
        Fx::payload(&act),
        json!({"name": "alice", "clientProtocol": v, "protocolStatus": "current", "parentAgentId": null})
    );
}

// Ported from services.test.ts "register without protocolVersion -> outdated, activity payload {name, clientProtocol:null, protocolStatus:outdated}"
#[tokio::test]
async fn register_without_protocol_is_outdated() {
    let f = fx().await;
    let r = f.register("alice").await;
    assert_eq!(r.protocol_status, ProtocolStatus::Outdated);
    let act = f.latest(&r.project.id, "agent.registered").await;
    assert_eq!(
        Fx::payload(&act),
        json!({"name": "alice", "clientProtocol": null, "protocolStatus": "outdated", "parentAgentId": null})
    );
}

// Ported from services.test.ts "register with higher protocolVersion -> newer"
#[tokio::test]
async fn register_with_higher_protocol_is_newer() {
    let f = fx().await;
    let v = i64::from(crate::PROTOCOL_VERSION);
    let r = f
        .register_v(json!({"name": "alice", "project": "demo", "protocolVersion": v + 1}))
        .await;
    assert_eq!(r.protocol_status, ProtocolStatus::Newer);
    assert_eq!(r.protocol_version, v);
}

// Ported from services.test.ts "touch throttles agent.changed events to one per 10s"
// (Date cannot be faked: only the throttled half, right after register, and the lastSeenAt bump are checked)
#[tokio::test]
async fn touch_throttles_agent_changed_events() {
    let f = fx().await;
    let r = f.register("alice").await;
    f.clear();
    f.svc.touch(&r.agent.id).await.unwrap();
    f.svc.touch(&r.agent.id).await.unwrap();
    assert!(
        f.no_events(),
        "register just emitted: touches within 10s stay silent"
    );
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    let t = f.svc.touch(&r.agent.id).await.unwrap().unwrap();
    assert!(t.last_seen_at > r.agent.last_seen_at);
    assert_eq!(f.get(&r.agent.id).await.last_seen_at, t.last_seen_at);
}

// ---------------------------------------------------------------------------
// stale agents
// ---------------------------------------------------------------------------

struct Stale {
    a: Agent,
    project: String,
}

/// alice holds an in_progress, a blocked and a done task; bob only exists.
async fn stale_setup(f: &Fx) -> Stale {
    let a = f.register("alice").await;
    f.register("bob").await;
    let pid = a.project.id.clone();
    f.task("t1", &pid, "in_progress", Some(&a.agent.id)).await;
    f.task("t2", &pid, "blocked", Some(&a.agent.id)).await;
    f.task("done", &pid, "done", Some(&a.agent.id)).await;
    f.clear();
    Stale {
        a: a.agent,
        project: pid,
    }
}

// Ported from services.test.ts "sweepStale marks agents past the threshold stale once and records agent.stale + task.orphaned"
#[tokio::test]
async fn sweep_stale_marks_once_and_records_orphaned() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    f.last_seen(&s.a.id, 16.0).await;
    let now = now_ms();
    let mut r = f.svc.sweep_stale(Some(15 * MIN), Some(now)).await.unwrap();
    r.task_ids.sort();
    assert_eq!(r.agent_ids, vec![s.a.id.clone()]);
    assert_eq!(r.task_ids, vec!["t1".to_string(), "t2".to_string()]);
    assert_eq!(f.get(&s.a.id).await.stale_at, Some(iso_of_ms(now)));

    let stale = f.latest(&s.project, "agent.stale").await;
    assert_eq!(stale.agent_id.as_deref(), Some(s.a.id.as_str()));
    assert_eq!(stale.agent_name.as_deref(), Some("alice"));
    assert_eq!(stale.task_id, None);
    let p = Fx::payload(&stale);
    assert_eq!(
        (&p["name"], &p["orphanedTaskCount"]),
        (&json!("alice"), &json!(2))
    );
    let mut orphaned: Vec<String> = f
        .acts(&s.project)
        .await
        .into_iter()
        .filter(|x| serde_json::to_value(x.activity_type).unwrap() == json!("task.orphaned"))
        .map(|x| x.task_id.unwrap())
        .collect();
    orphaned.sort();
    assert_eq!(orphaned, vec!["t1", "t2"]);
    let o = f.latest(&s.project, "task.orphaned").await;
    assert_eq!(o.agent_id.as_deref(), Some(s.a.id.as_str()));
    assert_eq!(Fx::payload(&o)["agentName"], json!("alice"));

    // Idempotent: a second sweep finds nothing new.
    let before = f.types(&s.project).await;
    f.clear();
    assert_eq!(
        f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap(),
        SweepResult::default()
    );
    assert_eq!(f.types(&s.project).await, before);
    assert!(f.no_events());
}

// Ported from services.test.ts "sweepStale skips fresh agents, already-stale agents and done tasks; no-op emits nothing"
#[tokio::test]
async fn sweep_stale_skips_fresh_stale_and_done() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    assert_eq!(
        f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap(),
        SweepResult::default()
    );
    assert!(f.no_events());
    f.last_seen(&s.a.id, 16.0).await;
    let r = f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap();
    assert!(!r.task_ids.contains(&"done".to_string()));
    assert!(
        f.activity
            .list_for_task("done", 10, None)
            .await
            .unwrap()
            .iter()
            .all(|x| serde_json::to_value(x.activity_type).unwrap() != json!("task.orphaned"))
    );
    assert_eq!(
        f.svc.sweep_stale(Some(0), None).await.unwrap(),
        SweepResult::default()
    );
    let stale = f
        .types(&s.project)
        .await
        .iter()
        .filter(|t| *t == "agent.stale")
        .count();
    assert_eq!(stale, 1);
}

// Ported from services.test.ts "sweepStale emits agent.changed and task.changed after commit, without touching tasks"
#[tokio::test]
async fn sweep_stale_emits_events_without_touching_tasks() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    let task_row = async || -> (String, String, Option<String>) {
        awm_db::query_as("SELECT status, updated_at, assigned_agent_id FROM tasks WHERE id = 't1'")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap()
    };
    let before = task_row().await;
    f.last_seen(&s.a.id, 16.0).await;
    f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap();
    assert!(f.has_agent_changed(&s.project));
    assert!(f.has_task_changed(&s.project, "t1", "in_progress"));
    assert!(f.has_task_changed(&s.project, "t2", "blocked"));
    assert_eq!(task_row().await, before);
}

// Ported from services.test.ts "touch on a stale agent clears staleAt, records agent.resumed and emits task.changed for its open tasks"
#[tokio::test]
async fn touch_on_stale_agent_resumes_it() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    f.last_seen(&s.a.id, 16.0).await;
    f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap();
    let stale_since = f.get(&s.a.id).await.stale_at;
    f.clear();
    let agent = f.svc.touch(&s.a.id).await.unwrap().unwrap();
    assert_eq!(agent.stale_at, None);
    assert!(
        now_ms()
            - DateTime::parse_from_rfc3339(&agent.last_seen_at)
                .unwrap()
                .timestamp_millis()
            < 5000
    );
    let row = f.acts(&s.project).await.remove(0);
    assert_eq!(
        serde_json::to_value(row.activity_type).unwrap(),
        json!("agent.resumed")
    );
    assert_eq!(row.agent_id.as_deref(), Some(s.a.id.as_str()));
    assert_eq!(
        Fx::payload(&row),
        json!({"name": "alice", "staleSince": stale_since})
    );
    assert!(f.has_agent_changed(&s.project));
    assert!(f.has_task_changed(&s.project, "t1", "in_progress"));
    assert!(f.has_task_changed(&s.project, "t2", "blocked"));
}

// Ported from services.test.ts "touch on a non-stale agent records no activity; unknown ids return null"
#[tokio::test]
async fn touch_on_live_agent_records_nothing_and_unknown_is_null() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    let before = f.types(&s.project).await;
    assert_eq!(f.svc.touch(&s.a.id).await.unwrap().unwrap().stale_at, None);
    assert_eq!(f.types(&s.project).await, before);
    assert!(f.svc.touch("ghost").await.unwrap().is_none());
    assert!(matches!(
        f.svc.heartbeat("ghost").await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "register clears staleAt of an existing agent and emits task.changed for its tasks"
#[tokio::test]
async fn register_clears_stale_and_emits_task_changed() {
    let f = fx().await;
    let s = stale_setup(&f).await;
    f.last_seen(&s.a.id, 16.0).await;
    f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap();
    f.clear();
    let r = f.register("alice").await;
    assert_eq!(r.agent.stale_at, None);
    assert!(f.has_task_changed(&s.project, "t1", "in_progress"));
    assert_eq!(f.types(&s.project).await[0], "agent.registered");
}

// ---------------------------------------------------------------------------
// stale threshold config
// ---------------------------------------------------------------------------

// Ported from services.test.ts "staleAfterMs drives the default sweep and the claim rule consistently"
// (the claim half needs the tasks service; `is_stale` is the shared rule)
#[tokio::test]
async fn stale_after_ms_drives_default_sweep_and_rule() {
    let f = fx_with(AgentsConfig::with_stale_after_ms(5 * MIN)).await;
    assert_eq!(f.svc.stale_after_ms(), 5 * MIN);
    let a = f.register("alice").await.agent;
    f.register("bob").await;
    f.task("t", &a.project_id, "in_progress", Some(&a.id)).await;
    f.last_seen(&a.id, 6.0).await;
    let aged = f.get(&a.id).await;
    assert!(f.svc.is_stale(&aged, now_ms()));
    assert_eq!(
        f.svc.sweep_stale(None, None).await.unwrap().agent_ids,
        vec![a.id]
    );
}

// Ported from services.test.ts "staleAfterMs 0 turns time-based staleness off"
#[tokio::test]
async fn stale_after_ms_zero_turns_staleness_off() {
    let f = fx_with(AgentsConfig::with_stale_after_ms(0)).await;
    let a = f.register("alice").await.agent;
    f.register("bob").await;
    f.task("t", &a.project_id, "in_progress", Some(&a.id)).await;
    f.last_seen(&a.id, 600.0).await;
    assert_eq!(
        f.svc.sweep_stale(None, None).await.unwrap(),
        SweepResult::default()
    );
    assert!(!f.svc.is_stale(&f.get(&a.id).await, now_ms()));
}

// ---------------------------------------------------------------------------
// agent cleanup (agent-cleanup.test.ts)
// ---------------------------------------------------------------------------

// Ported from agent-cleanup.test.ts "removes only agents of enabled projects past idleMinutes, once, with agent.removed {reason: idle}"
#[tokio::test]
async fn sweep_removed_only_enabled_projects_past_idle() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    let b = f.register("bob").await.agent;
    let other = f.register_in("carol", "other").await.agent;
    f.update_project(
        &other.project_id,
        json!({"agentCleanup": {"enabled": false}}),
    )
    .await;
    f.enable(&a.project_id, json!({"idleMinutes": 30})).await;
    f.last_seen(&a.id, 31.0).await;
    f.last_seen(&b.id, 29.0).await;
    f.last_seen(&other.id, 600.0).await;
    let seen_at = f.get(&a.id).await.last_seen_at;
    f.clear();

    let now = now_ms();
    assert_eq!(
        f.svc.sweep_removed(Some(now)).await.unwrap().agent_ids,
        vec![a.id.clone()]
    );
    assert_eq!(f.get(&a.id).await.removed_at, Some(iso_of_ms(now)));
    assert_eq!(f.get(&b.id).await.removed_at, None);
    assert_eq!(f.get(&other.id).await.removed_at, None);
    let row = f.latest(&a.project_id, "agent.removed").await;
    assert_eq!(row.agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(row.agent_name.as_deref(), Some("alice"));
    assert_eq!(row.task_id, None);
    assert_eq!(
        Fx::payload(&row),
        json!({"name": "alice", "reason": "idle", "lastSeenAt": seen_at, "idleMinutes": 30})
    );
    assert!(f.has_agent_changed(&a.project_id));
    assert!(
        !f.types(&other.project_id)
            .await
            .contains(&"agent.removed".to_string())
    );

    // Idempotent: nothing new to remove -> no writes, no events.
    let before = f.types(&a.project_id).await;
    f.clear();
    assert!(
        f.svc
            .sweep_removed(None)
            .await
            .unwrap()
            .agent_ids
            .is_empty()
    );
    assert_eq!(f.types(&a.project_id).await, before);
    assert!(f.no_events());
}

#[tokio::test]
async fn sweep_removed_keeps_an_idle_agent_until_its_unfinished_task_is_gone() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    let b = f.register("bob").await.agent;
    f.enable(&a.project_id, json!({})).await;
    f.task("open", &a.project_id, "in_progress", Some(&a.id))
        .await;
    f.task("review", &a.project_id, "in_review", Some(&b.id))
        .await;
    f.last_seen(&a.id, 600.0).await;
    f.last_seen(&b.id, 600.0).await;
    assert_eq!(
        f.svc.sweep_removed(None).await.unwrap().agent_ids,
        vec![b.id.clone()]
    );
    assert_eq!(
        f.svc.sweep_stale(None, None).await.unwrap().task_ids,
        vec!["open"]
    );
    f.sql("UPDATE tasks SET assigned_agent_id = NULL WHERE id = 'open'")
        .await;
    assert_eq!(
        f.svc.sweep_removed(None).await.unwrap().agent_ids,
        vec![a.id.clone()]
    );
}

// Ported from agent-cleanup.test.ts "does nothing while no project has cleanup enabled"
#[tokio::test]
async fn sweep_removed_does_nothing_while_disabled() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    f.update_project(&a.project_id, json!({"agentCleanup": {"enabled": false}}))
        .await;
    f.last_seen(&a.id, 10_000.0).await;
    f.clear();
    assert!(
        f.svc
            .sweep_removed(None)
            .await
            .unwrap()
            .agent_ids
            .is_empty()
    );
    assert_eq!(f.get(&a.id).await.removed_at, None);
    assert!(f.no_events());
}

// Ported from agent-cleanup.test.ts "list hides removed agents unless includeRemoved; liveAgents and the overview leave them out"
// (the overview is another service)
#[tokio::test]
async fn list_hides_removed_agents_unless_included() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    let b = f.register("bob").await.agent;
    f.enable(&a.project_id, json!({"idleMinutes": 1})).await;
    f.last_seen(&a.id, 1.5).await; // still within the live window (2 min), but past idleMinutes
    f.svc.sweep_removed(None).await.unwrap();

    let ids = |v: Vec<Agent>| v.into_iter().map(|x| x.id).collect::<Vec<_>>();
    assert_eq!(
        ids(f.svc.list(Some(&a.project_id), false).await.unwrap()),
        vec![b.id.clone()]
    );
    assert_eq!(
        ids(f.svc.list(None, false).await.unwrap()),
        vec![b.id.clone()]
    );
    let mut all = ids(f.svc.list(Some(&a.project_id), true).await.unwrap());
    all.sort();
    let mut want = vec![a.id.clone(), b.id.clone()];
    want.sort();
    assert_eq!(all, want);
    assert_eq!(f.svc.list(None, true).await.unwrap().len(), 2);

    // Relatives only: alice is removed and nobody in her tree is left, until bob becomes her child.
    assert_eq!(
        ids(f.svc.list_with_removed_relatives(None).await.unwrap()),
        vec![b.id.clone()]
    );
    awm_db::query("UPDATE agents SET parent_agent_id = ? WHERE id = ?")
        .bind(&a.id)
        .bind(&b.id)
        .execute(f.svc.ctx.db.pool())
        .await
        .unwrap();
    let mut tree = ids(f.svc.list_with_removed_relatives(None).await.unwrap());
    tree.sort();
    assert_eq!(tree, want);

    // bob's register result lists live agents; removed alice is not among them (no restore: bob called, not alice).
    assert!(f.register("bob").await.live_agents.is_empty());
    assert!(f.get(&a.id).await.removed_at.is_some());
}

async fn removed_alice(f: &Fx) -> (Agent, String) {
    let a = f.register("alice").await.agent;
    f.enable(&a.project_id, json!({})).await;
    f.last_seen(&a.id, 31.0).await;
    f.svc.sweep_removed(None).await.unwrap();
    let removed_at = f.get(&a.id).await.removed_at.expect("removed");
    f.clear();
    (a, removed_at)
}

// Ported from agent-cleanup.test.ts "without open work, calls and the heartbeat keep it removed (lastSeenAt bumped, no activity)"
#[tokio::test]
async fn removed_agent_without_work_stays_removed() {
    let f = fx().await;
    let (a, _) = removed_alice(&f).await;
    f.task("free", &a.project_id, "todo", None).await;
    let touched = f.svc.touch(&a.id).await.unwrap().unwrap();
    assert!(touched.removed_at.is_some());
    assert!(
        now_ms()
            - DateTime::parse_from_rfc3339(&touched.last_seen_at)
                .unwrap()
                .timestamp_millis()
            < 5000
    );
    let hb = f.svc.heartbeat(&a.id).await.unwrap();
    assert!(hb.removed_at.is_some());
    assert!(
        !f.types(&a.project_id)
            .await
            .contains(&"agent.restored".to_string())
    );
    assert!(
        f.svc
            .sweep_removed(None)
            .await
            .unwrap()
            .agent_ids
            .is_empty()
    );
}

// Ported from agent-cleanup.test.ts "an idle-removed agent that still holds an open task is restored by its next call or heartbeat"
// The sweep no longer removes a task holder (AWM-653), so the task is given after the removal.
#[tokio::test]
async fn removed_agent_with_open_task_is_restored_by_heartbeat() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    f.enable(&a.project_id, json!({})).await;
    f.last_seen(&a.id, 31.0).await;
    f.svc.sweep_removed(None).await.unwrap();
    f.task("t", &a.project_id, "in_progress", Some(&a.id)).await;
    let removed_at = f.get(&a.id).await.removed_at;
    assert!(removed_at.is_some());
    f.clear();

    let back = f.svc.heartbeat(&a.id).await.unwrap();
    assert_eq!(back.removed_at, None);
    let row = f.acts(&a.project_id).await.remove(0);
    assert_eq!(
        serde_json::to_value(row.activity_type).unwrap(),
        json!("agent.restored")
    );
    assert_eq!(row.agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(
        Fx::payload(&row),
        json!({"name": "alice", "removedSince": removed_at})
    );
    assert!(f.has_agent_changed(&a.project_id));
    let listed: Vec<String> = f
        .svc
        .list(Some(&a.project_id), false)
        .await
        .unwrap()
        .into_iter()
        .map(|x| x.id)
        .collect();
    assert_eq!(listed, vec![a.id.clone()]);

    // A second touch is the fast path again: no activity.
    let before = f.types(&a.project_id).await;
    f.svc.touch(&a.id).await.unwrap();
    assert_eq!(f.types(&a.project_id).await, before);
}

// Ported from agent-cleanup.test.ts "is restored in the mutation that gives it work: claim, create with agentId, assignment, reopening"
// (the tasks service is replaced by `restore_if_working` after a raw assignment)
#[tokio::test]
async fn restore_if_working_restores_only_with_open_work() {
    let f = fx().await;
    let (a, removed_at) = removed_alice(&f).await;
    // no work, and a done task is no work
    assert!(!f.restored_if_working(&a.id).await);
    f.task("old", &a.project_id, "done", Some(&a.id)).await;
    assert!(!f.restored_if_working(&a.id).await);
    assert!(!f.restored_if_working("ghost").await);
    assert!(f.get(&a.id).await.removed_at.is_some());
    // an open task
    f.task("b", &a.project_id, "todo", Some(&a.id)).await;
    assert!(f.restored_if_working(&a.id).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);
    assert_eq!(
        Fx::payload(&f.latest(&a.project_id, "agent.restored").await),
        json!({"name": "alice", "removedSince": removed_at})
    );
    // a listed agent is a no-op
    assert!(!f.restored_if_working(&a.id).await);
}

// Ported from agent-cleanup.test.ts "register restores it under the same agentId with agent.restored"
#[tokio::test]
async fn register_restores_removed_agent() {
    let f = fx().await;
    let (a, removed_at) = removed_alice(&f).await;
    let r = f.register("alice").await;
    assert_eq!(r.agent.id, a.id);
    assert_eq!(r.agent.removed_at, None);
    assert_eq!(
        Fx::payload(&f.latest(&a.project_id, "agent.restored").await),
        json!({"name": "alice", "removedSince": removed_at})
    );
    assert_eq!(
        f.types(&a.project_id).await[..2],
        ["agent.restored", "agent.registered"]
    ); // newest first
}

// Ported from agent-cleanup.test.ts "a stale and removed agent holding work records both agent.resumed and agent.restored on its next call"
#[tokio::test]
async fn stale_and_removed_agent_with_work_records_both() {
    let f = fx().await;
    let (a, _) = removed_alice(&f).await;
    f.task("held", &a.project_id, "blocked", Some(&a.id)).await;
    let ts = iso_of_ms(now_ms());
    f.sql(&format!(
        "UPDATE agents SET removed_at = '{ts}', stale_at = '{ts}' WHERE id = '{}'",
        a.id
    ))
    .await;
    f.svc.touch(&a.id).await.unwrap();
    let g = f.get(&a.id).await;
    assert_eq!((g.stale_at, g.removed_at), (None, None));
    assert_eq!(
        f.types(&a.project_id).await[..2],
        ["agent.restored", "agent.resumed"]
    );
}

// Ported from agent-cleanup.test.ts "the heartbeat of a stale and removed agent without work resumes it but keeps it removed"
#[tokio::test]
async fn stale_and_removed_agent_without_work_resumes_but_stays_removed() {
    let f = fx().await;
    let (a, _) = removed_alice(&f).await;
    f.last_seen(&a.id, 16.0).await;
    f.svc.sweep_stale(Some(15 * MIN), None).await.unwrap();
    assert!(f.get(&a.id).await.stale_at.is_some());
    f.svc.heartbeat(&a.id).await.unwrap();
    let g = f.get(&a.id).await;
    assert_eq!(g.stale_at, None);
    assert!(g.removed_at.is_some());
    assert_eq!(f.types(&a.project_id).await[0], "agent.resumed");
}

// Ported from agent-cleanup.test.ts "the agent finishing its only open task is removed; follow-up calls keep it removed until it takes work"
#[tokio::test]
async fn task_done_removes_agent_with_its_only_open_task() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    f.enable(&a.project_id, json!({})).await;
    f.task("t", &a.project_id, "done", Some(&a.id)).await;
    f.clear();
    assert!(f.removed_after_done("t", &a.project_id, Some(&a.id)).await);
    let after = f.get(&a.id).await;
    assert!(after.removed_at.is_some());
    let row = f.latest(&a.project_id, "agent.removed").await;
    assert_eq!(row.agent_id.as_deref(), Some(a.id.as_str()));
    assert_eq!(
        Fx::payload(&row),
        json!({"name": "alice", "reason": "task_done", "taskId": "t"})
    );
    assert!(f.has_agent_changed(&a.project_id));
    assert!(
        f.svc
            .list(Some(&a.project_id), false)
            .await
            .unwrap()
            .is_empty()
    );

    // The follow-up calls (touch, heartbeat) keep it removed.
    f.svc.touch(&a.id).await.unwrap();
    f.svc.heartbeat(&a.id).await.unwrap();
    assert_eq!(f.get(&a.id).await.removed_at, after.removed_at);
    assert!(
        !f.types(&a.project_id)
            .await
            .contains(&"agent.restored".to_string())
    );

    // Taking work restores it.
    f.task("next", &a.project_id, "in_progress", Some(&a.id))
        .await;
    assert!(f.restored_if_working(&a.id).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);
    assert_eq!(
        Fx::payload(&f.latest(&a.project_id, "agent.restored").await)["removedSince"],
        json!(after.removed_at)
    );
}

// Ported from agent-cleanup.test.ts "keeps the agent while it has another open task (deleted and done tasks do not count)"
#[tokio::test]
async fn task_done_keeps_agent_with_another_open_task() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    f.enable(&a.project_id, json!({})).await;
    let pid = &a.project_id;
    f.task("t", pid, "done", Some(&a.id)).await;
    f.task("other", pid, "blocked", Some(&a.id)).await;
    f.task("old", pid, "done", Some(&a.id)).await;
    assert!(!f.removed_after_done("t", pid, Some(&a.id)).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);
    assert!(!f.types(pid).await.contains(&"agent.removed".to_string()));

    // soft delete: no longer an open task
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = 'other'")
        .await;
    assert!(f.removed_after_done("t", pid, Some(&a.id)).await);
    assert!(f.get(&a.id).await.removed_at.is_some());
    // an agent that is already removed is left alone
    assert!(!f.removed_after_done("t", pid, Some(&a.id)).await);
}

// Ported from agent-cleanup.test.ts "nothing happens with onTaskDone off, with cleanup disabled, or for an unassigned task"
#[tokio::test]
async fn task_done_does_nothing_when_off_disabled_or_unassigned() {
    let f = fx().await;
    let a = f.register("alice").await.agent;
    let pid = &a.project_id;
    f.task("t", pid, "done", Some(&a.id)).await;
    f.enable(pid, json!({"onTaskDone": false})).await;
    assert!(!f.removed_after_done("t", pid, Some(&a.id)).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);

    f.update_project(
        pid,
        json!({"agentCleanup": {"enabled": false, "onTaskDone": true}}),
    )
    .await;
    assert!(!f.removed_after_done("t", pid, Some(&a.id)).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);

    f.enable(pid, json!({"onTaskDone": true})).await;
    f.task("free", pid, "done", None).await;
    assert!(!f.removed_after_done("free", pid, None).await);
    assert!(!f.removed_after_done("free", pid, Some("ghost")).await);
    assert_eq!(f.get(&a.id).await.removed_at, None);
    assert!(!f.types(pid).await.contains(&"agent.removed".to_string()));
}

#[tokio::test]
async fn registered_row_of_a_subagent_names_its_parent() {
    let f = fx().await;
    let parent = f.register("boss").await;
    let child = f.register("boss/sub-12345678").await;
    let act = f.latest(&child.project.id, "agent.registered").await;
    assert_eq!(Fx::payload(&act)["parentAgentId"], json!(parent.agent.id));
}

/// Waits until a connection of the test's PostgreSQL database is blocked by a lock.
async fn wait_for_blocked(f: &Fx) {
    for _ in 0..200 {
        let blocked: i64 = awm_db::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
        if blocked > 0 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("nothing waits for a lock");
}

#[tokio::test]
async fn pg_heartbeat_of_a_live_agent_does_not_wait_for_the_write_lock() {
    if !crate::on_pg() {
        return;
    }
    let f = fx().await;
    let live = f.register("live").await.agent;
    let stale = f.register("stale").await.agent;
    f.last_seen(&live.id, 5.0).await;
    f.last_seen(&stale.id, 60.0).await;
    f.svc.sweep_stale(Some(30 * MIN), None).await.unwrap();
    let before = f.get(&live.id).await.last_seen_at;

    let (locked_tx, locked) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let ctx = f.ctx.clone();
    let writer = tokio::spawn(async move {
        ctx.mutate(|_| {
            Box::pin(async move {
                locked_tx.send(()).unwrap();
                released.await.unwrap();
                Ok(())
            })
        })
        .await
    });
    locked.await.unwrap();

    let wait = std::time::Duration::from_secs(2);
    let seen = tokio::time::timeout(wait, f.svc.heartbeat(&live.id))
        .await
        .expect("the heartbeat waited for the write lock")
        .unwrap();
    assert!(seen.last_seen_at > before);
    assert_eq!(f.get(&live.id).await.last_seen_at, seen.last_seen_at);

    // Resuming a stale agent writes more than its row: that still takes the lock.
    let svc = f.svc.clone();
    let id = stale.id.clone();
    let resume = tokio::spawn(async move { svc.heartbeat(&id).await });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!resume.is_finished());
    release.send(()).unwrap();
    writer.await.unwrap().unwrap();
    assert_eq!(resume.await.unwrap().unwrap().stale_at, None);
}

#[tokio::test]
async fn pg_heartbeat_during_a_stale_sweep_resumes_the_agent() {
    if !crate::on_pg() {
        return;
    }
    let f = fx().await;
    let a = f.register("a").await.agent;
    f.last_seen(&a.id, 60.0).await;
    let svc = f.svc.clone();
    let id = a.id.clone();
    // The sweep's hook runs with the agent marked but not committed: the heartbeat starts there.
    let (marked_tx, mut marked) = tokio::sync::mpsc::unbounded_channel();
    let gate = Arc::new(tokio::sync::Notify::new());
    let g = gate.clone();
    f.svc.on_stale(Arc::new(move |_, _, _| {
        let (marked_tx, g) = (marked_tx.clone(), g.clone());
        Box::pin(async move {
            marked_tx.send(()).unwrap();
            g.notified().await;
            Ok(())
        })
    }));
    let sweep = tokio::spawn(async move { svc.sweep_stale(Some(30 * MIN), None).await });
    marked.recv().await.unwrap();
    let svc = f.svc.clone();
    let beat = tokio::spawn(async move { svc.heartbeat(&id).await });
    wait_for_blocked(&f).await;
    gate.notify_one();

    assert_eq!(sweep.await.unwrap().unwrap().agent_ids, [a.id.as_str()]);
    assert_eq!(beat.await.unwrap().unwrap().stale_at, None);
    assert_eq!(f.get(&a.id).await.stale_at, None);
    assert_eq!(
        f.types(&a.project_id).await[..2],
        ["agent.resumed", "agent.stale"]
    );
}

#[tokio::test]
async fn pg_sweeps_skip_an_agent_whose_heartbeat_commits_first() {
    if !crate::on_pg() {
        return;
    }
    let f = fx().await;
    let a = f.register("a").await.agent;
    f.enable(&a.project_id, json!({"idleMinutes": 30})).await;
    for removal in [false, true] {
        f.last_seen(&a.id, 60.0).await;
        let mut beat = awm_db::Conn::PgTx(f.ctx.db.pool().pg().unwrap().begin().await.unwrap());
        repo::touch_live(&mut beat, &a.id, &now())
            .await
            .unwrap()
            .unwrap();
        let svc = f.svc.clone();
        let sweep = tokio::spawn(async move {
            if removal {
                svc.sweep_removed(None).await.unwrap().agent_ids
            } else {
                let r = svc.sweep_stale(Some(30 * MIN), None).await;
                r.unwrap().agent_ids
            }
        });
        wait_for_blocked(&f).await;
        beat.commit().await.unwrap();
        assert!(sweep.await.unwrap().is_empty());
        let now = f.get(&a.id).await;
        assert_eq!((now.stale_at, now.removed_at), (None, None));
    }
}
