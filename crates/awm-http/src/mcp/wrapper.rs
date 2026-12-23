//! What every tool call goes through before and after its handler (`registerTool` wrapper of `mcp/tools.ts`:
//! `normalizeToolArgs`, the SDK's input validation, `controlAwareServer`, `register`, `toFailure`).
//!
//! Order (as in Node): normalise the arguments, validate them against the tool's `inputSchema`, strip compound agent
//! credentials, then as the token's user with the request's credentials in scope: verify the acting agent
//! (`register_agent` excepted), map aliases, default `projectId` from the agent, run the project-access guards, run the
//! handler, add `agentControl` for a paused / stopping agent. Errors become `isError` results (never JSON-RPC errors:
//! the Node SDK turns every thrown error of a handler into one, including the rate limit).

use super::registry::{Args, ToolCtx, ToolError, ToolSpec};
use crate::mcp::McpCaller;
use awm_core::errors::AwmError;
use awm_core::services::Services;
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::agent_auth::{AgentAuthService, AgentAuthWhere, Transport};
use awm_core::services::agent_credentials::{
    CredentialSource, PresentedAgentCredential, run_with_agent_request, split_agent_credential,
};
use awm_core::services::agents::AgentsService;
use awm_core::services::request_user::run_as_user;
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::Agent;
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

// --- results

/// `ok()` of `tools.ts`: the data as JSON text and as `structuredContent` (no `isError`).
pub fn ok(data: Value) -> CallToolResult {
    let mut r = CallToolResult::structured(data);
    r.is_error = None;
    r
}

/// `fail()`: an `isError` text result.
pub fn fail(message: impl Into<String>) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(message.into())])
}

/// `MCP error -32602: ...`: how the Node SDK words an error it raised itself.
pub fn invalid_params(message: &str) -> CallToolResult {
    fail(format!("MCP error -32602: {message}"))
}

// --- missing arguments

/// One-line example arguments per tool for "missing required argument" errors.
fn tool_example(tool: &str) -> Option<&'static str> {
    Some(match tool {
        "add_note" => r#"{"taskId":"AWM-12","text":"Blocked on X","agentId":"..."}"#,
        "add_subtasks" => r#"{"taskId":"AWM-12","titles":["Step one","Step two"],"agentId":"..."}"#,
        "add_links" => {
            r#"{"taskId":"AWM-12","commits":["abc1234"],"files":["src/x.ts"],"agentId":"..."}"#
        }
        "post_message" => r#"{"text":"Deploying AWM-12","agentId":"..."}"#,
        "list_tasks" => r#"{"projectId":"...","agentId":"..."}"#,
        "update_task" => r#"{"taskId":"AWM-12","status":"in_progress","agentId":"..."}"#,
        "claim_task" => r#"{"taskId":"AWM-12","agentId":"..."}"#,
        _ => return None,
    })
}

/// The error for a missing required argument: names the field and shows an example call.
pub fn missing_arg_message(tool: &str, field: &str) -> String {
    let example = tool_example(tool)
        .map(str::to_owned)
        .unwrap_or_else(|| format!(r#"{{"{field}":"...","agentId":"..."}}"#));
    format!("{tool}: missing required argument \"{field}\". Example: {example}")
}

// --- normalise + validate (the part of the SDK / zod check a client can see)

/// MCP-only argument aliases: tool -> (alias, canonical field).
fn arg_aliases(tool: &str) -> &'static [(&'static str, &'static str)] {
    match tool {
        "add_note" => &[("note", "text")],
        "add_subtasks" => &[("subtasks", "titles")],
        _ => &[],
    }
}

/// Names agents use for `text` (post_message `content`, add_note `note` / `body`): mapped without a schema field.
const TEXT_ALIASES: [&str; 4] = ["content", "message", "note", "body"];

/// Guesses that are not safe to map: (tool, guessed name, what the tool takes instead).
const MISNAMED_ARGS: [(&str, &str, &str); 3] = [
    ("add_links", "links", "commits, files or prs"),
    (
        "attach_document",
        "title",
        "name (a file name ending in .md)",
    ),
    (
        "wait_for_answer",
        "taskId",
        "questionId (returned by ask_human)",
    ),
];

fn properties(spec: &ToolSpec) -> Option<&Map<String, Value>> {
    spec.tool
        .input_schema
        .get("properties")
        .and_then(Value::as_object)
}

/// Whether the schema node accepts the value's JSON type (`type`, `anyOf`/`oneOf`, `enum`; unknown shapes accept).
fn accepts(schema: &Value, v: &Value) -> bool {
    if let Some(any) = schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        return any.iter().any(|s| accepts(s, v));
    }
    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        return options.contains(v);
    }
    if let Some(c) = schema.get("const") {
        return c == v;
    }
    let one = |t: &str| match t {
        "string" => v.is_string(),
        "number" => v.is_number(),
        "integer" => {
            v.as_i64().is_some()
                || v.as_u64().is_some()
                || v.as_f64().is_some_and(|f| f.fract() == 0.0)
        }
        "boolean" => v.is_boolean(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        "null" => v.is_null(),
        _ => true,
    };
    match schema.get("type") {
        Some(Value::String(t)) => one(t),
        Some(Value::Array(ts)) => ts.iter().filter_map(Value::as_str).any(one),
        _ => true,
    }
}

/// `normalizeToolArgs`: `content` / `message` / `note` / `body` become `text` when the tool has a `text` field, `text` is missing
/// and the alias is no field of its own; a string that parses as a JSON array or object replaces itself where the field
/// accepts the parsed value but not the string; a `summary.files` string is split at commas and newlines into the array.
pub fn normalize_args(shape: &Map<String, Value>, mut args: Args) -> Args {
    if shape.contains_key("text")
        && !args.contains_key("text")
        && let Some(alias) = TEXT_ALIASES
            .iter()
            .find(|a| !shape.contains_key(**a) && args.get(**a).is_some_and(Value::is_string))
    {
        let v = args.remove(*alias).unwrap_or_default();
        args.insert("text".into(), v);
    }
    let keys: Vec<String> = args.keys().cloned().collect();
    for key in keys {
        let (Some(field), Some(Value::String(s))) = (shape.get(&key), args.get(&key)) else {
            continue;
        };
        if !s.trim_start().starts_with(['[', '{']) {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(s) else {
            continue;
        };
        if !(parsed.is_object() || parsed.is_array())
            || accepts(field, &Value::String(s.clone()))
            || !accepts(field, &parsed)
        {
            continue;
        }
        args.insert(key, parsed);
    }
    if shape.contains_key("summary")
        && let Some(files) = args.get_mut("summary").and_then(|s| s.get_mut("files"))
        && let Value::String(s) = files
    {
        *files = serde_json::from_str::<Vec<String>>(s)
            .unwrap_or_else(|_| {
                s.split([',', '\n'])
                    .map(str::trim)
                    .filter(|f| !f.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .into();
    }
    args
}

fn received(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// What a schema node expects, for the SDK's message: `(is_enum, text)`; a union (`anyOf`, e.g. a nullable field)
/// reports its first non-null branch, as zod does.
fn expected_of(schema: &Value) -> Option<(bool, String)> {
    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        let list: Vec<String> = options.iter().map(Value::to_string).collect();
        return Some((true, format!("one of {}", list.join("|"))));
    }
    if let Some(any) = schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        return any
            .iter()
            .filter(|b| b.get("type") != Some(&json!("null")))
            .find_map(expected_of);
    }
    match schema.get("type") {
        Some(Value::String(t)) => Some((
            false,
            if t == "integer" {
                "int".into()
            } else {
                t.clone()
            },
        )),
        _ => None,
    }
}

/// The first value (depth first, array items and object properties included) the schema does not accept, worded like
/// the SDK with its zod path (`items[0].status`).
fn first_issue(schema: &Value, v: &Value, path: &str) -> Option<String> {
    if !accepts(schema, v) {
        return Some(match expected_of(schema) {
            Some((true, e)) => format!("Invalid option: expected {e} at {path}"),
            Some((false, e)) => format!(
                "Invalid input: expected {e}, received {} at {path}",
                received(v)
            ),
            None => format!("Invalid input at {path}"),
        });
    }
    if let (Some(items), Value::Array(list)) = (schema.get("items"), v) {
        for (i, x) in list.iter().enumerate() {
            if let Some(m) = first_issue(items, x, &format!("{path}[{i}]")) {
                return Some(m);
            }
        }
    }
    if let (Some(props), Value::Object(o)) =
        (schema.get("properties").and_then(Value::as_object), v)
    {
        for (k, field) in props {
            if let Some(x) = o.get(k)
                && let Some(m) = first_issue(field, x, &format!("{path}.{k}"))
            {
                return Some(m);
            }
        }
    }
    None
}

/// Levenshtein distance, for naming the nearest valid argument.
fn edit_distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut prev = std::mem::replace(&mut row[0], i + 1);
        for (j, cb) in b.iter().enumerate() {
            let cur = (prev + usize::from(ca != *cb))
                .min(row[j] + 1)
                .min(row[j + 1] + 1);
            prev = std::mem::replace(&mut row[j + 1], cur);
        }
    }
    row[b.len()]
}

/// The SDK's input check (`validateToolInput`) as far as the schema alone decides it: a missing required argument
/// (named, with an example) and the first argument of a wrong type or outside an enum. Everything finer (lengths,
/// ranges, formats) is the handler's serde input struct: it answers `ToolError::Invalid`.
pub fn validate(spec: &ToolSpec, args: &Args) -> Result<(), String> {
    let name = spec.tool.name.as_ref();
    // Before the required check, which would name the missing field but not the one that was sent in its place.
    if let Some((_, got, takes)) = MISNAMED_ARGS
        .iter()
        .find(|(t, got, _)| *t == name && args.contains_key(*got))
    {
        return Err(format!(
            "Input validation error: Invalid arguments for tool {name}: {name} takes {takes}; got {got}"
        ));
    }
    let required = spec
        .tool
        .input_schema
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        // get_task's schema cannot say "taskId or taskIds"; a call with neither still names taskId.
        .chain((name == "get_task" && !args.contains_key("taskIds")).then_some("taskId"));
    let missing: Vec<&str> = required.filter(|r| args.get(*r).is_none()).collect();
    // Node rewrote the first "received undefined" issue, which a missing enum or `unknown` argument never was: a
    // typed argument is named before those.
    let typed = |r: &&str| {
        properties(spec).and_then(|p| p.get(*r)).is_none_or(|f| {
            f.get("enum").is_none() && (f.get("type").is_some() || f.get("anyOf").is_some())
        })
    };
    if let Some(r) = missing
        .iter()
        .copied()
        .find(typed)
        .or(missing.first().copied())
    {
        // zod words a missing enum ("Invalid option") and a refined `unknown` (set_field value) differently from
        // "received undefined", which is the only case the Node wrapper rewrites into the example text.
        let field = properties(spec).and_then(|p| p.get(r));
        let issue = match field {
            Some(f) if f.get("enum").is_some() => first_issue(f, &Value::Null, r),
            Some(f) if f.get("type").is_none() && f.get("anyOf").is_none() => {
                Some(format!("{r} is required (null clears it) at {r}"))
            }
            _ => None,
        };
        return Err(match issue {
            Some(i) => {
                format!("Input validation error: Invalid arguments for tool {name}: {i}")
            }
            None => format!("Input validation error: {}", missing_arg_message(name, r)),
        });
    }
    // A misspelled argument is dropped otherwise: `summry` would finish a task without its handoff.
    if let Some(props) = properties(spec) {
        let aliases = arg_aliases(name);
        if let Some(bad) = args
            .keys()
            .find(|k| !props.contains_key(*k) && !aliases.iter().any(|(a, _)| a == k))
        {
            let near = props
                .keys()
                .map(|p| (edit_distance(bad, p), p))
                .min()
                .filter(|(d, _)| *d <= 2.max(bad.len() / 4));
            let hint = near.map_or(String::new(), |(_, p)| format!(" (did you mean \"{p}\"?)"));
            return Err(format!(
                "Input validation error: Invalid arguments for tool {name}: Unrecognized key \"{bad}\"{hint}"
            ));
        }
    }
    for (key, field) in properties(spec).into_iter().flatten() {
        let Some(v) = args.get(key) else { continue };
        if let Some(issue) = first_issue(field, v, key) {
            return Err(format!(
                "Input validation error: Invalid arguments for tool {name}: {issue}"
            ));
        }
    }
    Ok(())
}

// --- credentials

/// Agent id arguments that only name another agent: a compound credential there is stripped, never verified or stored.
const TARGET_AGENT_ARGS: [&str; 2] = ["toAgentId", "assignedAgentId"];

/// `stripAgentCredentials`: `agentId` becomes the plain id and its secret a presented credential; `toAgentId` /
/// `assignedAgentId` are only stripped.
pub fn strip_agent_credentials(mut args: Args) -> (Args, Option<PresentedAgentCredential>) {
    let mut credential = None;
    if let Some(Value::String(v)) = args.get("agentId")
        && let Some((id, secret)) = split_agent_credential(v)
    {
        credential = Some(PresentedAgentCredential {
            agent_id: Some(id.to_string()),
            secret: secret.to_string(),
            source: CredentialSource::Argument,
        });
        let id = id.to_string();
        args.insert("agentId".into(), Value::String(id));
    }
    for key in TARGET_AGENT_ARGS {
        if let Some(Value::String(v)) = args.get(key)
            && let Some((id, _)) = split_agent_credential(v)
        {
            let id = id.to_string();
            args.insert(key.into(), Value::String(id));
        }
    }
    (args, credential)
}

// --- project guards

/// Arg name -> the access kind of the id it carries.
const ARG_KINDS: [(&str, AccessKind); 8] = [
    ("projectId", AccessKind::Project),
    ("taskId", AccessKind::Task),
    ("subtaskId", AccessKind::Subtask),
    ("criterionId", AccessKind::Criterion),
    ("questionId", AccessKind::Question),
    ("documentId", AccessKind::Document),
    ("commentId", AccessKind::Comment),
    ("agentId", AccessKind::Agent),
];

/// Task-scoped id args: a write naming one of these with an agentId must come from an agent of the task's project.
const TASK_SCOPED_ARGS: [&str; 6] = [
    "taskId",
    "subtaskId",
    "criterionId",
    "questionId",
    "documentId",
    "commentId",
];

/// Tools that only read: they stay open across projects (CONTRACT "Project scoping of agent writes").
const READ_TOOLS: [&str; 7] = [
    "get_task",
    "list_comments",
    "list_documents",
    "get_document",
    "wait_for_answer",
    "list_reservations",
    "recall",
];

fn kind_of(key: &str) -> Option<AccessKind> {
    ARG_KINDS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, kind)| *kind)
}

fn str_arg<'a>(args: &'a Args, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// `guardArgs`: NotFound when any id argument names a resource of a project the request's user cannot see.
async fn guard_args(services: &Services, args: &Args) -> Result<(), AwmError> {
    let access = services.get::<AccessService>();
    for (key, kind) in ARG_KINDS {
        if let Some(value) = str_arg(args, key) {
            let mut c = services.ctx().db.pool().acquire().await?;
            access.assert_resource(&mut c, kind, value, None).await?;
        }
    }
    for (kind, value) in bulk_ids(args) {
        let mut c = services.ctx().db.pool().acquire().await?;
        access.assert_resource(&mut c, kind, value, None).await?;
    }
    Ok(())
}

/// Arg name -> the access kind of the ids in its list: guarded like the single-id argument.
const BULK_ARG_KINDS: [(&str, AccessKind); 3] = [
    ("subtaskIds", AccessKind::Subtask),
    ("criterionIds", AccessKind::Criterion),
    ("criteriaDone", AccessKind::Criterion),
];

fn bulk_ids(args: &Args) -> impl Iterator<Item = (AccessKind, &str)> {
    BULK_ARG_KINDS.iter().flat_map(|(key, kind)| {
        args.get(*key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|id| (*kind, id))
    })
}

/// `guardAgentProject`: a write with an agentId and a task-scoped id of another project is refused with the same
/// Conflict as claim_task. Unknown ids and unknown agents pass through (the handler answers them).
async fn guard_agent_project(services: &Services, tool: &str, args: &Args) -> Result<(), AwmError> {
    if READ_TOOLS.contains(&tool) {
        return Ok(());
    }
    let (agents, access) = (
        services.get::<AgentsService>(),
        services.get::<AccessService>(),
    );
    let Some(agent_id) = str_arg(args, "agentId") else {
        return Ok(());
    };
    if agents.get(agent_id).await?.is_none() {
        return Ok(());
    }
    let mut targets: Vec<(AccessKind, String)> = TASK_SCOPED_ARGS
        .iter()
        .filter_map(|key| Some((kind_of(key)?, str_arg(args, key)?.to_owned())))
        .collect();
    targets.extend(bulk_ids(args).map(|(kind, id)| (kind, id.to_owned())));
    // Bulk `taskIds` (update_task / release_task) get the same check per id; refs may be keys.
    if let Some(refs) = args.get("taskIds").and_then(Value::as_array) {
        let tasks = services.get::<TasksService>();
        for r in refs.iter().filter_map(Value::as_str) {
            if let Ok(id) = tasks.resolve_ref(r).await {
                targets.push((AccessKind::Task, id));
            }
        }
    }
    for (kind, value) in targets {
        let value = value.as_str();
        let project = {
            let mut c = services.ctx().db.pool().acquire().await?;
            access.project_of(&mut c, kind, value).await?
        };
        if let Some(project_id) = project {
            agents.assert_in_project(agent_id, &project_id).await?;
        }
    }
    Ok(())
}

// --- agentControl

/// `agentControlField`: only for a paused or stopping agent (stop wins).
pub fn agent_control_field(agent: &Agent) -> Option<Value> {
    if agent.stop_requested_at.is_some() {
        return Some(json!({"stopRequested": true, "stopReason": agent.stop_reason}));
    }
    agent.paused_at.as_ref().map(
        |_| json!({"paused": true, "pauseReason": agent.pause_reason, "pausedBy": agent.paused_by}),
    )
}

/// `agentControlLine`: the first text line of a result that carries `agentControl`.
pub fn agent_control_line(control: &Value) -> String {
    let text = |k: &str| control.get(k).and_then(Value::as_str).map(str::to_owned);
    if control.get("stopRequested").is_some() {
        let reason = text("stopReason")
            .map(|r| format!(" ({r})"))
            .unwrap_or_default();
        return format!(
            "AWM: a human asked you to finish and hand back{reason}. Record your state (update_subtask / add_note), hand the task back with release_task and a note, start nothing new and close this turn."
        );
    }
    let by = text("pausedBy")
        .map(|b| format!(" by {b}"))
        .unwrap_or_default();
    let reason = text("pauseReason")
        .map(|r| format!(" ({r})"))
        .unwrap_or_default();
    format!(
        "AWM: you are PAUSED{by}{reason}. Finish this call, start no new work and claim nothing; tell the user and wait until a human resumes you."
    )
}

/// `withAgentControl`: a first text block with the notice and, on a success, the field in `structuredContent` (the JSON
/// text block that mirrors it is rewritten to match).
pub fn with_agent_control(mut result: CallToolResult, control: Value) -> CallToolResult {
    let notice = ContentBlock::text(agent_control_line(&control));
    match result.structured_content.take() {
        Some(Value::Object(mut sc)) => {
            sc.insert("agentControl".into(), control);
            let sc = Value::Object(sc);
            result.content = vec![notice, ContentBlock::text(sc.to_string())];
            result.structured_content = Some(sc);
        }
        other => {
            result.structured_content = other;
            result.content.insert(0, notice);
        }
    }
    result
}

// --- the call

fn failure(e: ToolError, tool: &str) -> CallToolResult {
    match e {
        ToolError::Domain(AwmError::Internal(detail)) => {
            eprintln!("mcp tool {tool}: internal error: {detail}");
            fail("Internal server error")
        }
        // Node's `toFailure` of a ZodError.
        ToolError::Domain(AwmError::Validation(issues)) => {
            fail(awm_shared::errors::mcp_invalid_input_text(&issues))
        }
        ToolError::Domain(e) => fail(e.message()),
        ToolError::Invalid(m) => invalid_params(&format!(
            "Input validation error: Invalid arguments for tool {tool}: {m}"
        )),
        ToolError::Result(r) => *r,
    }
}

/// Runs one `tools/call` (see the module doc for the order). Never fails: every error is an `isError` result.
pub async fn call_tool(
    services: Arc<Services>,
    caller: McpCaller,
    spec: Option<Arc<ToolSpec>>,
    name: &str,
    args: Option<Map<String, Value>>,
    cancel: CancellationToken,
) -> CallToolResult {
    let Some(spec) = spec else {
        return invalid_params(&format!("Tool {name} not found"));
    };
    let args = match properties(&spec) {
        Some(shape) => normalize_args(shape, args.unwrap_or_default()),
        None => args.unwrap_or_default(),
    };
    if let Err(m) = validate(&spec, &args) {
        return invalid_params(&m);
    }
    let (args, credential) = strip_agent_credentials(args);
    let McpCaller {
        user,
        agent_request,
    } = caller;
    run_as_user(
        user,
        run_with_agent_request(agent_request, async move {
            let run = run_checked(&services, &spec, name, args, credential, cancel).await;
            run.unwrap_or_else(|e| failure(e, name))
        }),
    )
    .await
}

async fn run_checked(
    services: &Arc<Services>,
    spec: &ToolSpec,
    name: &str,
    mut args: Args,
    credential: Option<PresentedAgentCredential>,
    cancel: CancellationToken,
) -> Result<CallToolResult, ToolError> {
    let agents = services.get::<AgentsService>();
    // The acting agent is verified for every tool but register_agent.
    if name != "register_agent"
        && let Some(agent_id) = str_arg(&args, "agentId")
    {
        let wh = AgentAuthWhere {
            transport: Transport::Mcp,
            route: name.to_string(),
        };
        let extra: Vec<PresentedAgentCredential> = credential.into_iter().collect();
        services
            .get::<AgentAuthService>()
            .enforce(agent_id, &wh, &extra)
            .await?;
    }
    if spec.has_input {
        for (alias, canon) in arg_aliases(name) {
            if !args.contains_key(*canon)
                && let Some(v) = args.get(*alias).cloned()
            {
                args.insert((*canon).into(), v);
            }
            args.remove(*alias);
            if !args.contains_key(*canon) {
                return Err(AwmError::InvalidInput(missing_arg_message(name, canon)).into());
            }
        }
        if spec.defaults_project && !args.contains_key("projectId") {
            let Some(agent_id) = str_arg(&args, "agentId") else {
                return Err(AwmError::InvalidInput("Pass projectId or agentId".into()).into());
            };
            let project_id = agents.must_get(agent_id).await?.project_id;
            args.insert("projectId".into(), Value::String(project_id));
        }
        if let Some(Value::String(t)) = args.get("taskId").cloned() {
            args.insert(
                "taskId".into(),
                Value::String(services.get::<TasksService>().resolve_ref(&t).await?),
            );
        }
        guard_args(services, &args).await?;
        guard_agent_project(services, name, &args).await?;
    }
    let Some(handler) = &spec.handler else {
        return Ok(fail(format!(
            "The Rust server has not ported the tool {name} yet."
        )));
    };
    let agent_id = str_arg(&args, "agentId").map(str::to_owned);
    let ctx = ToolCtx {
        services: services.clone(),
        tool: name.to_string(),
        agent_id: agent_id.clone(),
        cancel,
    };
    let result = match handler(ctx, args).await {
        Ok(data) => ok(data),
        Err(e) => failure(e, name),
    };
    if let Some(id) = agent_id
        && let Some(control) = agents
            .get(&id)
            .await?
            .as_ref()
            .and_then(agent_control_field)
    {
        return Ok(with_agent_control(result, control));
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
