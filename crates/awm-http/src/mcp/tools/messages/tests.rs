//! post_message / read_messages / mark_messages_read / react through the real registry (`mcp.test.ts`).

use crate::mcp::McpCaller;
use crate::mcp::registry::registry;
use crate::mcp::wrapper::call_tool;
use awm_core::services::Services;
use awm_core::services::agents::{AgentsService, RegisterOptions};
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_b::RegisterAgentInput;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

async fn services() -> Arc<Services> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    Services::new(ServiceContext::new(db, awm_core::events::EventBus::new())).start()
}

/// (isError, structured result)
async fn call(s: &Arc<Services>, name: &str, args: Value) -> (bool, Value) {
    let r = call_tool(
        s.clone(),
        McpCaller::default(),
        registry().get(name).cloned(),
        name,
        args.as_object().cloned(),
        CancellationToken::new(),
    )
    .await;
    (
        r.is_error == Some(true),
        r.structured_content.unwrap_or(Value::Null),
    )
}

async fn register(s: &Arc<Services>, name: &str) -> (String, String) {
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": name, "project": "p"})).unwrap();
    let a = s
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent;
    (a.id, a.project_id)
}

#[tokio::test]
async fn post_read_mark_and_react_round_trip() {
    let s = services().await;
    let (a, project) = register(&s, "a").await;
    let (b, _) = register(&s, "b").await;

    let (err, posted) = call(
        &s,
        "post_message",
        json!({"projectId": project, "text": "hello", "agentId": a}),
    )
    .await;
    assert!(!err, "{posted}");
    assert_eq!(posted.as_object().unwrap().len(), 2);
    let id = posted["id"].as_str().unwrap().to_owned();
    call(
        &s,
        "post_message",
        json!({"projectId": project, "text": "psst", "agentId": a, "toAgentId": b}),
    )
    .await;

    let (_, read) = call(&s, "read_messages", json!({"agentId": b})).await;
    let texts: Vec<_> = read["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["text"].as_str().unwrap())
        .collect();
    assert_eq!(texts, ["hello", "psst"]);

    let (err, r) = call(
        &s,
        "react",
        json!({"targetKind": "message", "targetId": id, "emoji": "👍", "agentId": b}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["emoji"], "👍");
    assert_eq!(r["reactions"][0]["count"], 1);

    let (_, m) = call(&s, "mark_messages_read", json!({"agentId": b})).await;
    assert_eq!(m, json!({"marked": 0, "unread": 0}));
    let (err, _) = call(
        &s,
        "mark_messages_read",
        json!({"agentId": b, "upTo": "ghost"}),
    )
    .await;
    assert!(err);
}

#[tokio::test]
async fn bad_posts_and_reads_are_errors() {
    let s = services().await;
    let (a, project) = register(&s, "a").await;
    for args in [
        json!({"projectId": project, "text": "anon"}),
        json!({"projectId": project, "text": "x", "agentId": "ghost"}),
        json!({"projectId": project, "text": "   ", "agentId": a}),
        json!({"projectId": project, "text": "me", "agentId": a, "toAgentId": a}),
    ] {
        assert!(call(&s, "post_message", args).await.0);
    }
    let (err, _) = call(
        &s,
        "read_messages",
        json!({"agentId": a, "since": "2000-01-01T00:00:00Z", "markRead": "page"}),
    )
    .await;
    assert!(err);
}
