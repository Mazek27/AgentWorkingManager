//! MCP tools of the `leases` group (AWM-751): acquire_lease, renew_lease, release_lease.
//! A tool ticket fills this file only (docs/plans/rust-mcp-tools.md); the tools are already listed by `tools/list`.

use crate::mcp::registry::ToolFn;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    Vec::new()
}
