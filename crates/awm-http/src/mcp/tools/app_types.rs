//! MCP tools of the `app_types` group (AWM-752): list_app_types, set_app_type, delete_app_type.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::app_types::AppTypesService;
use awm_core::services::context::Actor;
use awm_shared::model_a::{SetAppTypeInput, validate_set_app_type_input};
use serde::Deserialize;
use serde_json::json;

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_app_types", tool(list_app_types)),
        ("set_app_type", tool(set_app_type)),
        ("delete_app_type", tool(delete_app_type)),
    ]
}

fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    project_id: String,
}

async fn list_app_types(c: ToolCtx, a: Args) -> ToolResult {
    let i: Project = input(&a)?;
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    let types: Vec<_> = c
        .services
        .get::<AppTypesService>()
        .list(&i.project_id)
        .await?
        .into_iter()
        .map(|t| {
            json!({
                "name": t.name, "color": t.color,
                "taskCount": t.task_count, "milestoneCount": t.milestone_count,
            })
        })
        .collect();
    Ok(json!({ "appTypes": types }))
}

async fn set_app_type(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetAppTypeInput = input(&a)?;
    validate_set_app_type_input(&i).map_err(|e| {
        let mut ok = i.clone();
        ok.name = "x".into();
        let f = if validate_set_app_type_input(&ok).is_ok() {
            "name"
        } else {
            "projectId"
        };
        ToolError::Invalid(format!("{e} at {f}"))
    })?;
    let (t, created) = c
        .services
        .get::<AppTypesService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    Ok(json!({ "name": t.name, "color": t.color, "created": created }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Named {
    project_id: String,
    name: String,
}

async fn delete_app_type(c: ToolCtx, a: Args) -> ToolResult {
    let i: Named = input(&a)?;
    let t = c
        .services
        .get::<AppTypesService>()
        .delete_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    Ok(json!({ "deleted": t.name }))
}
