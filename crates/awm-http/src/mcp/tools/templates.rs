//! MCP tools of the `templates` group (AWM-752): list_templates, set_template, delete_template.

use super::tasks::{actor, at, touch};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use awm_core::services::templates::TemplatesService;
use awm_shared::model_b::{SetTemplateInput, validate_set_template_input};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_templates", tool(list_templates)),
        ("set_template", tool(set_template)),
        ("delete_template", tool(delete_template)),
    ]
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectName {
    project_id: String,
    name: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOnly {
    project_id: String,
}

async fn list_templates(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectOnly = input(&a)?;
    touch(&c).await?;
    let list = c
        .services
        .get::<TemplatesService>()
        .list(&i.project_id)
        .await?;
    let templates: Vec<Value> = list
        .iter()
        .map(|t| {
            let mut o =
                json!({"name": t.name, "description": t.description, "subtasks": t.subtasks});
            if t.steps
                .iter()
                .any(|s| s.estimate.is_some() || s.model.is_some())
            {
                o["steps"] = json!(t.steps);
            }
            o["labels"] = json!(t.labels);
            if t.task_description.is_some() {
                o["taskDescription"] = json!(t.task_description);
            }
            if !t.criteria.is_empty() {
                o["criteria"] = json!(t.criteria);
            }
            if t.priority.is_some() {
                o["priority"] = json!(t.priority);
            }
            if t.estimate.is_some() {
                o["estimate"] = json!(t.estimate);
            }
            if let Some(x) = t.app_type.as_ref().filter(|x| !x.is_empty()) {
                o["appType"] = json!(x);
            }
            if !t.params.is_empty() {
                o["params"] = json!(t.params);
            }
            if !t.verification.is_empty() {
                o["verification"] = json!(t.verification);
            }
            o
        })
        .collect();
    Ok(json!({ "templates": templates }))
}

async fn set_template(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetTemplateInput = input(&a)?;
    validate_set_template_input(&i).map_err(at(&a))?;
    let (t, created) = c
        .services
        .get::<TemplatesService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    let mut o = json!({
        "name": t.name, "subtasks": t.subtasks, "steps": t.steps, "labels": t.labels,
        "taskDescription": t.task_description, "criteria": t.criteria,
        "priority": t.priority, "estimate": t.estimate,
    });
    if let Some(x) = t.app_type.as_ref().filter(|x| !x.is_empty()) {
        o["appType"] = json!(x);
    }
    o["params"] = json!(t.params);
    o["verification"] = json!(t.verification);
    o["created"] = json!(created);
    Ok(o)
}

async fn delete_template(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectName = input(&a)?;
    let t = c
        .services
        .get::<TemplatesService>()
        .delete_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    Ok(json!({ "deleted": t.name }))
}
