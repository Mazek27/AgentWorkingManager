//! The call wrapper (`tools.ts` `registerTool` / `register` / `controlAwareServer`, `mcp.test.ts`, `normalize-args.test.ts`).

use super::*;
use crate::mcp::registry::{self, Registry, build, tool};
use awm_core::services::agents::RegisterOptions;
use awm_core::services::context::{Actor, ServiceContext};
use awm_db::Db;
use awm_shared::model_b::RegisterAgentInput;
use awm_shared::model_d::ServerEvent;

fn text(v: &CallToolResult) -> String {
    v.content[0]
        .as_text()
        .map(|t| t.text.clone())
        .unwrap_or_default()
}

async fn services() -> Arc<Services> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    Services::new(ServiceContext::new(db, awm_core::events::EventBus::new())).start()
}

/// A registry where `post_message`, `add_note`, `list_tasks` and `add_subtasks` echo the arguments they see.
fn echo_registry() -> Registry {
    let echo = |_c: registry::ToolCtx, a: Args| async move { Ok(json!({ "args": a })) };
    build(vec![
        ("post_message", tool(echo)),
        ("add_note", tool(echo)),
        ("list_tasks", tool(echo)),
        ("add_subtasks", tool(echo)),
    ])
}

async fn call(s: &Arc<Services>, r: &Registry, name: &str, args: Value) -> CallToolResult {
    call_tool(
        s.clone(),
        McpCaller::default(),
        r.get(name).cloned(),
        name,
        args.as_object().cloned(),
        CancellationToken::new(),
    )
    .await
}

async fn register(s: &Arc<Services>, name: &str, project: &str) -> String {
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": name, "project": project})).unwrap();
    s.get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent
        .id
}

fn shape(tool: &str) -> Map<String, Value> {
    let r = registry::registry();
    properties(r.get(tool).unwrap()).unwrap().clone()
}

#[test]
fn text_aliases_become_text_when_the_tool_has_a_text_field() {
    let post = shape("post_message");
    let out = normalize_args(&post, json!({"content": "hi"}).as_object().unwrap().clone());
    assert_eq!(Value::Object(out), json!({"text": "hi"}));
    let out = normalize_args(
        &post,
        json!({"text": "own", "message": "x"})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert_eq!(out["text"], "own");
    assert_eq!(out["message"], "x");
}

#[test]
fn a_json_string_is_parsed_where_the_field_wants_a_structure() {
    let links = shape("add_links");
    let out = normalize_args(
        &links,
        json!({"taskId": "t", "commits": "[\"abc1234\"]"})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert_eq!(out["commits"], json!(["abc1234"]));
    // a string field keeps its JSON-looking text
    let out = normalize_args(
        &links,
        json!({"taskId": "{\"a\":1}"}).as_object().unwrap().clone(),
    );
    assert_eq!(out["taskId"], "{\"a\":1}");
    // not JSON: unchanged
    let out = normalize_args(
        &links,
        json!({"commits": "[oops"}).as_object().unwrap().clone(),
    );
    assert_eq!(out["commits"], "[oops");
}

#[test]
fn compound_credentials_are_split_off_agent_id_and_stripped_from_targets() {
    let (args, cred) = strip_agent_credentials(
        json!({"agentId": "ag1.secretsecret", "toAgentId": "ag2.other", "x": 1})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert_eq!(args["agentId"], "ag1");
    assert_eq!(args["toAgentId"], "ag2");
    let cred = cred.unwrap();
    assert_eq!(
        (cred.agent_id.as_deref(), cred.secret.as_str(), cred.source),
        (Some("ag1"), "secretsecret", CredentialSource::Argument)
    );
    let (args, cred) =
        strip_agent_credentials(json!({"agentId": "plain"}).as_object().unwrap().clone());
    assert_eq!(args["agentId"], "plain");
    assert!(cred.is_none());
}

#[tokio::test]
async fn aliases_are_mapped_and_a_missing_canonical_field_is_named() {
    let (s, r) = (services().await, echo_registry());
    let out = call(&s, &r, "add_note", json!({"taskId": "t1", "note": "hello"})).await;
    assert_eq!(
        out.structured_content.unwrap()["args"],
        json!({"taskId": "t1", "text": "hello"})
    );
    let out = call(
        &s,
        &r,
        "add_subtasks",
        json!({"taskId": "t1", "subtasks": ["a"]}),
    )
    .await;
    assert_eq!(
        out.structured_content.unwrap()["args"]["titles"],
        json!(["a"])
    );
    let out = call(&s, &r, "add_note", json!({"taskId": "t1"})).await;
    assert!(
        text(&out).contains("missing required argument \"text\""),
        "{}",
        text(&out)
    );
}

#[test]
fn body_is_text_and_a_summary_files_string_becomes_an_array() {
    let map = |v: Value| v.as_object().unwrap().clone();
    for tool in ["add_note", "post_message"] {
        let out = normalize_args(&shape(tool), map(json!({"body": "hi"})));
        assert_eq!(Value::Object(out), json!({"text": "hi"}), "{tool}");
    }
    let update = shape("update_task");
    for (given, want) in [
        (json!("a.rs"), json!(["a.rs"])),
        (json!("a.rs, b.rs\nc.rs"), json!(["a.rs", "b.rs", "c.rs"])),
        (json!("[\"a.rs\"]"), json!(["a.rs"])),
        (json!(""), json!([])),
    ] {
        let out = normalize_args(&update, map(json!({"summary": {"files": given}})));
        assert_eq!(out["summary"]["files"], want);
    }
}

#[tokio::test]
async fn a_misnamed_argument_is_answered_with_the_right_field() {
    let s = services().await;
    let r = registry::registry();
    for (tool, args, want) in [
        (
            "add_links",
            json!({"taskId": "t", "links": ["a"]}),
            "add_links takes commits, files or prs; got links",
        ),
        (
            "attach_document",
            json!({"taskId": "t", "title": "a.md", "content": "x"}),
            "takes name (a file name ending in .md); got title",
        ),
        (
            "wait_for_answer",
            json!({"taskId": "t"}),
            "takes questionId (returned by ask_human); got taskId",
        ),
    ] {
        let out = call(&s, r, tool, args).await;
        assert!(text(&out).contains(want), "{}", text(&out));
    }
}

#[tokio::test]
async fn project_id_defaults_to_the_project_of_the_agent() {
    let (s, r) = (services().await, echo_registry());
    let agent = register(&s, "a1", "Proj").await;
    let project = s
        .get::<AgentsService>()
        .must_get(&agent)
        .await
        .unwrap()
        .project_id;
    let out = call(&s, &r, "list_tasks", json!({"agentId": agent})).await;
    assert_eq!(
        out.structured_content.unwrap()["args"]["projectId"],
        project
    );
    let out = call(&s, &r, "list_tasks", json!({})).await;
    assert_eq!(text(&out), "Pass projectId or agentId");
    let out = call(&s, &r, "list_tasks", json!({"agentId": "unknownagent1"})).await;
    assert_eq!(text(&out), "Agent not found: unknownagent1");
}

#[tokio::test]
async fn a_task_key_is_resolved_to_the_task_id() {
    let (s, r) = (services().await, echo_registry());
    let agent = register(&s, "a1", "Keyed").await;
    let project = s
        .get::<AgentsService>()
        .must_get(&agent)
        .await
        .unwrap()
        .project_id;
    let key = awm_db::query_scalar::<_, String>("SELECT key FROM projects WHERE id = ?")
        .bind(&project)
        .fetch_one(s.ctx().db.pool())
        .await
        .unwrap();
    awm_db::query(
        "INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at, number) VALUES ('task1', ?, 't', 'todo', 1, 'x', 'x', 7)",
    )
    .bind(&project)
    .execute(s.ctx().db.pool())
    .await
    .unwrap();
    let out = call(
        &s,
        &r,
        "add_note",
        json!({"taskId": format!("{}-7", key.to_lowercase()), "text": "x"}),
    )
    .await;
    assert_eq!(out.structured_content.unwrap()["args"]["taskId"], "task1");
    // unknown refs pass through for the handler to answer
    let out = call(&s, &r, "add_note", json!({"taskId": "nope-1", "text": "x"})).await;
    assert_eq!(out.structured_content.unwrap()["args"]["taskId"], "nope-1");
}

#[tokio::test]
async fn an_agent_of_another_project_cannot_write_a_task_of_this_one() {
    let (s, r) = (services().await, echo_registry());
    let a = register(&s, "a1", "Alpha").await;
    let b = register(&s, "b1", "Beta").await;
    let pa = s
        .get::<AgentsService>()
        .must_get(&a)
        .await
        .unwrap()
        .project_id;
    awm_db::query(
        "INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at, number) VALUES ('task1', ?, 't', 'todo', 1, 'x', 'x', 1)",
    )
    .bind(&pa)
    .execute(s.ctx().db.pool())
    .await
    .unwrap();
    let out = call(
        &s,
        &r,
        "add_note",
        json!({"taskId": "task1", "text": "x", "agentId": b}),
    )
    .await;
    assert_eq!(out.is_error, Some(true));
    assert!(text(&out).contains("Alpha"), "{}", text(&out));
    let out = call(
        &s,
        &r,
        "add_note",
        json!({"taskId": "task1", "text": "x", "agentId": a}),
    )
    .await;
    assert!(out.is_error.is_none());
}

#[tokio::test]
async fn a_paused_agent_gets_the_control_notice_and_field() {
    let (s, r) = (services().await, echo_registry());
    let agent = register(&s, "a1", "Pause").await;
    let human = Actor::default();
    s.get::<AgentsService>()
        .set_paused(&agent, true, Some("lunch"), &human)
        .await
        .unwrap();
    let out = call(
        &s,
        &r,
        "post_message",
        json!({"text": "hi", "agentId": agent}),
    )
    .await;
    assert_eq!(
        text(&out),
        "AWM: you are PAUSED (lunch). Finish this call, start no new work and claim nothing; tell the user and wait until a human resumes you."
    );
    let sc = out.structured_content.clone().unwrap();
    assert_eq!(
        sc["agentControl"],
        json!({"paused": true, "pauseReason": "lunch", "pausedBy": null})
    );
    assert_eq!(
        serde_json::from_str::<Value>(&out.content[1].as_text().unwrap().text).unwrap(),
        sc
    );
    // stop wins over pause
    s.get::<AgentsService>()
        .request_stop(&agent, Some("done"), &human)
        .await
        .unwrap();
    let out = call(
        &s,
        &r,
        "post_message",
        json!({"text": "hi", "agentId": agent}),
    )
    .await;
    assert!(text(&out).starts_with("AWM: a human asked you to finish and hand back (done)."));
    assert_eq!(
        out.structured_content.unwrap()["agentControl"],
        json!({"stopRequested": true, "stopReason": "done"})
    );
}

#[tokio::test]
async fn an_error_result_keeps_its_shape_and_only_gets_the_notice() {
    let (s, _) = (services().await, ());
    let agent = register(&s, "a1", "Pause").await;
    s.get::<AgentsService>()
        .set_paused(&agent, true, None, &Actor::default())
        .await
        .unwrap();
    let failing = |_c: registry::ToolCtx, _a: Args| async move {
        Err::<Value, _>(registry::ToolError::Domain(AwmError::NotFound(
            "Task not found: x".into(),
        )))
    };
    let r = build(vec![("post_message", tool(failing))]);
    let out = call(
        &s,
        &r,
        "post_message",
        json!({"text": "hi", "agentId": agent}),
    )
    .await;
    assert_eq!(out.is_error, Some(true));
    assert!(out.structured_content.is_none());
    assert_eq!(out.content.len(), 2);
    assert_eq!(
        text(&out),
        "AWM: you are PAUSED. Finish this call, start no new work and claim nothing; tell the user and wait until a human resumes you."
    );
    assert_eq!(out.content[1].as_text().unwrap().text, "Task not found: x");
}

#[test]
fn validate_names_the_missing_argument_and_the_first_wrong_type() {
    let r = registry::registry();
    let spec = r.get("add_note").unwrap();
    let args = json!({}).as_object().unwrap().clone();
    // add_note requires taskId only (text / note are aliases): the wrapper checks the text after the alias mapping
    assert!(validate(spec, &json!({"taskId": "t"}).as_object().unwrap().clone()).is_ok());
    let get = r.get("get_task").unwrap();
    assert!(
        validate(get, &args)
            .unwrap_err()
            .contains("missing required argument \"taskId\"")
    );
    let bad = json!({"taskId": ["x"]}).as_object().unwrap().clone();
    assert!(
        validate(get, &bad)
            .unwrap_err()
            .ends_with("expected string, received array at taskId")
    );
}

#[test]
fn validate_names_a_typed_missing_argument_before_an_unknown_one() {
    let r = registry::registry();
    let spec = r.get("set_field").unwrap();
    let args = json!({"taskId": "t"}).as_object().unwrap().clone();
    // `value` (`z.unknown`) and `name` are both missing: the typed one is named
    assert!(
        validate(spec, &args)
            .unwrap_err()
            .contains("missing required argument \"name\"")
    );
}

#[test]
fn control_lines_match_node() {
    assert_eq!(
        agent_control_line(&json!({"paused": true, "pauseReason": "r", "pausedBy": "Karl"})),
        "AWM: you are PAUSED by Karl (r). Finish this call, start no new work and claim nothing; tell the user and wait until a human resumes you."
    );
}

#[test]
fn missing_arg_message_uses_the_tool_example_or_a_generic_one() {
    assert_eq!(
        missing_arg_message("claim_task", "taskId"),
        "claim_task: missing required argument \"taskId\". Example: {\"taskId\":\"AWM-12\",\"agentId\":\"...\"}"
    );
    assert_eq!(
        missing_arg_message("get_task", "taskId"),
        "get_task: missing required argument \"taskId\". Example: {\"taskId\":\"...\",\"agentId\":\"...\"}"
    );
}
