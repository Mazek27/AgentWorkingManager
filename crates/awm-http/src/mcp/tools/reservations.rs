//! MCP tools of the `reservations` group (AWM-751): reserve_paths, release_paths, list_reservations, release_reservation.
//! A tool ticket fills this file only (docs/plans/rust-mcp-tools.md); the tools are already listed by `tools/list`.

use crate::mcp::registry::ToolFn;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    Vec::new()
}
