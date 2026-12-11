//! MCP tools of the `tasks` group (AWM-750): list_tasks, get_task, create_task, create_tasks, update_task, claim_task, release_task, restore_task, clone_task, link_tasks, unlink_tasks.
//! A tool ticket fills this file only (docs/plans/rust-mcp-tools.md); the tools are already listed by `tools/list`.

use crate::mcp::registry::ToolFn;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    Vec::new()
}
