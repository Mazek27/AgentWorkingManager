//! Ported from `http/tool-calls.test.ts` at the service level (HTTP status / body validation is the HTTP layer's).

use super::*;
use crate::events::EventBus;
use crate::services::context::Actor;
use awm_db::Db;
use awm_shared::model_a::Agent;
use awm_shared::model_b::{RegisterAgentInput, ToolCallStatus};
use std::sync::atomic::{AtomicI64, Ordering};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ToolCallsService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    clock: Arc<AtomicI64>,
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
    let clock = Arc::new(AtomicI64::new(chrono::Utc::now().timestamp_millis()));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(ToolCallsConfig {
            clock: Some(Arc::new(move || c.load(Ordering::SeqCst))),
        })
        .start();
    Fx {
        svc: services.get::<ToolCallsService>(),
        agents: services.get::<AgentsService>(),
        projects: services.get::<ProjectsService>(),
        ctx,
        events,
        clock,
    }
}

fn call(i: i64) -> ToolCallInput {
    ToolCallInput {
        tool: "Read".into(),
        summary: format!("Read file{i}.ts"),
        ms: Some(10 + i),
        status: ToolCallStatus::Ok,
        at: format!("2026-11-03T12:00:{:02}.000Z", i % 60),
        tool_use_id: None,
    }
}

fn call_id(i: i64, tool_use_id: &str, ms: Option<i64>, at: &str) -> ToolCallInput {
    ToolCallInput {
        tool: "Bash".into(),
        ms,
        at: at.into(),
        tool_use_id: Some(tool_use_id.into()),
        ..call(i)
    }
}

fn started(id: &str, at: &str) -> ToolCallStartInput {
    ToolCallStartInput {
        tool_use_id: id.into(),
        tool: "Bash".into(),
        summary: "pnpm test".into(),
        at: at.into(),
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl Fx {
    /// alice in project demo, with the trace on unless `trace` is false.
    async fn setup(&self, trace: bool) -> Agent {
        let input: RegisterAgentInput =
            serde_json::from_value(serde_json::json!({"name": "alice", "project": "demo"}))
                .unwrap();
        let agent = self
            .agents
            .register(input, Default::default())
            .await
            .unwrap()
            .agent;
        if trace {
            self.trace(&agent.project_id, true).await;
        }
        agent
    }

    async fn trace(&self, project_id: &str, on: bool) {
        self.projects
            .update(
                project_id,
                serde_json::from_value(serde_json::json!({"toolTrace": on})).unwrap(),
                &Actor::default(),
                Default::default(),
            )
            .await
            .unwrap();
    }

    async fn sql(&self, q: &str, agent_id: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(
            q.replace('?', &format!("'{agent_id}'")),
        ))
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
    }

    fn tool_call_events(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::AgentToolCalls)
            .cloned()
            .collect()
    }

    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }

    /// An ISO time `ago_ms` before the injected clock.
    fn ago(&self, ago_ms: i64) -> String {
        iso(self.now() - ago_ms)
    }
}

// Ported from tool-calls.test.ts "lists a started call, ends it by toolUseId and takes its duration from the two times"
#[tokio::test]
async fn started_call_ends_by_tool_use_id_and_takes_duration() {
    let f = fx().await;
    let agent = f.setup(true).await;
    let at = f.ago(5000);
    assert_eq!(
        f.svc.start(&agent.id, &started("u1", &at)).await.unwrap(),
        (agent.id.clone(), true)
    );
    let got = f.svc.list(&agent.id).await.unwrap();
    assert_eq!(
        got.running,
        vec![RunningToolCall {
            tool_use_id: "u1".into(),
            tool: "Bash".into(),
            summary: "pnpm test".into(),
            at: at.clone()
        }]
    );
    let end = iso(f.now() - 5000 + 2500);
    f.svc
        .add(&agent.id, &[call_id(1, "u1", None, &end)])
        .await
        .unwrap();
    let got = f.svc.list(&agent.id).await.unwrap();
    assert!(got.running.is_empty());
    assert_eq!(got.calls[0].tool_use_id.as_deref(), Some("u1"));
    assert_eq!(got.calls[0].ms, Some(2500));
}

// Ported from tool-calls.test.ts "ignores a start that arrives after its end"
#[tokio::test]
async fn start_after_its_end_is_ignored() {
    let f = fx().await;
    let agent = f.setup(true).await;
    let mut c = call(1);
    c.tool_use_id = Some("u1".into());
    f.svc.add(&agent.id, &[c]).await.unwrap();
    f.svc
        .start(&agent.id, &started("u1", &f.ago(5000)))
        .await
        .unwrap();
    assert!(f.svc.list(&agent.id).await.unwrap().running.is_empty());
}

// Ported from tool-calls.test.ts "clears them on the Stop hook, and keeps nothing with the trace off"
#[tokio::test]
async fn clear_running_and_trace_off_keeps_nothing() {
    let f = fx().await;
    let agent = f.setup(true).await;
    let at = f.ago(5000);
    f.svc.start(&agent.id, &started("u1", &at)).await.unwrap();
    f.svc.clear_running(&agent.id).await.unwrap();
    assert!(f.svc.list(&agent.id).await.unwrap().running.is_empty());

    f.trace(&agent.project_id, false).await;
    let off = f.svc.start(&agent.id, &started("u2", &at)).await.unwrap();
    assert_eq!(off, (agent.id.clone(), false));
    assert!(f.svc.list(&agent.id).await.unwrap().running.is_empty());
}

// Ported from tool-calls.test.ts "is off by default: the project, the register result and batches"
// (the register result's toolTrace field is the register tail's)
#[tokio::test]
async fn off_by_default_keeps_nothing_and_emits_nothing() {
    let f = fx().await;
    let agent = f.setup(false).await;
    let project = f.projects.must_get(&agent.project_id).await.unwrap();
    assert_ne!(project.tool_trace, Some(true));
    let res = f.svc.add(&agent.id, &[call(1)]).await.unwrap();
    assert!(!res.result.enabled);
    assert_eq!(res.accepted, 0);
    assert!(res.result.calls.is_empty());
    assert!(f.tool_call_events().is_empty());
    assert_eq!(f.svc.size(), 0);
}

// Ported from tool-calls.test.ts "PATCH /api/projects/:id {toolTrace} turns it on and register_agent reports it"
#[tokio::test]
async fn project_update_tool_trace_turns_it_on() {
    let f = fx().await;
    let agent = f.setup(false).await;
    f.trace(&agent.project_id, true).await;
    assert_eq!(
        f.projects
            .must_get(&agent.project_id)
            .await
            .unwrap()
            .tool_trace,
        Some(true)
    );
    assert!(f.svc.list(&agent.id).await.unwrap().enabled);
}

// Ported from tool-calls.test.ts "keeps the last 50 calls newest first, strips unknown fields, cuts the summary and emits agent.tool_calls"
// (unknown fields and the 120-char summary cut are input validation of the HTTP layer)
#[tokio::test]
async fn keeps_last_50_newest_first_and_emits() {
    let f = fx().await;
    let agent = f.setup(true).await;
    let first: Vec<ToolCallInput> = (0..40).map(call).collect();
    f.svc.add(&agent.id, &first).await.unwrap();
    let second: Vec<ToolCallInput> = (40..60).map(call).collect();
    let posted = f.svc.add(&agent.id, &second).await.unwrap();
    assert_eq!(posted.accepted, 20);
    let got = f.svc.list(&agent.id).await.unwrap();
    assert!(got.enabled);
    assert_eq!(got.calls.len(), TOOL_CALLS_PER_AGENT);
    assert_eq!(got.calls[0].summary, "Read file59.ts");
    assert_eq!(got.calls[49].summary, "Read file10.ts");
    let want = ServerEvent {
        agent_id: Some(agent.id.clone()),
        ..ServerEvent::new(ServerEventType::AgentToolCalls, &agent.project_id)
    };
    assert_eq!(f.tool_call_events(), vec![want.clone(), want]);
}

// Ported from tool-calls.test.ts "rejects an invalid batch (400) and an unknown agent (404)"
// (only the unknown-agent half is a service rule)
#[tokio::test]
async fn unknown_agent_is_not_found() {
    let f = fx().await;
    f.setup(true).await;
    assert!(matches!(
        f.svc.add("nope", &[call(1)]).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.list("nope").await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.start("nope", &started("u", &f.ago(0))).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.clear_running("nope").await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from tool-calls.test.ts "drops the buffer when the trace is switched off"
#[tokio::test]
async fn drops_buffer_when_trace_switched_off() {
    let f = fx().await;
    let agent = f.setup(true).await;
    f.svc.add(&agent.id, &[call(1)]).await.unwrap();
    assert_eq!(f.svc.size(), 1);
    f.trace(&agent.project_id, false).await;
    let got = f.svc.list(&agent.id).await.unwrap();
    assert_eq!(
        got,
        ToolCallsResult {
            agent_id: agent.id.clone(),
            enabled: false,
            calls: vec![],
            running: vec![]
        }
    );
    assert_eq!(f.svc.size(), 0);
}

// Service rule of tool-calls.ts (no Node test): a removed agent keeps nothing, drop_agent frees its buffer.
#[tokio::test]
async fn removed_agent_keeps_nothing_and_drop_agent_frees_buffer() {
    let f = fx().await;
    let agent = f.setup(true).await;
    f.svc.add(&agent.id, &[call(1)]).await.unwrap();
    f.svc.drop_agent(&agent.id);
    assert_eq!(f.svc.size(), 0);
    f.svc.add(&agent.id, &[call(2)]).await.unwrap();
    f.sql("UPDATE agents SET removed_at = 't' WHERE id = ?", &agent.id)
        .await;
    let res = f.svc.add(&agent.id, &[call(3)]).await.unwrap();
    assert_eq!((res.accepted, res.result.calls.len()), (0, 0));
    assert!(f.svc.list(&agent.id).await.unwrap().calls.is_empty());
    assert_eq!(f.svc.size(), 0);
    assert!(
        f.svc
            .start(&agent.id, &started("u", &f.ago(0)))
            .await
            .unwrap()
            .1
    );
    assert_eq!(f.svc.size(), 0);
}

// Service rule of tool-calls.ts (no Node test): a running call expires after an hour and a stale agent shows none.
#[tokio::test]
async fn running_expires_with_the_injected_clock_and_hides_for_stale_agent() {
    let f = fx().await;
    let agent = f.setup(true).await;
    f.svc
        .start(&agent.id, &started("u1", &f.ago(0)))
        .await
        .unwrap();
    assert_eq!(f.svc.list(&agent.id).await.unwrap().running.len(), 1);
    f.clock.fetch_add(RUNNING_MAX_MS - 1, Ordering::SeqCst);
    assert_eq!(f.svc.list(&agent.id).await.unwrap().running.len(), 1);
    f.clock.fetch_add(2, Ordering::SeqCst);
    assert!(f.svc.list(&agent.id).await.unwrap().running.is_empty());

    f.clock
        .store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
    f.svc
        .start(&agent.id, &started("u2", &f.ago(0)))
        .await
        .unwrap();
    f.sql("UPDATE agents SET stale_at = 't' WHERE id = ?", &agent.id)
        .await;
    assert!(f.svc.list(&agent.id).await.unwrap().running.is_empty());
}
