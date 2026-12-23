//! MCP tools of the `identity` group (AWM-749, the worked example of docs/plans/rust-mcp-tools.md): `register_agent` and
//! `list_projects`. `set_agent_description` too.
//!
//! The pattern: an `async fn(ToolCtx, Args) -> ToolResult` per tool, registered by name in `tools()`; the arguments come
//! in as a serde input struct (`input`), the services from `ctx.services`, the result is the tool's JSON object.

use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::cap_register_result;
use awm_core::services::access::AccessService;
use awm_core::services::agents::{AgentsService, RegisterOptions, register_agent_result};
use awm_core::services::projects::ProjectsService;
use awm_shared::model_a::validate_agent_description;
use awm_shared::model_b::{RegisterAgentInput, validate_register_agent_input};
use serde_json::{Value, json};

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("register_agent", tool(register_agent)),
        ("list_projects", tool(list_projects)),
        ("set_agent_description", tool(set_agent_description)),
    ]
}

/// `register_agent`: registers or refreshes the agent. `parentAgentId` stays REST-only (agents never set it: the
/// shape of the MCP input has no room for it, and zod drops unknown keys).
async fn register_agent(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("parentAgentId");
    let input: RegisterAgentInput = input(&a)?;
    validate_register_agent_input(&input).map_err(super::tasks::at(&a))?;
    let protocol_version = input.protocol_version;
    let registered = c
        .services
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await?;
    let mut result = json!(register_agent_result(&registered, protocol_version));
    // claimableTasks are list items: no custom field values (get_task has them). Like REST, Node writes `appType`,
    // `appTypeId` and `budgetUsd` as `null` on them (found by the shadow run on a copy of the live database).
    if let Some(Value::Array(tasks)) = result.get_mut("claimableTasks") {
        for t in tasks.iter_mut().filter_map(Value::as_object_mut) {
            t.shift_remove("fields");
            for k in ["appType", "appTypeId", "budgetUsd"] {
                t.entry(k).or_insert(Value::Null);
            }
        }
    }
    if let Value::Object(o) = &mut result {
        cap_register_result(o);
    }
    Ok(result)
}

/// `list_projects`: the projects the request's user may see, with task counts per status.
async fn list_projects(c: ToolCtx, _a: Args) -> ToolResult {
    let projects = c.services.get::<ProjectsService>().list().await?;
    let mut conn = c
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(awm_core::errors::AwmError::from)?;
    let visible = c
        .services
        .get::<AccessService>()
        .filter_visible(&mut conn, projects, |p| p.project.id.as_str(), None)
        .await?;
    Ok(json!({ "projects": visible }))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetDescription {
    agent_id: String,
    description: Option<String>,
}

/// `set_agent_description`: what the agent says it is doing (trimmed, 1..=140 characters, at most two sentences);
/// `null` clears it. The result is the agent.
async fn set_agent_description(c: ToolCtx, a: Args) -> ToolResult {
    let i: SetDescription = input(&a)?;
    let description = i.description.map(|d| d.trim().to_owned());
    if let Some(d) = &description {
        validate_agent_description(d).map_err(|e| e.at("description"))?;
    }
    let agent = c
        .services
        .get::<AgentsService>()
        .update_description(&i.agent_id, description.as_deref(), Some(&i.agent_id))
        .await?;
    Ok(json!(agent))
}
