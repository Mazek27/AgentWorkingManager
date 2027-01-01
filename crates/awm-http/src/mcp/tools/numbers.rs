//! MCP tools of the `numbers` group (AWM-751): reserve_number.

use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use awm_core::services::context::Actor;
use awm_core::services::counters::CountersService;
use awm_shared::model_d::{ReserveNumberInput, validate_reserve_number};
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![("reserve_number", tool(reserve_number))]
}

async fn reserve_number(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: ReserveNumberInput = input(&a)?;
    validate_reserve_number(&i)?;
    let actor = Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    };
    let r = c
        .services
        .get::<CountersService>()
        .reserve(&actor, i)
        .await?;
    Ok(json!(r))
}
