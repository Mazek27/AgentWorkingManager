//! MCP tools of the `links` group (AWM-750): add_links.

use super::tasks::{actor, at, check_links, str_arg};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::links_ack;
use awm_core::errors::AwmError;
use awm_core::services::tasks::AddLinksOptions;
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::CommitMetaSource;
use awm_shared::model_c::{AddLinksInput, validate_add_links_input};
use serde_json::Value;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![("add_links", tool(add_links))]
}

async fn add_links(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    // `prSource` is the plugin's REST-only field: not in the MCP shape.
    a.remove("prSource");
    let any = ["files", "commits", "prs"]
        .iter()
        .any(|k| matches!(a.get(*k), Some(Value::Array(l)) if !l.is_empty()));
    if !any {
        return Err(AwmError::InvalidInput(
            "add_links: provide files, commits or prs (at least one non-empty list). Example: {\"taskId\":\"AWM-12\",\"commits\":[\"abc1234\"],\"files\":[\"src/x.ts\"],\"agentId\":\"...\"}".into(),
        )
        .into());
    }
    let i: AddLinksInput = input(&a)?;
    validate_add_links_input(&i).map_err(at(&a))?;
    check_links(i.files.as_deref(), i.commits.as_deref(), i.prs.as_deref())?;
    let r = c
        .services
        .get::<TasksService>()
        .add_links(
            &task_id,
            &i,
            &actor(&c),
            &AddLinksOptions {
                commit_meta_source: Some(CommitMetaSource::Manual),
                ..Default::default()
            },
        )
        .await?;
    Ok(links_ack(&r))
}
