//! Ported from `services.test.ts` (`messages`: post, read, kind filter, paging, markRead, retention, backlog),
//! `users.test.ts` (a user's message) and `agent-cleanup.test.ts` (touch of the sender).
//! The `registered unreadMessages` cases go through [`MessagesService::register_tail_part`] (the orchestrator wires it
//! into the register tail); `inboxBacklogMinutes` parsing is covered by the agents tests.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsConfig, RegisterOptions};
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::UserRole;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<MessagesService>,
    agents: Arc<AgentsService>,
    activity: Arc<ActivityService>,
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
        svc: services.get::<MessagesService>(),
        agents: services.get::<AgentsService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    }
}

struct Setup {
    project: String,
    alice: String,
    bob: String,
    carol: String,
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn int(&self, q: &str) -> i64 {
        awm_db::query_scalar::<_, i64>(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    /// `(agent, project)` ids.
    async fn register(&self, name: &str, project: &str) -> (String, String) {
        let r = self
            .agents
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent.id, r.project.id)
    }

    async fn setup(&self) -> Setup {
        let (alice, project) = self.register("alice", "demo").await;
        let (bob, _) = self.register("bob", "demo").await;
        let (carol, _) = self.register("carol", "demo").await;
        self.events.lock().unwrap().clear();
        Setup {
            project,
            alice,
            bob,
            carol,
        }
    }

    async fn try_post(
        &self,
        project: &str,
        text: &str,
        from: Option<&str>,
        to: Option<&str>,
    ) -> Result<Message, AwmError> {
        let mut v = json!({"projectId": project, "text": text});
        if let Some(f) = from {
            v["agentId"] = json!(f);
        }
        if let Some(t) = to {
            v["toAgentId"] = json!(t);
        }
        self.svc
            .post(
                serde_json::from_value(v).unwrap(),
                &Actor::default(),
                PostOptions::default(),
            )
            .await
    }

    async fn post(
        &self,
        project: &str,
        text: &str,
        from: Option<&str>,
        to: Option<&str>,
    ) -> Message {
        self.try_post(project, text, from, to).await.unwrap()
    }

    async fn read_v(&self, v: Value) -> Result<ReadMessagesResult, AwmError> {
        self.svc.read(serde_json::from_value(v).unwrap()).await
    }

    async fn read(&self, agent: &str) -> ReadMessagesResult {
        self.read_v(json!({"agentId": agent})).await.unwrap()
    }

    async fn mark(&self, v: Value) -> Result<MarkMessagesReadResult, AwmError> {
        self.svc.mark_read(serde_json::from_value(v).unwrap()).await
    }

    async fn unread(&self, agent: &str) -> i64 {
        self.svc.unread_count(agent).await.unwrap()
    }

    async fn post_many(&self, project: &str, from: &str, n: usize) {
        for i in 1..=n {
            self.post(project, &format!("m{i}"), Some(from), None).await;
        }
    }

    async fn age_messages(&self, minutes: i64) {
        let at = iso_of_ms(now_ms() - minutes * 60_000);
        self.sql(&format!("UPDATE messages SET created_at = '{at}'"))
            .await;
    }

    fn event_types(&self) -> Vec<ServerEventType> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.r#type)
            .collect()
    }
}

fn texts(r: &ReadMessagesResult) -> Vec<String> {
    r.messages.iter().map(|m| m.text.clone()).collect()
}

fn order(n: usize) -> Vec<String> {
    (1..=n).map(|i| format!("m{i}")).collect()
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

const SINCE_ALL: &str = "2000-01-01T00:00:00Z";

// Ported from services.test.ts "pruneAgentBroadcasts deletes old agent broadcasts in every project, keeps human, direct and recent ones"
#[tokio::test]
async fn prune_agent_broadcasts_deletes_old_broadcasts_in_every_project() {
    let f = fx().await;
    let st = f.setup().await;
    let (dave, other) = f.register("dave", "other-project").await;
    f.post(&st.project, "agent broadcast", Some(&st.alice), None)
        .await;
    f.post(&st.project, "human note", None, None).await;
    f.post(&st.project, "direct", Some(&st.alice), Some(&st.bob))
        .await;
    f.post(&other, "other broadcast", Some(&dave), None).await;
    let day = 24 * 60 * 60 * 1000;
    let prune = |days: f64, offset_days: i64| {
        let svc = f.svc.clone();
        async move {
            svc.prune_agent_broadcasts(days, Some(now_ms() + offset_days * day))
                .await
                .unwrap()
        }
    };
    assert_eq!(
        f.svc
            .prune_agent_broadcasts(1.0, None)
            .await
            .unwrap()
            .deleted,
        0
    );
    assert_eq!(prune(30.0, 10).await.deleted, 0);
    assert_eq!(prune(30.0, 40).await.deleted, 2);
    let left: Vec<String> = f
        .svc
        .list_for_project(&st.project, 50)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.text)
        .collect();
    assert!(left.contains(&"human note".to_string()) && left.contains(&"direct".to_string()));
    assert!(!left.contains(&"agent broadcast".to_string()));
    assert_eq!(f.svc.list_for_project(&other, 50).await.unwrap().len(), 0);
}

// Ported from services.test.ts "post stores a broadcast, records message.posted (truncated text) and emits message.changed + activity.added"
#[tokio::test]
async fn post_stores_a_broadcast_records_activity_and_emits_events() {
    let f = fx().await;
    let st = f.setup().await;
    let long = "x".repeat(300);
    let m = f.post(&st.project, &long, Some(&st.alice), None).await;
    assert_eq!(m.project_id, st.project);
    assert_eq!(m.from_agent_id.as_deref(), Some(st.alice.as_str()));
    assert_eq!(m.from_name.as_deref(), Some("alice"));
    assert_eq!((m.to_agent_id.clone(), m.to_name.clone()), (None, None));
    assert_eq!(m.text, long);
    let events = f.events.lock().unwrap().clone();
    assert!(events.contains(&ServerEvent::new(
        ServerEventType::MessageChanged,
        st.project.clone()
    )));
    assert!(
        events
            .iter()
            .any(|e| e.r#type == ServerEventType::ActivityAdded && e.project_id == st.project)
    );
    let act = f
        .activity
        .list_for_project(&st.project, 1, None)
        .await
        .unwrap()
        .remove(0);
    assert_eq!(
        serde_json::to_value(act.activity_type).unwrap(),
        json!("message.posted")
    );
    assert_eq!(act.agent_id.as_deref(), Some(st.alice.as_str()));
    assert_eq!(act.agent_name.as_deref(), Some("alice"));
    assert_eq!((act.task_id.clone(), act.subtask_id.clone()), (None, None));
    assert_eq!(act.payload["messageId"], json!(m.id));
    assert_eq!(act.payload["toAgentId"], Value::Null);
    assert_eq!(act.payload["toName"], Value::Null);
    let text = act.payload["text"].as_str().unwrap();
    assert_eq!(text.encode_utf16().count(), 200);
    assert!(text.ends_with('…'));
    // key order of the stored payload is part of the row
    let stored: String = awm_db::query_scalar(
        "SELECT payload::text FROM activity WHERE type = 'message.posted' LIMIT 1",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    // `jsonb` does not keep the order of object keys.
    if !crate::on_pg() {
        assert!(stored.starts_with(&format!(
            "{{\"messageId\":\"{}\",\"toAgentId\":null,\"toName\":null,\"text\":",
            m.id
        )));
    }
}

// Ported from services.test.ts "post direct message denormalizes from/to names; UI post has null sender"
#[tokio::test]
async fn post_direct_message_denormalizes_names_and_ui_post_has_null_sender() {
    let f = fx().await;
    let st = f.setup().await;
    let direct = f
        .svc
        .post(
            serde_json::from_value(
                json!({"projectId": st.project, "text": "hi bob", "toAgentId": st.bob}),
            )
            .unwrap(),
            &Actor::agent(st.alice.clone()),
            PostOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(direct.from_name.as_deref(), Some("alice"));
    assert_eq!(direct.to_agent_id.as_deref(), Some(st.bob.as_str()));
    assert_eq!(direct.to_name.as_deref(), Some("bob"));
    let ui = f.post(&st.project, "from the human", None, None).await;
    assert_eq!(
        (ui.from_agent_id.clone(), ui.from_name.clone()),
        (None, None)
    );
    let act = f
        .activity
        .list_for_project(&st.project, 1, None)
        .await
        .unwrap()
        .remove(0);
    assert_eq!(act.agent_id, None);
    let texts: Vec<String> = f
        .svc
        .list_for_project(&st.project, 50)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.text)
        .collect();
    assert_eq!(texts, s(&["from the human", "hi bob"]));
}

// Ported from services.test.ts "post rejects unknown project/agent, cross-project recipient/sender and self-message without emitting"
#[tokio::test]
async fn post_rejects_bad_input_without_emitting() {
    let f = fx().await;
    let st = f.setup().await;
    let (other, _) = f.register("dave", "other").await;
    f.events.lock().unwrap().clear();
    assert!(matches!(
        f.try_post("nope", "x", None, None).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.try_post(&st.project, "x", Some("ghost"), None).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.try_post(&st.project, "x", None, Some("ghost")).await,
        Err(AwmError::NotFound(_))
    ));
    assert_eq!(
        f.try_post(&st.project, "x", None, Some(&other)).await,
        Err(AwmError::Conflict(format!(
            "Recipient {other} belongs to another project"
        )))
    );
    assert_eq!(
        f.try_post(&st.project, "x", Some(&other), None).await,
        Err(AwmError::Conflict(format!(
            "Agent {other} belongs to another project"
        )))
    );
    assert_eq!(
        f.try_post(&st.project, "x", Some(&st.alice), Some(&st.alice))
            .await,
        Err(AwmError::Conflict("Cannot message yourself".into()))
    );
    assert!(f.events.lock().unwrap().is_empty());
    assert!(
        f.svc
            .list_for_project(&st.project, 50)
            .await
            .unwrap()
            .is_empty()
    );
}

// Ported from services.test.ts "read returns broadcasts and own direct messages, excludes own and others' direct messages, oldest first, and marks read"
#[tokio::test]
async fn read_returns_visible_messages_oldest_first_and_marks_read() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "b1", Some(&st.alice), None).await;
    f.post(&st.project, "to bob", Some(&st.alice), Some(&st.bob))
        .await;
    f.post(&st.project, "to carol", Some(&st.alice), Some(&st.carol))
        .await;
    f.post(&st.project, "own", Some(&st.bob), None).await;
    f.post(&st.project, "human", None, None).await;
    f.events.lock().unwrap().clear();
    let r = f.read(&st.bob).await;
    assert_eq!(texts(&r), s(&["b1", "to bob", "human"]));
    assert_eq!(r.skipped, 0);
    let v = serde_json::to_value(&r.messages[0]).unwrap();
    assert!(v.get("projectId").is_none());
    assert_eq!(r.messages[2].from_agent_id, None);
    assert_eq!(r.messages[2].from_name, None);
    assert!(
        f.event_types()
            .iter()
            .all(|t| *t == ServerEventType::AgentChanged)
    );
    assert_eq!(texts(&f.read(&st.alice).await), s(&["own", "human"]));
}

/// bob's inbox, oldest first: b1 (alice broadcast), d1 (alice -> bob), b2 (carol broadcast), h1 (human broadcast).
async fn fill(f: &Fx) -> Setup {
    let st = f.setup().await;
    f.post(&st.project, "b1", Some(&st.alice), None).await;
    f.post(&st.project, "d1", Some(&st.alice), Some(&st.bob))
        .await;
    f.post(&st.project, "b2", Some(&st.carol), None).await;
    f.post(&st.project, "h1", None, None).await;
    st
}

// Ported from services.test.ts "read kind filter" "direct = to the agent or from a human (unread mode); older unread broadcasts count as read"
#[tokio::test]
async fn kind_direct_is_to_the_agent_or_from_a_human() {
    let f = fx().await;
    let st = fill(&f).await;
    let r = f
        .read_v(json!({"agentId": st.bob, "kind": "direct"}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["d1", "h1"]));
    assert_eq!(f.svc.inbox(&st.bob).await.unwrap().unread, 0);
}

// Ported from services.test.ts "read kind filter" "broadcast = agent broadcasts only (unread mode)"
#[tokio::test]
async fn kind_broadcast_is_agent_broadcasts_only() {
    let f = fx().await;
    let st = fill(&f).await;
    let r = f
        .read_v(json!({"agentId": st.bob, "kind": "broadcast", "limit": 5}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["b1", "b2"]));
}

// Ported from services.test.ts "read kind filter" "filters in since mode and never touches the read cursor"
#[tokio::test]
async fn kind_filters_in_since_mode_and_never_touches_the_cursor() {
    let f = fx().await;
    let st = fill(&f).await;
    let d = f
        .read_v(json!({"agentId": st.bob, "since": SINCE_ALL, "kind": "direct"}))
        .await
        .unwrap();
    assert_eq!(texts(&d), s(&["d1", "h1"]));
    let b = f
        .read_v(json!({"agentId": st.bob, "since": SINCE_ALL, "kind": "broadcast"}))
        .await
        .unwrap();
    assert_eq!(texts(&b), s(&["b1", "b2"]));
    assert_eq!(f.unread(&st.bob).await, 4);
}

// Ported from services.test.ts "read kind filter" "a broadcast read does not mark an unread direct message read"
#[tokio::test]
async fn a_broadcast_read_does_not_mark_a_direct_message_read() {
    let f = fx().await;
    let st = fill(&f).await;
    let r = f
        .read_v(json!({"agentId": st.bob, "kind": "broadcast"}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["b1", "b2"]));
    // b1 (older than d1) is read, d1 / b2 / h1 are not
    assert_eq!(f.unread(&st.bob).await, 3);
    assert_eq!(f.svc.inbox(&st.bob).await.unwrap().unread_direct, 2);
    let r = f
        .read_v(json!({"agentId": st.bob, "kind": "broadcast"}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["b2"]));
    f.read_v(json!({"agentId": st.bob, "kind": "broadcast", "markRead": "all"}))
        .await
        .unwrap();
    assert_eq!(f.svc.inbox(&st.bob).await.unwrap().unread_direct, 2);
    assert_eq!(texts(&f.read(&st.bob).await), s(&["d1", "b2", "h1"]));
}

// Ported from services.test.ts "read kind filter" "a broadcast read marks everything when no direct message is unread"
#[tokio::test]
async fn a_broadcast_read_marks_everything_without_unread_directs() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "b1", Some(&st.alice), None).await;
    f.read_v(json!({"agentId": st.bob, "kind": "broadcast"}))
        .await
        .unwrap();
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "read kind filter" "rejects a cursor reused with another kind; a kind cursor pages on"
#[tokio::test]
async fn a_cursor_is_bound_to_its_kind() {
    let f = fx().await;
    let st = fill(&f).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "kind": "broadcast", "limit": 1}))
        .await
        .unwrap();
    assert_eq!(texts(&p1), s(&["b2"]));
    let cursor = p1.next_cursor.clone().unwrap();
    assert_eq!(
        f.read_v(json!({"agentId": st.bob, "limit": 1, "cursor": cursor}))
            .await
            .unwrap_err(),
        AwmError::InvalidInput(INVALID_CURSOR.into())
    );
    let p2 = f
        .read_v(json!({"agentId": st.bob, "kind": "broadcast", "limit": 1, "cursor": cursor}))
        .await
        .unwrap();
    assert_eq!(texts(&p2), s(&["b1"]));
}

// Ported from services.test.ts "read kind filter" "inbox reports per-kind counts and newest messages"
#[tokio::test]
async fn inbox_reports_per_kind_counts_and_newest_messages() {
    let f = fx().await;
    let st = fill(&f).await;
    let inbox = f.svc.inbox(&st.bob).await.unwrap();
    assert_eq!(
        (inbox.unread, inbox.unread_direct, inbox.unread_human),
        (4, 2, 1)
    );
    assert_eq!(inbox.latest.unwrap().text, "h1");
    assert_eq!(inbox.latest_direct.unwrap().text, "h1");
    assert_eq!(inbox.latest_broadcast.unwrap().text, "b2");
}

// Ported from services.test.ts "read twice returns nothing new; a later post is unread again"
#[tokio::test]
async fn read_twice_returns_nothing_new() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "one", Some(&st.alice), None).await;
    assert_eq!(texts(&f.read(&st.bob).await), s(&["one"]));
    let again = f.read(&st.bob).await;
    assert_eq!(
        (again.messages.len(), again.skipped, again.next_cursor),
        (0, 0, None)
    );
    f.post(&st.project, "two", Some(&st.alice), None).await;
    assert_eq!(texts(&f.read(&st.bob).await), s(&["two"]));
}

// Ported from services.test.ts "read with limit returns the newest N with skipped and a nextCursor; the cursor moves only when the walk ends"
#[tokio::test]
async fn read_with_limit_returns_the_newest_n_and_moves_the_cursor_at_the_end() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 5).await;
    let r = f
        .read_v(json!({"agentId": st.bob, "limit": 2}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["m4", "m5"]));
    assert_eq!(r.skipped, 3);
    assert!(r.next_cursor.is_some());
    // Older unread messages are still unread until the walk reaches them.
    assert_eq!(f.unread(&st.bob).await, 5);
    let c = r.next_cursor.unwrap();
    let r2 = f
        .read_v(json!({"agentId": st.bob, "limit": 2, "cursor": c}))
        .await
        .unwrap();
    assert_eq!((texts(&r2), r2.skipped), (s(&["m2", "m3"]), 1));
    let c2 = r2.next_cursor.unwrap();
    let r3 = f
        .read_v(json!({"agentId": st.bob, "limit": 2, "cursor": c2}))
        .await
        .unwrap();
    assert_eq!(
        (texts(&r3), r3.skipped, r3.next_cursor),
        (s(&["m1"]), 0, None)
    );
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "read with since returns history and does not move the cursor"
#[tokio::test]
async fn read_with_since_returns_history_and_does_not_move_the_cursor() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "old", Some(&st.alice), None).await;
    f.post(&st.project, "new", Some(&st.alice), None).await;
    f.sql("UPDATE messages SET created_at = '2026-01-01T00:00:00.000Z' WHERE text = 'old'")
        .await;
    f.sql("UPDATE messages SET created_at = '2026-01-01T01:00:00.000Z' WHERE text = 'new'")
        .await;
    let r = f
        .read_v(json!({"agentId": st.bob, "since": "2026-01-01T00:30:00Z"}))
        .await
        .unwrap();
    assert_eq!(texts(&r), s(&["new"]));
    assert_eq!(f.unread(&st.bob).await, 2);
    let all = f
        .read_v(json!({"agentId": st.bob, "since": "2025-12-31T23:00:00Z", "limit": 1}))
        .await
        .unwrap();
    assert_eq!(texts(&all), s(&["new"]));
    assert_eq!(all.skipped, 1);
}

// Ported from services.test.ts "cursor never moves backwards (interleaved reads on one agent)"
#[tokio::test]
async fn the_cursor_never_moves_backwards() {
    let f = fx().await;
    let st = f.setup().await;
    let cursor = |bob: String| {
        let f = &f;
        async move {
            f.int(&format!(
                "SELECT COALESCE((SELECT last_read_seq FROM message_cursors WHERE agent_id = '{bob}'), 0)"
            ))
            .await
        }
    };
    let mut seen = Vec::new();
    for t in ["a", "b", "c"] {
        f.post(&st.project, t, Some(&st.alice), None).await;
    }
    // Walk the unread messages one page at a time; the cursor moves when the last page is read.
    let mut next: Option<String> = None;
    loop {
        let mut v = json!({"agentId": st.bob, "limit": 1});
        if let Some(c) = &next {
            v["cursor"] = json!(c);
        }
        next = f.read_v(v).await.unwrap().next_cursor;
        if next.is_none() {
            break;
        }
    }
    seen.push(cursor(st.bob.clone()).await);
    // History reads (any since) never touch the cursor.
    let h = f
        .read_v(json!({"agentId": st.bob, "since": SINCE_ALL}))
        .await
        .unwrap();
    assert_eq!(texts(&h), s(&["a", "b", "c"]));
    seen.push(cursor(st.bob.clone()).await);
    f.post(&st.project, "d", Some(&st.alice), None).await;
    assert_eq!(texts(&f.read(&st.bob).await), s(&["d"]));
    seen.push(cursor(st.bob.clone()).await);
    let empty = f.read(&st.bob).await;
    assert_eq!(
        (empty.messages.len(), empty.skipped, empty.next_cursor),
        (0, 0, None)
    );
    seen.push(cursor(st.bob.clone()).await);
    let mut sorted = seen.clone();
    sorted.sort();
    assert_eq!(seen, sorted);
    assert!(seen[0] > 0);
    assert!(seen[2] > seen[1]);
    // A cursor already ahead (moved by another session sharing the agent row) is kept by MAX().
    f.sql(&format!(
        "UPDATE message_cursors SET last_read_seq = {} WHERE agent_id = '{}'",
        seen[3] + 100,
        st.bob
    ))
    .await;
    f.read(&st.bob).await;
    assert_eq!(cursor(st.bob.clone()).await, seen[3] + 100);
}

// Ported from services.test.ts "inbox and unreadCount match read without marking"
#[tokio::test]
async fn inbox_and_unread_count_match_read_without_marking() {
    let f = fx().await;
    let st = f.setup().await;
    let empty = InboxSummary {
        unread: 0,
        latest: None,
        unread_direct: 0,
        unread_human: 0,
        latest_direct: None,
        latest_broadcast: None,
    };
    assert_eq!(f.svc.inbox(&st.bob).await.unwrap(), empty);
    f.post(&st.project, "first", Some(&st.alice), None).await;
    let last = f
        .post(&st.project, "second", Some(&st.alice), Some(&st.bob))
        .await;
    let inbox = f.svc.inbox(&st.bob).await.unwrap();
    assert_eq!((inbox.unread, inbox.unread_direct), (2, 1));
    assert_eq!(inbox.latest, Some(last.clone()));
    assert_eq!(inbox.latest_direct, Some(last));
    assert_eq!(f.unread(&st.bob).await, 2);
    assert_eq!(f.read(&st.bob).await.messages.len(), 2);
    assert_eq!(f.svc.inbox(&st.bob).await.unwrap(), empty);
    assert!(matches!(
        f.svc.inbox("ghost").await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.read_v(json!({"agentId": "ghost"})).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.list_for_project("nope", 50).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "retention drops messages beyond maxPerProject and older than maxAgeDays, only in the posting project; seq is not reused"
#[tokio::test]
async fn retention_drops_old_and_excess_messages_only_in_the_posting_project() {
    let f = fx().await;
    let st = f.setup().await;
    let (_, other) = f.register("dave", "other").await;
    let old = iso_of_ms(now_ms() - 15 * 24 * 3_600_000);
    let recent = now();
    f.sql(&format!(
        "INSERT INTO messages (id, project_id, text, created_at) VALUES \
         ('old-1', '{p}', 'old', '{old}'), ('old-other', '{other}', 'old other', '{old}')",
        p = st.project
    ))
    .await;
    let rows: Vec<String> = (0..1005)
        .map(|i| format!("('r{i}', '{}', 'r{i}', '{recent}')", st.project))
        .collect();
    f.sql(&format!(
        "INSERT INTO messages (id, project_id, text, created_at) VALUES {}",
        rows.join(", ")
    ))
    .await;
    let seq_before = f.int("SELECT MAX(seq) FROM messages").await;
    let posted = f.post(&st.project, "newest", Some(&st.alice), None).await;
    let count = |p: String| {
        let f = &f;
        async move {
            f.int(&format!(
                "SELECT COUNT(*) FROM messages WHERE project_id = '{p}'"
            ))
            .await
        }
    };
    assert_eq!(count(st.project.clone()).await, 1000);
    assert_eq!(count(other).await, 1);
    let ids: Vec<String> = awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
        "SELECT id FROM messages WHERE project_id = '{}'",
        st.project
    )))
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    assert!(ids.contains(&posted.id));
    assert!(!ids.contains(&"old-1".to_string()));
    assert!(!ids.contains(&"r5".to_string())); // r0..r5 are the oldest beyond the newest 1000
    assert!(ids.contains(&"r6".to_string()));
    f.sql("DELETE FROM messages").await;
    f.post(&st.project, "after", Some(&st.alice), None).await;
    assert!(f.int("SELECT MAX(seq) FROM messages").await > seq_before + 1);
}

// Ported from services.test.ts "register returns unreadMessages and liveAgents (excludes self and stale agents)" (the unreadMessages part)
#[tokio::test]
async fn register_tail_part_carries_unread_messages() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "hello", Some(&st.alice), None).await;
    let carol = f
        .agents
        .register(
            serde_json::from_value(json!({"name": "dave", "project": "demo"})).unwrap(),
            RegisterOptions::default(),
        )
        .await
        .unwrap();
    let tail = f
        .svc
        .register_tail_part(&carol.agent, &carol.project)
        .await
        .unwrap();
    assert_eq!(tail.unread_messages, 1);
    let alice = f.agents.must_get(&st.alice).await.unwrap();
    assert_eq!(
        f.svc
            .register_tail_part(&alice, &carol.project)
            .await
            .unwrap()
            .unread_messages,
        0
    );
}

// Ported from services.test.ts "inbox backlog for new agents" "a new agent sees only messages within the backlog window as unread"
#[tokio::test]
async fn a_new_agent_sees_only_the_backlog_window_as_unread() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "old", Some(&st.alice), None).await;
    f.age_messages(120).await;
    f.post(&st.project, "recent", Some(&st.alice), None).await;
    let (dave, _) = f.register("dave", "demo").await;
    assert_eq!(f.unread(&dave).await, 1);
}

// Ported from services.test.ts "inbox backlog for new agents" "re-registering does not move the read cursor"
#[tokio::test]
async fn re_registering_does_not_move_the_read_cursor() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "m1", Some(&st.alice), None).await;
    let (bob, _) = f.register("bob", "demo").await;
    assert_eq!(f.unread(&bob).await, 1);
    f.age_messages(600).await;
    let (bob, _) = f.register("bob", "demo").await;
    assert_eq!(f.unread(&bob).await, 1);
}

// Ported from services.test.ts "inbox backlog for new agents" "window 0 marks every existing message read; a custom window is honoured"
#[tokio::test]
async fn window_zero_marks_every_existing_message_read() {
    let f = fx_with(AgentsConfig {
        inbox_backlog_minutes: Some(0.0),
        ..AgentsConfig::default()
    })
    .await;
    let (a, project) = f.register("a", "p").await;
    f.post(&project, "x", Some(&a), None).await;
    let (b, _) = f.register("b", "p").await;
    assert_eq!(f.unread(&b).await, 0);
}

// Ported from services.test.ts "read paging with nextCursor" "walks 250 unread messages in pages of 100 without loss; read cursor moves only on the last page"
#[tokio::test]
async fn walks_250_unread_messages_in_pages_of_100() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 250).await;
    let page = |c: Option<String>| {
        let (f, bob) = (&f, st.bob.clone());
        async move {
            let mut v = json!({"agentId": bob, "limit": 100});
            if let Some(c) = c {
                v["cursor"] = json!(c);
            }
            f.read_v(v).await.unwrap()
        }
    };
    let p1 = page(None).await;
    assert_eq!((p1.messages.len(), p1.skipped), (100, 150));
    assert!(p1.next_cursor.is_some());
    assert_eq!(f.unread(&st.bob).await, 250);
    let p2 = page(p1.next_cursor.clone()).await;
    assert_eq!((p2.messages.len(), p2.skipped), (100, 50));
    assert!(p2.next_cursor.is_some());
    assert_eq!(f.unread(&st.bob).await, 250);
    let p3 = page(p2.next_cursor.clone()).await;
    assert_eq!(
        (p3.messages.len(), p3.skipped, p3.next_cursor.clone()),
        (50, 0, None)
    );
    assert_eq!(f.unread(&st.bob).await, 0);
    let all: Vec<String> = [texts(&p3), texts(&p2), texts(&p1)].concat();
    assert_eq!(all, order(250));
    assert!(f.read(&st.bob).await.messages.is_empty());
}

// Ported from services.test.ts "read paging with nextCursor" "an abandoned walk marks nothing read: the next plain read returns the same newest page"
#[tokio::test]
async fn an_abandoned_walk_marks_nothing_read() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 250).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 100}))
        .await
        .unwrap();
    assert!(p1.next_cursor.is_some());
    let again = f
        .read_v(json!({"agentId": st.bob, "limit": 100}))
        .await
        .unwrap();
    assert_eq!(texts(&again), texts(&p1));
    assert_eq!(again.skipped, 150);
    assert_eq!(f.unread(&st.bob).await, 250);
}

// Ported from services.test.ts "read paging with nextCursor" "a message posted mid-walk is not in the walk and stays unread afterwards"
#[tokio::test]
async fn a_message_posted_mid_walk_stays_unread() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 250).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 100}))
        .await
        .unwrap();
    f.post(&st.project, "late", Some(&st.alice), None).await;
    let p2 = f
        .read_v(json!({"agentId": st.bob, "limit": 100, "cursor": p1.next_cursor}))
        .await
        .unwrap();
    let p3 = f
        .read_v(json!({"agentId": st.bob, "limit": 100, "cursor": p2.next_cursor}))
        .await
        .unwrap();
    assert_eq!(p3.next_cursor, None);
    let walked: Vec<String> = [texts(&p3), texts(&p2), texts(&p1)].concat();
    assert_eq!(walked, order(250));
    assert!(!walked.contains(&"late".to_string()));
    assert_eq!(f.unread(&st.bob).await, 1);
    assert_eq!(texts(&f.read(&st.bob).await), s(&["late"]));
}

// Ported from services.test.ts "read paging with nextCursor" "since mode pages through 250 messages without moving the read cursor"
#[tokio::test]
async fn since_mode_pages_without_moving_the_cursor() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 250).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "since": SINCE_ALL, "limit": 100}))
        .await
        .unwrap();
    assert_eq!((p1.messages.len(), p1.skipped), (100, 150));
    let p2 = f
        .read_v(
            json!({"agentId": st.bob, "since": SINCE_ALL, "limit": 100, "cursor": p1.next_cursor}),
        )
        .await
        .unwrap();
    assert_eq!((p2.messages.len(), p2.skipped), (100, 50));
    let p3 = f
        .read_v(
            json!({"agentId": st.bob, "since": SINCE_ALL, "limit": 100, "cursor": p2.next_cursor}),
        )
        .await
        .unwrap();
    assert_eq!(
        (p3.messages.len(), p3.skipped, p3.next_cursor.clone()),
        (50, 0, None)
    );
    assert_eq!([texts(&p3), texts(&p2), texts(&p1)].concat(), order(250));
    assert_eq!(f.unread(&st.bob).await, 250);
}

// Ported from services.test.ts "read paging with nextCursor" "rejects a malformed cursor and a cursor of the other mode"
#[tokio::test]
async fn rejects_a_malformed_cursor_and_a_cursor_of_the_other_mode() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 5).await;
    let bad = AwmError::InvalidInput(INVALID_CURSOR.into());
    assert_eq!(
        f.read_v(json!({"agentId": st.bob, "cursor": "garbage"}))
            .await
            .unwrap_err(),
        bad
    );
    let unread_cursor = f
        .read_v(json!({"agentId": st.bob, "limit": 2}))
        .await
        .unwrap()
        .next_cursor
        .unwrap();
    let since_cursor = f
        .read_v(json!({"agentId": st.bob, "since": SINCE_ALL, "limit": 2}))
        .await
        .unwrap()
        .next_cursor
        .unwrap();
    assert_eq!(
        f.read_v(json!({"agentId": st.bob, "since": SINCE_ALL, "cursor": unread_cursor}))
            .await
            .unwrap_err(),
        bad
    );
    assert_eq!(
        f.read_v(json!({"agentId": st.bob, "cursor": since_cursor}))
            .await
            .unwrap_err(),
        bad
    );
}

// Ported from services.test.ts "read paging with nextCursor" "markRead 'page' marks the whole backlog read on the first page and still pages through the older ones"
#[tokio::test]
async fn mark_read_page_marks_the_backlog_and_still_pages() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 250).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 100, "markRead": "page"}))
        .await
        .unwrap();
    assert_eq!((p1.messages.len(), p1.skipped), (100, 150));
    assert!(p1.next_cursor.is_some());
    assert_eq!(f.unread(&st.bob).await, 0);
    assert!(p1.next_cursor.as_ref().unwrap().len() <= 200);
    let p2 = f
        .read_v(
            json!({"agentId": st.bob, "limit": 100, "cursor": p1.next_cursor, "markRead": "page"}),
        )
        .await
        .unwrap();
    assert_eq!((p2.messages.len(), p2.skipped), (100, 50));
    let p3 = f
        .read_v(
            json!({"agentId": st.bob, "limit": 100, "cursor": p2.next_cursor, "markRead": "page"}),
        )
        .await
        .unwrap();
    assert_eq!(
        (p3.messages.len(), p3.skipped, p3.next_cursor.clone()),
        (50, 0, None)
    );
    assert_eq!([texts(&p3), texts(&p2), texts(&p1)].concat(), order(250));
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "read paging with nextCursor" "a walk started with markRead 'page' keeps paging when later pages omit markRead"
#[tokio::test]
async fn a_page_walk_keeps_paging_without_mark_read() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 30).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 10, "markRead": "page"}))
        .await
        .unwrap();
    let p2 = f
        .read_v(json!({"agentId": st.bob, "limit": 10, "cursor": p1.next_cursor}))
        .await
        .unwrap();
    let p3 = f
        .read_v(json!({"agentId": st.bob, "limit": 10, "cursor": p2.next_cursor}))
        .await
        .unwrap();
    assert_eq!([texts(&p3), texts(&p2), texts(&p1)].concat(), order(30));
    assert_eq!(p3.next_cursor, None);
}

// Ported from services.test.ts "read paging with nextCursor" "markRead 'page': an abandoned walk leaves nothing unread"
#[tokio::test]
async fn an_abandoned_page_walk_leaves_nothing_unread() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 20).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 5, "markRead": "page"}))
        .await
        .unwrap();
    assert_eq!(p1.skipped, 15);
    assert_eq!(f.unread(&st.bob).await, 0);
    let r = f.read(&st.bob).await;
    assert_eq!((r.messages.len(), r.skipped, r.next_cursor), (0, 0, None));
}

// Ported from services.test.ts "read paging with nextCursor" "markRead 'all' returns no nextCursor, counts the older ones in skipped and leaves nothing unread"
#[tokio::test]
async fn mark_read_all_returns_no_cursor_and_leaves_nothing_unread() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 20).await;
    let r = f
        .read_v(json!({"agentId": st.bob, "limit": 5, "markRead": "all"}))
        .await
        .unwrap();
    assert_eq!(texts(&r), order(20)[15..].to_vec());
    assert_eq!((r.skipped, r.next_cursor), (15, None));
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "read paging with nextCursor" "markRead '%s': a message posted mid-walk stays unread" (page, all)
#[tokio::test]
async fn a_message_posted_mid_walk_stays_unread_with_mark_read() {
    for mode in ["page", "all"] {
        let f = fx().await;
        let st = f.setup().await;
        f.post_many(&st.project, &st.alice, 20).await;
        let p1 = f
            .read_v(json!({"agentId": st.bob, "limit": 5, "markRead": mode}))
            .await
            .unwrap();
        f.post(&st.project, "late", Some(&st.alice), None).await;
        if let Some(c) = p1.next_cursor {
            let p2 = f
                .read_v(json!({"agentId": st.bob, "limit": 100, "cursor": c, "markRead": mode}))
                .await
                .unwrap();
            assert_eq!(texts(&p2), order(20)[..15].to_vec(), "{mode}");
        }
        assert_eq!(f.unread(&st.bob).await, 1, "{mode}");
        assert_eq!(texts(&f.read(&st.bob).await), s(&["late"]), "{mode}");
    }
}

// Ported from services.test.ts "read paging with nextCursor" "markRead with since is rejected"
#[tokio::test]
async fn mark_read_with_since_is_rejected() {
    let f = fx().await;
    let st = f.setup().await;
    let e = f
        .read_v(json!({"agentId": st.alice, "since": SINCE_ALL, "markRead": "page"}))
        .await
        .unwrap_err();
    assert_eq!(
        e,
        AwmError::InvalidInput("markRead applies to unread messages only (omit since)".into())
    );
}

// Ported from services.test.ts "read paging with nextCursor" "an old-style unread cursor without f still works"
#[tokio::test]
async fn an_old_style_cursor_without_f_still_works() {
    let f = fx().await;
    let st = f.setup().await;
    f.post_many(&st.project, &st.alice, 10).await;
    let p1 = f
        .read_v(json!({"agentId": st.bob, "limit": 4}))
        .await
        .unwrap();
    let decoded: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(p1.next_cursor.unwrap()).unwrap()).unwrap();
    assert!(decoded.get("f").is_none());
    // key order of the encoded cursor: m, b, t
    assert_eq!(
        decoded.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["m", "b", "t"]
    );
    let old =
        URL_SAFE_NO_PAD.encode(json!({"m": "u", "b": decoded["b"], "t": decoded["t"]}).to_string());
    let p2 = f
        .read_v(json!({"agentId": st.bob, "limit": 10, "cursor": old}))
        .await
        .unwrap();
    assert_eq!(texts(&p2), order(10)[..6].to_vec());
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "markRead" "without upTo marks everything visible read; returns marked and unread"
#[tokio::test]
async fn mark_read_without_up_to_marks_everything_visible() {
    let f = fx().await;
    let st = f.setup().await;
    f.post(&st.project, "a", Some(&st.alice), None).await;
    f.post(&st.project, "b", Some(&st.alice), None).await;
    f.post(&st.project, "own", Some(&st.bob), None).await;
    f.events.lock().unwrap().clear();
    let r = f.mark(json!({"agentId": st.bob})).await.unwrap();
    assert_eq!((r.marked, r.unread), (2, 0));
    // only the touch of the agent may emit
    assert!(
        f.event_types()
            .iter()
            .all(|t| *t == ServerEventType::AgentChanged)
    );
    let r = f.mark(json!({"agentId": st.bob})).await.unwrap();
    assert_eq!((r.marked, r.unread), (0, 0));
}

// Ported from services.test.ts "markRead" "with upTo marks up to that message; the rest stays unread"
#[tokio::test]
async fn mark_read_with_up_to_marks_up_to_that_message() {
    let f = fx().await;
    let st = f.setup().await;
    let mut ids = Vec::new();
    for t in ["a", "b", "c", "d"] {
        ids.push(f.post(&st.project, t, Some(&st.alice), None).await.id);
    }
    let r = f
        .mark(json!({"agentId": st.bob, "upTo": ids[1]}))
        .await
        .unwrap();
    assert_eq!((r.marked, r.unread), (2, 2));
    assert_eq!(texts(&f.read(&st.bob).await), s(&["c", "d"]));
}

// Ported from services.test.ts "markRead" "never moves backwards"
#[tokio::test]
async fn mark_read_never_moves_backwards() {
    let f = fx().await;
    let st = f.setup().await;
    let mut ids = Vec::new();
    for t in ["a", "b", "c"] {
        ids.push(f.post(&st.project, t, Some(&st.alice), None).await.id);
    }
    let r = f
        .mark(json!({"agentId": st.bob, "upTo": ids[2]}))
        .await
        .unwrap();
    assert_eq!((r.marked, r.unread), (3, 0));
    let r = f
        .mark(json!({"agentId": st.bob, "upTo": ids[0]}))
        .await
        .unwrap();
    assert_eq!((r.marked, r.unread), (0, 0));
    assert_eq!(f.unread(&st.bob).await, 0);
}

// Ported from services.test.ts "markRead" "rejects an unknown, invisible or other-project upTo and unknown agents"
#[tokio::test]
async fn mark_read_rejects_unknown_invisible_or_foreign_messages() {
    let f = fx().await;
    let st = f.setup().await;
    let direct = f
        .post(&st.project, "to carol", Some(&st.alice), Some(&st.carol))
        .await;
    let (dave, other) = f.register("dave", "other").await;
    let foreign = f.post(&other, "x", Some(&dave), None).await;
    for id in ["nope", &direct.id, &foreign.id] {
        assert_eq!(
            f.mark(json!({"agentId": st.bob, "upTo": id}))
                .await
                .unwrap_err(),
            AwmError::NotFound(format!("Message not found: {id}"))
        );
    }
    assert!(matches!(
        f.mark(json!({"agentId": "ghost"})).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from users.test.ts (a user's message: fromAgentId null, fromUserId and fromName of the request's user)
#[tokio::test]
async fn a_message_posted_in_a_users_request_carries_the_user() {
    let f = fx().await;
    let st = f.setup().await;
    f.sql(
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('u1', 'Ola', 'h', 'member', 't')",
    )
    .await;
    let user = RequestUser {
        id: "u1".into(),
        name: "Ola".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let svc = f.svc.clone();
    let project = st.project.clone();
    let m = run_as_user(Some(user), async move {
        svc.post(
            serde_json::from_value(json!({"projectId": project, "text": "hi"})).unwrap(),
            &Actor::default(),
            PostOptions::default(),
        )
        .await
        .unwrap()
    })
    .await;
    assert_eq!(m.from_agent_id, None);
    assert_eq!(m.from_user_id.as_deref(), Some("u1"));
    assert_eq!(m.from_name.as_deref(), Some("Ola"));
}

// Ported from messages.ts `post` option `systemName`: posts as the server (no agent, no user)
#[tokio::test]
async fn a_system_post_has_the_system_name_and_no_sender() {
    let f = fx().await;
    let st = f.setup().await;
    let m = f
        .svc
        .post(
            serde_json::from_value(json!({"projectId": st.project, "text": "deployed"})).unwrap(),
            &Actor::agent(st.alice.clone()),
            PostOptions {
                system_name: Some("AWM".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (m.from_agent_id, m.from_user_id, m.from_name),
        (None, None, Some("AWM".to_string()))
    );
}

// Ported from agent-cleanup.test.ts (posting touches the sender: a removed agent that posts is restored while it holds work)
// The agents service owns that behaviour; here only that `post` touches the sender (a stale sender comes back).
#[tokio::test]
async fn posting_touches_the_sender() {
    let f = fx().await;
    let st = f.setup().await;
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '2000-01-01T00:00:00.000Z' WHERE id = '{}'",
        st.alice
    ))
    .await;
    f.post(&st.project, "hi", Some(&st.alice), None).await;
    let a = f.agents.must_get(&st.alice).await.unwrap();
    assert!(a.last_seen_at.as_str() > "2000-01-01T00:00:00.000Z");
}

#[test]
fn truncate_counts_utf16_units() {
    assert_eq!(truncate("abc", 3), "abc");
    assert_eq!(truncate("abcd", 3), "ab…");
    // a surrogate pair is 2 units: cut before it rather than inside
    assert_eq!(truncate("a😀b", 3), "a…");
}
