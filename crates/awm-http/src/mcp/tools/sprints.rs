//! MCP tools of the `sprints` group (AWM-752): list_sprints, set_sprint, complete_sprint.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::errors::AwmError;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::sprints::{SprintsService, days_left_utc};
use awm_shared::model_b::{
    CompleteSprintInput, SetSprintInput, SprintCarryOver, SprintState, validate_set_sprint_input,
    validate_sprint_name, validate_sprint_ref,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_sprints", tool(list_sprints)),
        ("set_sprint", tool(set_sprint)),
        ("complete_sprint", tool(complete_sprint)),
    ]
}

fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    }
}

async fn touch(c: &ToolCtx) -> Result<(), ToolError> {
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    Ok(())
}

/// A JS number: whole values print without `.0`.
fn num(v: Option<f64>) -> Value {
    match v {
        Some(f) if f.is_finite() && f.fract() == 0.0 && f.abs() < 9e15 => json!(f as i64),
        Some(f) => json!(f),
        None => Value::Null,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    project_id: String,
}

async fn list_sprints(c: ToolCtx, a: Args) -> ToolResult {
    let i: Project = input(&a)?;
    touch(&c).await?;
    let svc = c.services.get::<SprintsService>();
    let all = svc.list(&i.project_id).await?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let open = all
        .iter()
        .filter(|s| s.sprint.state != SprintState::Completed);
    let done = all
        .iter()
        .filter(|s| s.sprint.state == SprintState::Completed)
        .take(5);
    let shown: Vec<Value> = open
        .chain(done)
        .map(|s| {
            let sp = &s.sprint;
            let mut o = Map::new();
            o.insert("name".into(), json!(sp.name));
            o.insert("state".into(), json!(sp.state));
            o.insert("goal".into(), json!(sp.goal));
            o.insert("startDate".into(), json!(sp.start_date));
            o.insert("endDate".into(), json!(sp.end_date));
            if sp.state == SprintState::Active {
                o.insert(
                    "daysLeft".into(),
                    json!(days_left_utc(&sp.end_date, now_ms)),
                );
            }
            o.insert("stats".into(), json!(s.stats));
            Value::Object(o)
        })
        .collect();
    let v = svc.velocity(&i.project_id).await?;
    Ok(json!({
        "sprints": shown,
        "velocity": { "completedSprints": v.sprints.len(), "averageDoneMinutes": v.average_done_minutes },
    }))
}

async fn set_sprint(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetSprintInput = input(&a)?;
    validate_set_sprint_input(&i).map_err(|e| {
        // zod names the first failing field: the first one whose reset changes the verdict.
        let r = Err(e.clone());
        let (mut a, mut b, mut c, mut d, mut f) =
            (i.clone(), i.clone(), i.clone(), i.clone(), i.clone());
        (a.name, b.goal, c.start_date, d.end_date, f.capacity_hours) =
            ("x".into(), None, None, None, None);
        let f = [
            (a, "name"),
            (b, "goal"),
            (c, "startDate"),
            (d, "endDate"),
            (f, "capacityHours"),
        ]
        .into_iter()
        .find(|(v, _)| validate_set_sprint_input(v) != r)
        .map_or("projectId", |(_, f)| f);
        ToolError::Invalid(format!("{e} at {f}"))
    })?;
    let (s, created) = c
        .services
        .get::<SprintsService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    Ok(json!({
        "name": s.name,
        "state": s.state,
        "goal": s.goal,
        "startDate": s.start_date,
        "endDate": s.end_date,
        "capacityHours": num(s.capacity_hours),
        "created": created,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Complete {
    project_id: String,
    name: Option<String>,
    open_tasks: SprintCarryOver,
    to_sprint: Option<String>,
}

async fn complete_sprint(c: ToolCtx, a: Args) -> ToolResult {
    let i: Complete = input(&a)?;
    if let Some(n) = &i.name {
        validate_sprint_name(n).map_err(|e| ToolError::Invalid(format!("{e} at name")))?;
    }
    if let Some(n) = &i.to_sprint {
        validate_sprint_ref(n).map_err(|e| ToolError::Invalid(format!("{e} at toSprint")))?;
    }
    touch(&c).await?;
    let svc = c.services.get::<SprintsService>();
    let sprint = match &i.name {
        Some(n) => svc.must_get_by_name(&i.project_id, n).await?,
        None => svc.active(&i.project_id).await?.ok_or_else(|| {
            AwmError::NotFound("No active sprint in this project (pass name)".into())
        })?,
    };
    if i.open_tasks == SprintCarryOver::Move && i.to_sprint.is_none() {
        return Err(
            AwmError::InvalidInput("toSprint is required when openTasks is move".into()).into(),
        );
    }
    let target = match &i.to_sprint {
        Some(n) => Some(svc.must_get_by_name(&i.project_id, n).await?),
        None => None,
    };
    let result = svc
        .complete(
            &sprint.id,
            CompleteSprintInput {
                open_tasks: i.open_tasks,
                to_sprint_id: target.as_ref().map(|t| t.id.clone()),
            },
            &actor(&c),
        )
        .await?;
    let stats = match &result.sprint.completed_stats {
        Some(cs) => json!(cs),
        None => json!(result.sprint.stats),
    };
    Ok(json!({
        "name": result.sprint.sprint.name,
        "stats": stats,
        "moved": result.moved.len(),
        "toSprint": target.map(|t| t.name),
    }))
}
