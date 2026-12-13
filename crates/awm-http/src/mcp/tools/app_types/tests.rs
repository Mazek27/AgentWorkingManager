//! set_app_type / list_app_types / delete_app_type through the real registry (`mcp.test.ts`).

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
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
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
async fn set_list_delete() {
    let s = services().await;
    let (a, p) = register(&s, "at1").await;

    let (_, r, _) = call(
        &s,
        "set_app_type",
        json!({"projectId": p, "agentId": a, "name": "UI"}),
    )
    .await;
    assert_eq!(r, json!({"name": "UI", "color": "gray", "created": true}));
    let (_, r, _) = call(
        &s,
        "set_app_type",
        json!({"projectId": p, "agentId": a, "name": "ui", "color": "blue"}),
    )
    .await;
    assert_eq!(r, json!({"name": "UI", "color": "blue", "created": false}));
    call(
        &s,
        "set_app_type",
        json!({"projectId": p, "name": "Server"}),
    )
    .await;
    call(
        &s,
        "set_milestone",
        json!({"projectId": p, "name": "M1", "appType": "server"}),
    )
    .await;

    let (_, r, _) = call(&s, "list_app_types", json!({"projectId": p, "agentId": a})).await;
    assert_eq!(
        r["appTypes"],
        json!([
            {"name": "Server", "color": "gray", "taskCount": 0, "milestoneCount": 1},
            {"name": "UI", "color": "blue", "taskCount": 0, "milestoneCount": 0},
        ])
    );
    let (_, r, _) = call(
        &s,
        "delete_app_type",
        json!({"projectId": p, "name": "SERVER"}),
    )
    .await;
    assert_eq!(r, json!({"deleted": "Server"}));
    let (err, _, t) = call(
        &s,
        "delete_app_type",
        json!({"projectId": p, "name": "nope"}),
    )
    .await;
    assert!(err, "{t}");
    let (err, _, t) = call(
        &s,
        "set_app_type",
        json!({"projectId": p, "name": "x", "color": "mauve"}),
    )
    .await;
    assert!(err && t.contains("validation"), "{t}");
}
