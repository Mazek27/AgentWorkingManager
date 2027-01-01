//! MCP tools of the `reservations` group (AWM-751): reserve_paths, release_paths, list_reservations,
//! release_reservation.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::errors::AwmError;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::counters::CountersService;
use awm_core::services::path_reservations::PathReservationsService;
use awm_shared::model_d::{
    ListReservationsInput, ReleasePathsInput, ReleaseReservationInput, ReservePathsInput,
    validate_list_reservations, validate_release_reservation,
};
use serde::Deserialize;
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("reserve_paths", tool(reserve_paths)),
        ("release_paths", tool(release_paths)),
        ("list_reservations", tool(list_reservations)),
        ("release_reservation", tool(release_reservation)),
    ]
}

fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    }
}

/// The calling agent's project (Node: `agents.get` or NotFound).
async fn project_of(c: &ToolCtx) -> Result<String, ToolError> {
    let id = c
        .agent_id
        .as_deref()
        .ok_or_else(|| ToolError::Invalid("agentId is required".into()))?;
    let agent = c.services.get::<AgentsService>().get(id).await?;
    Ok(agent
        .ok_or_else(|| AwmError::not_found("Agent", id, None))?
        .project_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WithTask<T> {
    task_id: String,
    #[serde(flatten)]
    rest: T,
}

async fn reserve_paths(c: ToolCtx, a: Args) -> ToolResult {
    let i: WithTask<ReservePathsInput> = input(&a)?;
    let r = c
        .services
        .get::<PathReservationsService>()
        .reserve(&i.task_id, i.rest, &actor(&c))
        .await?;
    Ok(json!(r))
}

async fn release_paths(c: ToolCtx, a: Args) -> ToolResult {
    let i: WithTask<ReleasePathsInput> = input(&a)?;
    let released = c
        .services
        .get::<PathReservationsService>()
        .release(&i.task_id, i.rest, &actor(&c))
        .await?;
    Ok(json!({ "released": released }))
}

async fn list_reservations(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: ListReservationsInput = input(&a)?;
    validate_list_reservations(&i)?;
    let project_id = project_of(&c).await?;
    let r = c
        .services
        .get::<CountersService>()
        .list(
            &project_id,
            i.counter.as_deref(),
            i.include_released.unwrap_or(false),
        )
        .await?;
    Ok(json!(r))
}

async fn release_reservation(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: ReleaseReservationInput = input(&a)?;
    validate_release_reservation(&i)?;
    let project_id = project_of(&c).await?;
    let counters = c.services.get::<CountersService>();
    match counters.get(&i.reservation_id).await? {
        Some(r) if r.project_id == project_id => {}
        _ => return Err(AwmError::not_found("Reservation", &i.reservation_id, None).into()),
    }
    Ok(json!(
        counters.release(&actor(&c), &i.reservation_id).await?
    ))
}
