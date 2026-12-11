//! MCP tools of the `schedules` group (AWM-752): list_schedules, set_schedule, run_schedule, delete_schedule.
//! A tool ticket fills this file only (docs/plans/rust-mcp-tools.md); the tools are already listed by `tools/list`.

use crate::mcp::registry::ToolFn;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    Vec::new()
}
