//! set_sprint / list_sprints / complete_sprint through the real registry (`mcp.test.ts`).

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
    let text = r
        .content
        .first()
        .and_then(|c| c.as_text().map(|t| t.text.clone()))
        .unwrap_or_default();
    (
        r.is_error == Some(true),
        r.structured_content.unwrap_or(Value::Null),
        text,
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
async fn set_list_complete() {
    let s = services().await;
    let (a, p) = register(&s, "sp1").await;

    let (err, r, t) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "agentId": a, "name": "S1", "goal": "Ship it", "start": true,
               "startDate": "2026-01-01", "endDate": "2999-12-31"}),
    )
    .await;
    assert!(!err, "{t}");
    assert_eq!(r["state"], "active");
    assert_eq!(r["goal"], "Ship it");
    assert_eq!(r["created"], true);
    let (_, r, _) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "agentId": a, "name": "s2"}),
    )
    .await;
    assert_eq!(r["state"], "planned");
    assert_eq!(r["capacityHours"], Value::Null);
    let (_, r, t) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "name": "s2", "capacityHours": 40}),
    )
    .await;
    assert_eq!(r["capacityHours"], 40);
    assert_eq!(r["created"], false);
    assert!(t.contains("\"capacityHours\":40,"), "{t}");
    let (_, r, _) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "name": "s2", "goal": "g"}),
    )
    .await;
    assert_eq!(r["capacityHours"], 40);
    let (_, r, _) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "name": "s2", "capacityHours": null}),
    )
    .await;
    assert_eq!(r["capacityHours"], Value::Null);
    let (err, _, _) = call(
        &s,
        "set_sprint",
        json!({"projectId": p, "name": "s2", "capacityHours": 0}),
    )
    .await;
    assert!(err);

    let (_, r, _) = call(&s, "list_sprints", json!({"projectId": p, "agentId": a})).await;
    let sp = r["sprints"].as_array().unwrap();
    assert_eq!(sp[0]["name"], "S1");
    assert!(sp[0]["daysLeft"].is_number());
    assert!(sp[1].get("daysLeft").is_none());
    assert_eq!(sp[0]["stats"]["total"], 0);
    assert_eq!(r["velocity"]["completedSprints"], 0);

    let (err, _, _) = call(
        &s,
        "complete_sprint",
        json!({"projectId": p, "agentId": a, "openTasks": "move"}),
    )
    .await;
    assert!(err);
    let (_, r, _) = call(
        &s,
        "complete_sprint",
        json!({"projectId": p, "agentId": a, "openTasks": "backlog"}),
    )
    .await;
    assert_eq!(r["name"], "S1");
    assert_eq!(r["moved"], 0);
    assert_eq!(r["toSprint"], Value::Null);
    assert_eq!(r["stats"]["total"], 0);
    let (_, r, _) = call(&s, "list_sprints", json!({"projectId": p})).await;
    assert_eq!(r["velocity"]["completedSprints"], 1);
    let (err, _, t) = call(
        &s,
        "complete_sprint",
        json!({"projectId": p, "openTasks": "keep"}),
    )
    .await;
    assert!(err);
    assert_eq!(t, "No active sprint in this project (pass name)");
}
