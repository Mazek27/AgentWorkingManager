//! MCP tools of the `leases` group (AWM-751): acquire_lease, renew_lease, release_lease.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::leases::{AcquireOptions, LeasesService};
use awm_shared::model_a::MCP_LONG_POLL_MAX_SEC;
use awm_shared::model_d::{
    AcquireLeaseInput, ReleaseLeaseInput, RenewLeaseInput, validate_acquire_lease,
    validate_release_lease, validate_renew_lease,
};
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("acquire_lease", tool(acquire_lease)),
        ("renew_lease", tool(renew_lease)),
        ("release_lease", tool(release_lease)),
    ]
}

/// The calling agent (the schema makes `agentId` required for these tools).
fn agent(c: &ToolCtx) -> Result<&str, ToolError> {
    c.agent_id
        .as_deref()
        .ok_or_else(|| ToolError::Invalid("agentId is required".into()))
}

fn strip(mut a: Args) -> Args {
    a.remove("agentId");
    a.remove("acquiredAt"); // REST only, like processBound
    a
}

/// `acquire_lease`: with `wait` the call long-polls up to `timeoutSec` (clamped to the MCP limit); a client that goes
/// away or a server that shuts down (`c.cancel`) ends it with the normal not-acquired result.
async fn acquire_lease(c: ToolCtx, a: Args) -> ToolResult {
    let mut i: AcquireLeaseInput = input(&strip(a))?;
    validate_acquire_lease(&i)?;
    i.timeout_sec = i.timeout_sec.min(MCP_LONG_POLL_MAX_SEC as u32);
    let cancel = c.cancel.clone();
    let opts = AcquireOptions {
        signal: Some(Box::pin(async move { cancel.cancelled().await })),
    };
    let r = c
        .services
        .get::<LeasesService>()
        .acquire(agent(&c)?, i, opts)
        .await?;
    Ok(json!(r))
}

async fn renew_lease(c: ToolCtx, a: Args) -> ToolResult {
    let mut i: RenewLeaseInput = input(&strip(a))?;
    i.process_bound = None; // REST only: an MCP call is the agent itself
    validate_renew_lease(&i)?;
    let r = c
        .services
        .get::<LeasesService>()
        .renew(agent(&c)?, i)
        .await?;
    Ok(json!(r))
}

async fn release_lease(c: ToolCtx, a: Args) -> ToolResult {
    let i: ReleaseLeaseInput = input(&strip(a))?;
    validate_release_lease(&i)?;
    let r = c
        .services
        .get::<LeasesService>()
        .release(agent(&c)?, i)
        .await?;
    Ok(json!(r))
}
