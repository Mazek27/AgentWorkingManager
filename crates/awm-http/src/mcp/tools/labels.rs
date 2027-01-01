//! MCP tools of the `labels` group (AWM-752): list_labels, set_label, delete_label.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::labels::LabelsService;
use awm_shared::model_a::{SetLabelInput, validate_set_label_input};
use serde::Deserialize;
use serde_json::json;

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_labels", tool(list_labels)),
        ("set_label", tool(set_label)),
        ("delete_label", tool(delete_label)),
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

async fn list_labels(c: ToolCtx, a: Args) -> ToolResult {
    let i: Project = input(&a)?;
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    let labels: Vec<_> = c
        .services
        .get::<LabelsService>()
        .list(&i.project_id)
        .await?
        .into_iter()
        .map(|l| json!({ "name": l.name, "color": l.color, "taskCount": l.task_count }))
        .collect();
    Ok(json!({ "labels": labels }))
}

async fn set_label(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetLabelInput = input(&a)?;
    validate_set_label_input(&i).map_err(|e| {
        let mut ok = i.clone();
        ok.name = "x".into();
        let f = if validate_set_label_input(&ok).is_ok() {
            "name"
        } else {
            "projectId"
        };
        ToolError::Invalid(format!("{e} at {f}"))
    })?;
    let (l, created) = c
        .services
        .get::<LabelsService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    Ok(json!({ "name": l.name, "color": l.color, "created": created }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Named {
    project_id: String,
    name: String,
}

async fn delete_label(c: ToolCtx, a: Args) -> ToolResult {
    let i: Named = input(&a)?;
    let l = c
        .services
        .get::<LabelsService>()
        .delete_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    Ok(json!({ "deleted": l.name }))
}
