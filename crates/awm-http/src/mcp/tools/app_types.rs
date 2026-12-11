//! MCP tools of the `app_types` group (AWM-752): list_app_types, set_app_type, delete_app_type.
//! A tool ticket fills this file only (docs/plans/rust-mcp-tools.md); the tools are already listed by `tools/list`.

use crate::mcp::registry::ToolFn;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    Vec::new()
}
