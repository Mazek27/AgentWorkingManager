//! get_board_review through the real registry (`mcp.test.ts`).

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

/// (isError, structured result, first text)
async fn call(s: &Arc<Services>, name: &str, args: Value) -> (bool, Value, String) {
    let r = call_tool(
        s.clone(),
        McpCaller::default(),
        registry().get(name).cloned(),
        name,
        args.as_object().cloned(),
        CancellationToken::new(),
    )
    .await;
    let text = serde_json::to_value(&r.content).unwrap()[0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    (
        r.is_error == Some(true),
        r.structured_content.unwrap_or(Value::Null),
        text,
    )
}

#[tokio::test]
async fn report_of_the_agent_project_with_kinds_filter_and_errors() {
    let s = services().await;
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": "r1", "project": "review-a"})).unwrap();
    let a = s
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent;
    let (agent, project) = (a.id, a.project_id);
    let (err, _, t) = call(
        &s,
        "create_task",
        json!({"projectId": project, "agentId": agent, "title": "Thin todo"}),
    )
    .await;
    assert!(!err, "{t}");

    let (err, r, t) = call(&s, "get_board_review", json!({"agentId": agent})).await;
    assert!(!err, "{t}");
    assert_eq!(r["report"]["project"]["id"], project);
    assert_eq!(r["report"]["total"], 1);
    assert_eq!(r["report"]["counts"]["thin_todo"], 1);
    assert_eq!(r["settings"], json!({"allowProposals": false}));

    let (_, none, _) = call(
        &s,
        "get_board_review",
        json!({"projectId": project, "agentId": agent, "kinds": ["duplicate_title"]}),
    )
    .await;
    assert_eq!(none["report"]["findings"], json!({"total": 0, "items": []}));
    assert_eq!(none["report"]["total"], 1);

    let (err, _, t) = call(&s, "get_board_review", json!({"projectId": "nope"})).await;
    assert!(err);
    assert_eq!(t, "Project not found: nope");
    let (err, _, t) = call(&s, "get_board_review", json!({})).await;
    assert!(err);
    assert_eq!(t, "Pass projectId or agentId");
    let (err, _, t) = call(
        &s,
        "get_board_review",
        json!({"agentId": agent, "kinds": []}),
    )
    .await;
    assert!(err);
    assert!(t.contains(">=1 items at kinds"), "{t}");
}
