//! `/mcp` over an in-memory database and `tower::ServiceExt::oneshot`: transport, initialize, tools/list against the Node
//! fixture, the call wrapper end to end with `register_agent` / `list_projects`, resources. Ported from
//! `mcp-protocol.parity.ts` and `mcp.test.ts` ("initialize", "tools/list", transport).

use super::*;
use crate::{AppOptions, router};
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use axum::Router;
use axum::body::to_bytes;
use axum::extract::ConnectInfo;
use axum::http::Request;
use serde_json::{Value, json};
use std::net::SocketAddr;
use tower::ServiceExt;

struct Fx {
    app: Router,
    services: Arc<Services>,
}

async fn fx() -> Fx {
    let cfg = Config::from_env(|_| None, None).unwrap();
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let state = Arc::new(AppState::new(services.clone(), &cfg, AppOptions::default()));
    Fx {
        app: router(state),
        services,
    }
}

struct Res {
    status: StatusCode,
    headers: http::HeaderMap,
    text: String,
}

impl Res {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or(Value::Null)
    }
}

impl Fx {
    async fn send(&self, method: Method, body: Option<Value>, headers: &[(&str, &str)]) -> Res {
        let mut b = Request::builder()
            .method(method)
            .uri("/mcp")
            .header("host", "localhost:4000");
        let given = |n: &str| headers.iter().any(|(k, _)| *k == n);
        if !given("accept") {
            b = b.header("accept", "application/json, text/event-stream");
        }
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let mut req = match body {
            Some(j) => {
                if !given("content-type") {
                    b = b.header("content-type", "application/json");
                }
                b.body(Body::from(j.to_string())).unwrap()
            }
            None => b.body(Body::empty()).unwrap(),
        };
        req.extensions_mut().insert(ConnectInfo(
            "127.0.0.1:50000".parse::<SocketAddr>().unwrap(),
        ));
        let res = self.app.clone().oneshot(req).await.unwrap();
        let (parts, body) = res.into_parts();
        let bytes = to_bytes(body, 1 << 24).await.unwrap();
        Res {
            status: parts.status,
            headers: parts.headers,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        }
    }

    /// One JSON-RPC request; returns the response message.
    async fn rpc(&self, method: &str, params: Value) -> Value {
        let res = self
            .send(
                Method::POST,
                Some(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})),
                &[],
            )
            .await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.text);
        res.json()
    }

    async fn call(&self, name: &str, arguments: Value) -> Value {
        self.rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await["result"]
            .clone()
    }
}

const INIT: fn() -> Value = || json!({"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}});

#[tokio::test]
async fn get_delete_and_put_answer_405_like_node() {
    let fx = fx().await;
    for m in [Method::GET, Method::DELETE, Method::PUT] {
        let res = fx.send(m, None, &[]).await;
        assert_eq!(res.status, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(res.headers.get("allow").unwrap(), "POST");
        assert_eq!(
            res.json(),
            json!({"jsonrpc": "2.0", "error": {"code": -32000, "message": "Method not allowed (stateless server: use POST)."}, "id": null})
        );
    }
}

#[tokio::test]
async fn initialize_answers_server_info_capabilities_and_the_protocol_instructions() {
    let fx = fx().await;
    let r = fx.rpc("initialize", INIT()).await;
    let result = &r["result"];
    assert_eq!(result["serverInfo"]["name"], "awm");
    assert_eq!(result["instructions"], MCP_INSTRUCTIONS);
    assert_eq!(
        result["capabilities"]["tools"],
        json!({"listChanged": true})
    );
    assert_eq!(
        result["capabilities"]["resources"],
        json!({"listChanged": true})
    );
    assert!(result["capabilities"].get("prompts").is_none());
    // stateless: no session id
    let res = fx
        .send(
            Method::POST,
            Some(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": INIT()})),
            &[],
        )
        .await;
    assert!(res.headers.get("mcp-session-id").is_none());
    assert!(
        res.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
}

#[tokio::test]
async fn a_notification_gets_202_and_no_body() {
    let fx = fx().await;
    let res = fx
        .send(
            Method::POST,
            Some(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})),
            &[],
        )
        .await;
    assert_eq!(res.status, StatusCode::ACCEPTED);
    assert_eq!(res.text, "");
}

#[tokio::test]
async fn prompts_and_unknown_methods_are_method_not_found() {
    let fx = fx().await;
    for method in ["prompts/list", "does/not/exist"] {
        let r = fx.rpc(method, json!({})).await;
        assert_eq!(
            r["error"],
            json!({"code": -32601, "message": "Method not found"})
        );
    }
}

/// The SDK's transport answers (`mcp-transport-bad-json-rpc-requests` golden).
#[tokio::test]
async fn transport_errors_are_jsonrpc_bodies_like_node() {
    let fx = fx().await;
    let want = |status: StatusCode, code: i64, message: &str| {
        (
            status,
            json!({"jsonrpc": "2.0", "error": {"code": code, "message": message}, "id": null}),
        )
    };
    let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
    let cases = [
        (
            fx.send(
                Method::POST,
                Some(ping.clone()),
                &[("accept", "application/json")],
            )
            .await,
            want(
                StatusCode::NOT_ACCEPTABLE,
                -32000,
                "Not Acceptable: Client must accept both application/json and text/event-stream",
            ),
        ),
        (
            fx.send(
                Method::POST,
                Some(ping.clone()),
                &[("content-type", "text/plain")],
            )
            .await,
            want(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                -32000,
                "Unsupported Media Type: Content-Type must be application/json",
            ),
        ),
        (
            fx.send(Method::POST, Some(json!("{nope")), &[]).await,
            want(
                StatusCode::BAD_REQUEST,
                -32700,
                "Parse error: Invalid JSON-RPC message",
            ),
        ),
        (
            fx.send(Method::POST, Some(json!({"hello": 1})), &[]).await,
            want(
                StatusCode::BAD_REQUEST,
                -32700,
                "Parse error: Invalid JSON-RPC message",
            ),
        ),
    ];
    for (res, (status, body)) in cases {
        assert_eq!((res.status, res.json()), (status, body), "{}", res.text);
    }
}

#[tokio::test]
async fn malformed_params_of_tools_call_and_resources_read_are_zod_issue_lists() {
    let fx = fx().await;
    let r = fx.rpc("tools/call", json!({})).await;
    assert_eq!(r["error"]["code"], -32603);
    let issues: Value = serde_json::from_str(r["error"]["message"].as_str().unwrap()).unwrap();
    assert_eq!(
        issues,
        json!([{"expected": "string", "code": "invalid_type", "path": ["params", "name"], "message": "Invalid input: expected string, received undefined"}])
    );
    let r = fx
        .rpc(
            "tools/call",
            json!({"name": "list_projects", "arguments": "nope"}),
        )
        .await;
    assert!(
        r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("expected record, received string")
    );
    let r = fx.rpc("resources/read", json!({"uri": 5})).await;
    assert!(
        r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("expected string, received number")
    );
    assert_eq!(r["id"], 1);
}

/// The 74 tools of the Node server, in its order, byte-equal after a serde round trip (what `tools/list` serialises).
#[tokio::test]
async fn tools_list_is_the_node_list() {
    let fx = fx().await;
    let r = fx.rpc("tools/list", json!({})).await;
    let tools = r["result"]["tools"].as_array().unwrap();
    let want: Vec<Value> =
        serde_json::from_str(include_str!("../../contract/mcp-tools.json")).unwrap();
    assert_eq!(tools.len(), 74);
    assert_eq!(tools, &want);
    // Claude Code client limit on the whole list (docs/CONTRACT.md "MCP resources").
    let size = serde_json::to_string(&want).unwrap().chars().count();
    assert!(size <= 55_000, "tools/list is {size} chars");
}

/// Claude Code runs `readOnlyHint` tools in parallel, so the set holds only tools that write nothing but the heartbeat.
#[test]
fn only_the_read_tools_are_annotated_read_only() {
    let read_only: Vec<&str> = registry::registry()
        .order
        .iter()
        .filter(|s| {
            s.tool
                .annotations
                .as_ref()
                .is_some_and(|a| a.read_only_hint == Some(true))
        })
        .map(|s| s.tool.name.as_ref())
        .collect();
    assert_eq!(
        read_only,
        [
            "list_projects",
            "list_tasks",
            "get_task",
            "list_comments",
            "list_documents",
            "get_document",
            "list_reservations",
            "get_project_notes",
            "get_board_review",
            "list_decisions",
            "recall",
            "list_templates",
            "list_milestones",
            "list_sprints",
            "list_schedules",
            "list_labels",
            "list_app_types",
            "list_fields",
        ]
    );
}

#[test]
fn every_registered_handler_names_a_listed_tool() {
    // `build` panics on a handler without a tool; the table is built here with the real groups.
    let r = registry::registry();
    assert_eq!(r.order.len(), 74);
    assert!(r.get("register_agent").unwrap().handler.is_some());
    assert!(r.get("get_task").unwrap().handler.is_some());
}

#[tokio::test]
async fn unknown_tool_and_bad_arguments_are_is_error_results() {
    let fx = fx().await;
    let r = fx.call("no_such_tool", json!({})).await;
    assert_eq!(r["isError"], true);
    assert_eq!(
        r["content"][0]["text"],
        "MCP error -32602: Tool no_such_tool not found"
    );

    let r = fx.call("get_task", json!({})).await;
    assert_eq!(
        r["content"][0]["text"],
        "MCP error -32602: Input validation error: get_task: missing required argument \"taskId\". Example: {\"taskId\":\"...\",\"agentId\":\"...\"}"
    );
    let r = fx.call("get_task", json!({"taskId": 5})).await;
    assert_eq!(
        r["content"][0]["text"],
        "MCP error -32602: Input validation error: Invalid arguments for tool get_task: Invalid input: expected string, received number at taskId"
    );
    let r = fx
        .call("get_task", json!({"taskId": "x", "view": "bogus"}))
        .await;
    assert_eq!(
        r["content"][0]["text"],
        "MCP error -32602: Input validation error: Invalid arguments for tool get_task: Invalid option: expected one of \"brief\"|\"full\"|\"status\" at view"
    );
    let r = fx
        .call("update_task", json!({"taskId": "x", "summry": {}}))
        .await;
    assert_eq!(
        r["content"][0]["text"],
        "MCP error -32602: Input validation error: Invalid arguments for tool update_task: Unrecognized key \"summry\" (did you mean \"summary\"?)"
    );
    // The `note` alias of add_note stays accepted.
    let r = fx.call("add_note", json!({"note": "x"})).await;
    assert!(
        !r["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Unrecognized")
    );
}

/// A tool whose ticket has not landed is listed and answers an `isError` result (not a JSON-RPC error).
#[tokio::test]
async fn register_agent_and_list_projects_end_to_end() {
    let fx = fx().await;
    let r = fx
        .call(
            "register_agent",
            json!({"name": "mcp-agent", "project": "Mcp Project", "protocolVersion": 60}),
        )
        .await;
    assert!(r.get("isError").is_none(), "{r}");
    let data = &r["structuredContent"];
    assert_eq!(data["projectName"], "Mcp Project");
    assert_eq!(data["credential"], "issued");
    // content[0] is the same JSON as structuredContent
    assert_eq!(
        serde_json::from_str::<Value>(r["content"][0]["text"].as_str().unwrap()).unwrap(),
        *data
    );
    assert!(data["agentId"].as_str().is_some_and(|s| !s.is_empty()));

    let r = fx.call("list_projects", json!({"surprise": true})).await;
    assert_eq!(r["isError"], true);
    let r = fx.call("list_projects", json!({})).await;
    let projects = r["structuredContent"]["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0]["name"], "Mcp Project");
}

#[tokio::test]
async fn register_agent_validates_like_the_shared_input() {
    let fx = fx().await;
    let r = fx
        .call("register_agent", json!({"name": "", "project": "p"}))
        .await;
    assert_eq!(r["isError"], true);
    assert!(r["content"][0]["text"].as_str().unwrap().starts_with(
        "MCP error -32602: Input validation error: Invalid arguments for tool register_agent:"
    ));
}

#[tokio::test]
async fn resources_guide_templates_and_project_list() {
    let fx = fx().await;
    let r = fx.rpc("resources/list", json!({})).await;
    assert_eq!(r["result"]["resources"][0]["uri"], "awm://guide");
    let r = fx.rpc("resources/templates/list", json!({})).await;
    let t = r["result"]["resourceTemplates"].as_array().unwrap();
    assert_eq!(
        t.iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["project-tasks", "task"]
    );
    let r = fx
        .rpc("resources/read", json!({"uri": "awm://guide"}))
        .await;
    assert_eq!(r["result"]["contents"][0]["text"], MCP_GUIDE);
    assert_eq!(r["result"]["contents"][0]["mimeType"], "text/markdown");

    let r = fx
        .rpc("resources/read", json!({"uri": "awm://task/doesnotexist1"}))
        .await;
    assert_eq!(r["error"]["code"], -32002);
    assert_eq!(
        r["error"]["message"],
        "MCP error -32002: Task not found: doesnotexist1"
    );
    assert_eq!(
        r["error"]["data"],
        json!({"uri": "awm://task/doesnotexist1"})
    );
    let r = fx
        .rpc(
            "resources/read",
            json!({"uri": "awm://project/doesnotexist1/tasks"}),
        )
        .await;
    assert_eq!(
        r["error"]["message"],
        "MCP error -32002: Project not found: doesnotexist1"
    );
    let r = fx.rpc("resources/read", json!({"uri": "awm://nope"})).await;
    assert_eq!(r["error"]["code"], -32602);
    assert_eq!(
        r["error"]["message"],
        "MCP error -32602: Resource awm://nope not found"
    );
    let r = fx
        .rpc("resources/read", json!({"uri": "awm://task/"}))
        .await;
    assert_eq!(
        r["error"]["message"],
        "MCP error -32602: Resource awm://task/ not found"
    );

    fx.call("register_agent", json!({"name": "a", "project": "P1"}))
        .await;
    let r = fx.rpc("resources/list", json!({})).await;
    let list = r["result"]["resources"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1]["name"], "P1 tasks");
    assert_eq!(list[1]["description"], "0 tasks, 0 in progress, 0 blocked");
    let _ = &fx.services;
}

/// `claim_task` returns what it removed as `parked` (also in the brief view), and no `parked` otherwise.
#[tokio::test]
async fn claim_task_returns_the_park_records_it_removed() {
    use awm_core::services::agent_parks::AgentParksService;
    use awm_core::services::context::Actor;

    let fx = fx().await;
    let text = |r: Value| -> Value {
        serde_json::from_str(r["content"][0]["text"].as_str().unwrap()).unwrap()
    };
    let a = text(
        fx.call("register_agent", json!({"name": "alice", "project": "P1"}))
            .await,
    );
    let b = text(
        fx.call("register_agent", json!({"name": "bob", "project": "P1"}))
            .await,
    );
    let (a, b) = (a["agentId"].clone(), b["agentId"].clone());
    let t = text(
        fx.call("create_task", json!({"agentId": a, "title": "T"}))
            .await,
    );
    let claimed = text(
        fx.call("claim_task", json!({"agentId": a, "taskId": t["id"]}))
            .await,
    );
    assert!(claimed.get("parked").is_none(), "{claimed}");
    let alice = a.as_str().unwrap();
    let input = serde_json::from_value(
        json!({"taskId": t["id"], "kind": "command", "target": "tests",
        "resume": "go on", "deadline": "2099-01-01T00:00:00Z"}),
    )
    .unwrap();
    fx.services
        .get::<AgentParksService>()
        .park(alice, input, &Actor::agent(alice))
        .await
        .unwrap();
    awm_db::query(
        "UPDATE agents SET stale_at = '2000-01-01T00:00:00.000Z', \
         last_seen_at = '2000-01-01T00:00:00.000Z' WHERE name = 'alice'",
    )
    .execute(fx.services.ctx().db.pool())
    .await
    .unwrap();
    let won = text(
        fx.call("claim_task", json!({"agentId": b, "taskId": t["id"]}))
            .await,
    );
    assert_eq!(won["parked"][0]["resume"], "go on", "{won}");
}
