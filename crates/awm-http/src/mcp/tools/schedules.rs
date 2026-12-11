//! MCP tools of the `schedules` group (AWM-752): list_schedules, set_schedule, run_schedule, delete_schedule.

use super::tasks::{actor, at, touch};
use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::schedules::SchedulesService;
use awm_core::services::tasks::TasksService;
use awm_shared::helpers::cron::{cron_problem, is_valid_time_zone};
use awm_shared::model_b::{Schedule, SetScheduleInput, validate_set_schedule_input};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_schedules", tool(list_schedules)),
        ("set_schedule", tool(set_schedule)),
        ("run_schedule", tool(run_schedule)),
        ("delete_schedule", tool(delete_schedule)),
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

/// Node `scheduleResult`.
fn schedule_result(s: &Schedule) -> Value {
    json!({
        "name": s.name, "cron": s.cron, "timezone": s.timezone, "title": s.title,
        "description": s.description, "template": s.template, "milestone": s.milestone,
        "labels": s.labels, "enabled": s.enabled, "nextRunAt": s.next_run_at,
        "lastRunAt": s.last_run_at, "lastTaskId": s.last_task_id,
        "consecutiveFailures": s.consecutive_failures, "lastError": s.last_error,
    })
}

async fn list_schedules(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectOnly = input(&a)?;
    touch(&c).await?;
    let list = c
        .services
        .get::<SchedulesService>()
        .list(&i.project_id)
        .await?;
    Ok(json!({ "schedules": list.iter().map(schedule_result).collect::<Vec<_>>() }))
}

async fn set_schedule(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetScheduleInput = input(&a)?;
    validate_set_schedule_input(&i).map_err(at(&a))?;
    // zod refinements of Node's input schema (the service would word these differently).
    if let Some(p) = i.cron.as_deref().and_then(cron_problem) {
        return Err(ToolError::Invalid(format!("{p} at cron")));
    }
    if i.timezone
        .as_deref()
        .is_some_and(|z| !is_valid_time_zone(z))
    {
        return Err(ToolError::Invalid(
            "Unknown time zone (use an IANA name such as UTC or Europe/Warsaw) at timezone".into(),
        ));
    }
    let (s, created) = c
        .services
        .get::<SchedulesService>()
        .upsert_by_name(i, &actor(&c))
        .await?;
    let mut o = schedule_result(&s);
    o["created"] = json!(created);
    Ok(o)
}

async fn run_schedule(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectName = input(&a)?;
    let r = c
        .services
        .get::<SchedulesService>()
        .run_now_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    let task = c
        .services
        .get::<TasksService>()
        .must_get(&r.task_id, Default::default())
        .await?;
    Ok(json!({
        "name": r.schedule.name, "taskId": r.task_id, "title": task.task.title,
        "lastRunAt": r.schedule.last_run_at, "nextRunAt": r.schedule.next_run_at,
    }))
}

async fn delete_schedule(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectName = input(&a)?;
    let s = c
        .services
        .get::<SchedulesService>()
        .delete_by_name(&i.project_id, &i.name, &actor(&c))
        .await?;
    Ok(json!({ "deleted": s.name }))
}
