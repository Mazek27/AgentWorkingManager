//! set_milestone / list_milestones / delete_milestone through the real registry (`mcp.test.ts`).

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
async fn upsert_list_delete_and_errors() {
    let s = services().await;
    let (a, p) = register(&s, "m1").await;

    let (err, r, _) = call(
        &s,
        "set_milestone",
        json!({"projectId": p, "agentId": a, "name": "v1.0", "description": "First release"}),
    )
    .await;
    assert!(!err);
    assert_eq!(
        r,
        json!({"name": "v1.0", "description": "First release", "dueDate": null, "created": true})
    );
    let (_, r, _) = call(
        &s,
        "set_milestone",
        json!({"projectId": p, "agentId": a, "name": "V1.0", "dueDate": "2026-12-01"}),
    )
    .await;
    assert_eq!(
        r,
        json!({"name": "v1.0", "description": "First release", "dueDate": "2026-12-01", "created": false})
    );
    call(
        &s,
        "set_app_type",
        json!({"projectId": p, "name": "Server"}),
    )
    .await;
    let (_, r, _) = call(
        &s,
        "set_milestone",
        json!({"projectId": p, "name": "Beta", "appType": "server"}),
    )
    .await;
    assert_eq!(r["appType"], "Server");

    let (_, r, _) = call(&s, "list_milestones", json!({"projectId": p, "agentId": a})).await;
    let ms = r["milestones"].as_array().unwrap();
    assert_eq!(ms[0]["name"], "Beta");
    assert_eq!(ms[0]["appType"], "Server");
    assert_eq!(ms[0]["taskCounts"]["total"], 0);
    assert_eq!(ms[0]["etaDate"], Value::Null);
    assert_eq!(ms[0]["risk"], "ok");
    assert_eq!(ms[0]["uncertain"], true);
    assert_eq!(ms[1]["name"], "v1.0");
    assert!(ms[1].get("appType").is_none());

    let (_, r, _) = call(
        &s,
        "delete_milestone",
        json!({"projectId": p, "agentId": a, "name": "BETA"}),
    )
    .await;
    assert_eq!(r, json!({"deleted": "Beta"}));
    let (err, _, t) = call(
        &s,
        "delete_milestone",
        json!({"projectId": p, "name": "nope"}),
    )
    .await;
    assert!(err);
    assert_eq!(t, "Milestone not found: nope (available: v1.0)");
    let (err, _, t) = call(
        &s,
        "set_milestone",
        json!({"projectId": p, "name": "x", "dueDate": "soon"}),
    )
    .await;
    assert!(err && t.contains("validation"), "{t}");
    let (err, _, t) = call(&s, "list_milestones", json!({"projectId": "nope"})).await;
    assert!(err);
    assert_eq!(t, "Project not found: nope");
}
