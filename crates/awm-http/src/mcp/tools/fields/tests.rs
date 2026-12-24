use crate::mcp::McpCaller;
use crate::mcp::registry::registry;
use crate::mcp::wrapper::call_tool;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

async fn services() -> Arc<Services> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    Services::new(ServiceContext::new(db, EventBus::new())).start()
}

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
        .iter()
        .filter_map(|c| c.as_text().map(|t| t.text.clone()))
        .next()
        .unwrap_or_default();
    let data = r
        .structured_content
        .or_else(|| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null);
    (r.is_error == Some(true), data, text)
}

async fn ok(s: &Arc<Services>, name: &str, args: Value) -> Value {
    let (err, data, text) = call(s, name, args).await;
    assert!(!err, "{name} failed: {text}");
    data
}

/// (agent credential, project id)
async fn setup(s: &Arc<Services>) -> (String, String) {
    let r = ok(s, "register_agent", json!({"name": "a", "project": "P"})).await;
    let agent = r["agentCredential"]
        .as_str()
        .or(r["agentId"].as_str())
        .unwrap()
        .to_owned();
    (agent, r["projectId"].as_str().unwrap().to_owned())
}

#[tokio::test]
async fn define_list_and_set_field() {
    let s = services().await;
    let (agent, project) = setup(&s).await;
    let d = ok(
        &s,
        "define_field",
        json!({"agentId": agent, "projectId": project, "name": "Severity", "type": "choice", "options": ["Low", "High", "low"]}),
    )
    .await;
    assert_eq!(
        d,
        json!({"name": "Severity", "type": "choice", "options": ["Low", "High"], "created": true})
    );
    let l = ok(
        &s,
        "list_fields",
        json!({"agentId": agent, "projectId": project}),
    )
    .await;
    assert_eq!(l["fields"][0]["options"], json!(["Low", "High"]));
    assert_eq!(l["fields"][0]["onCard"], json!(false));
    let t = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "projectId": project, "title": "T"}),
    )
    .await;
    let id = t["id"].as_str().unwrap();
    let r = ok(
        &s,
        "set_field",
        json!({"agentId": agent, "taskId": id, "name": "severity", "value": "High"}),
    )
    .await;
    assert_eq!(r["fields"], json!({"Severity": "High"}));
    let r = ok(
        &s,
        "set_field",
        json!({"agentId": agent, "taskId": id, "name": "severity", "value": null}),
    )
    .await;
    assert!(r.get("fields").is_none());
}

#[tokio::test]
async fn field_errors() {
    let s = services().await;
    let (agent, project) = setup(&s).await;
    let (err, _, text) = call(
        &s,
        "define_field",
        json!({"agentId": agent, "projectId": project, "name": "X"}),
    )
    .await;
    assert!(err, "{text}");
    let (err, _, _) = call(
        &s,
        "set_field",
        json!({"agentId": agent, "taskId": "nope", "name": "X", "value": 1}),
    )
    .await;
    assert!(err);
}
