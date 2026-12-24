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
async fn set_run_list_delete_schedule() {
    let s = services().await;
    let (agent, project) = setup(&s).await;
    let r = ok(
        &s,
        "set_schedule",
        json!({"agentId": agent, "projectId": project, "name": "Weekly", "cron": "0 9 * * 1", "title": "Review"}),
    )
    .await;
    assert_eq!(r["created"], json!(true));
    assert_eq!(r["timezone"], json!("UTC"));
    let run = ok(
        &s,
        "run_schedule",
        json!({"agentId": agent, "projectId": project, "name": "weekly"}),
    )
    .await;
    assert!(run["title"].as_str().unwrap().starts_with("Review"));
    assert!(run["taskId"].is_string());
    let l = ok(
        &s,
        "list_schedules",
        json!({"agentId": agent, "projectId": project}),
    )
    .await;
    assert_eq!(l["schedules"][0]["lastTaskId"], run["taskId"]);
    let d = ok(
        &s,
        "delete_schedule",
        json!({"agentId": agent, "projectId": project, "name": "Weekly"}),
    )
    .await;
    assert_eq!(d, json!({"deleted": "Weekly"}));
    let (err, _, _) = call(
        &s,
        "set_schedule",
        json!({"agentId": agent, "projectId": project, "name": "New"}),
    )
    .await;
    assert!(err);
}
