//! MCP tools of the `milestones` group (AWM-752): list_milestones, set_milestone, delete_milestone.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::app_types::AppTypesService;
use awm_core::services::context::Actor;
use awm_core::services::milestones::MilestonesService;
use awm_shared::model_b::{
    SetMilestoneInput, validate_milestone_name, validate_set_milestone_input,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_milestones", tool(list_milestones)),
        ("set_milestone", tool(set_milestone)),
        ("delete_milestone", tool(delete_milestone)),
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

async fn list_milestones(c: ToolCtx, a: Args) -> ToolResult {
    let i: Project = input(&a)?;
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    let svc = c.services.get::<MilestonesService>();
    let forecasts = svc.forecast_summaries(&i.project_id, None).await?;
    let type_names: std::collections::HashMap<String, String> = c
        .services
        .get::<AppTypesService>()
        .list(&i.project_id)
        .await?
        .into_iter()
        .map(|t| (t.id, t.name))
        .collect();
    let mut out = Vec::new();
    for m in svc.list(&i.project_id).await? {
        let mm = &m.milestone;
        let mut o = Map::new();
        o.insert("name".into(), json!(mm.name));
        o.insert("description".into(), json!(mm.description));
        o.insert("dueDate".into(), json!(mm.due_date));
        // Node: `typeNames.get(id)`; the key is dropped when the type is gone.
        if let Some(n) = mm.app_type_id.as_ref().and_then(|id| type_names.get(id)) {
            o.insert("appType".into(), json!(n));
        }
        o.insert("taskCounts".into(), json!(m.task_counts));
        if let Some(Value::Object(f)) = forecasts.get(&mm.name.to_lowercase()).map(|f| json!(f)) {
            o.extend(f);
        }
        out.push(Value::Object(o));
    }
    Ok(json!({ "milestones": out }))
}

async fn set_milestone(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetMilestoneInput = input(&a)?;
    validate_set_milestone_input(&i).map_err(|e| {
        // zod names the first failing field: the first one whose reset changes the verdict.
        let r = Err(e.clone());
        let (mut a, mut b, mut c, mut d) = (i.clone(), i.clone(), i.clone(), i.clone());
        (a.name, b.description, c.due_date, d.app_type) = ("x".into(), None, None, None);
        let f = [
            (a, "name"),
            (b, "description"),
            (c, "dueDate"),
            (d, "appType"),
        ]
        .into_iter()
        .find(|(v, _)| validate_set_milestone_input(v) != r)
        .map_or("projectId", |(_, f)| f);
        ToolError::Invalid(format!("{e} at {f}"))
    })?;
    let (m, created) = c
        .services
        .get::<MilestonesService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    let mut o = Map::new();
    o.insert("name".into(), json!(m.name));
    o.insert("description".into(), json!(m.description));
    o.insert("dueDate".into(), json!(m.due_date));
    if let Some(id) = &m.app_type_id {
        let t = c.services.get::<AppTypesService>().must_get(id).await?;
        o.insert("appType".into(), json!(t.name));
    }
    o.insert("created".into(), json!(created));
    Ok(Value::Object(o))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Named {
    project_id: String,
    name: String,
}

async fn delete_milestone(c: ToolCtx, a: Args) -> ToolResult {
    let i: Named = input(&a)?;
    validate_milestone_name(&i.name).map_err(|e| ToolError::Invalid(format!("{e} at name")))?;
    let m = c
        .services
        .get::<MilestonesService>()
        .delete_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    Ok(json!({ "deleted": m.name }))
}
