//! MCP tools of the `checks` group (AWM-750): report_check.

use super::tasks::{actor, at, str_arg};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use awm_core::services::checks::ChecksService;
use awm_shared::model_b::{ReportCheckInput, validate_report_check_input};
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![("report_check", tool(report_check))]
}

async fn report_check(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    let i: ReportCheckInput = input(&a)?;
    validate_report_check_input(&i).map_err(at(&a))?;
    let r = c
        .services
        .get::<ChecksService>()
        .report(&task_id, i, &actor(&c))
        .await?;
    Ok(json!({"ok": true, "check": r.check, "flaky": r.flaky}))
}
