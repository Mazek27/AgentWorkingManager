//! MCP tools of the `recall` group (AWM-752): recall. Keyword search only (ADR-8): `hybrid` falls back to fts, as Node
//! with `AWM_EMBED=off`.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use crate::mcp::related::{RECALL_CONTEXT_CHARS, to_recall_hits};
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::agents::AgentsService;
use awm_core::services::search::SearchService;
use awm_shared::model_d::{SearchKind, SearchMode, SearchQuery};
use serde::Deserialize;
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![("recall", tool(recall))]
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    query: String,
    project_id: Option<String>,
    kinds: Option<Vec<SearchKind>>,
    limit: Option<i64>,
}

async fn recall(c: ToolCtx, a: Args) -> ToolResult {
    let i: Input = input(&a)?;
    let bad = |m: &str, f: &str| ToolError::Invalid(format!("{m} at {f}"));
    let n = i.query.trim().chars().count();
    if n < 1 {
        return Err(bad(
            "Too small: expected string to have >=1 characters",
            "query",
        ));
    }
    if n > 200 {
        return Err(bad(
            "Too big: expected string to have <=200 characters",
            "query",
        ));
    }
    if i.limit.is_some_and(|l| l < 1) {
        return Err(bad("Too small: expected number to be >=1", "limit"));
    }
    if i.limit.is_some_and(|l| l > 20) {
        return Err(bad("Too big: expected number to be <=20", "limit"));
    }
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    let access = c.services.get::<AccessService>();
    let mut conn = c
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    if let Some(p) = &i.project_id {
        access
            .assert_resource(&mut conn, AccessKind::Project, p, None)
            .await?;
    }
    let visible = access.visible_project_ids(&mut conn, None).await?;
    drop(conn);
    let q = SearchQuery {
        q: i.query.trim().to_owned(),
        limit: i.limit.unwrap_or(8) as u32,
        project_id: i.project_id,
        mode: SearchMode::Hybrid,
        kinds: i.kinds.filter(|k| !k.is_empty()),
    };
    let search = c.services.get::<SearchService>();
    let mut found = search.search_hybrid(&q, &visible, false).await?;
    // Natural-language queries rarely match every word: no hit for all words retries with any word.
    if found.results.is_empty() {
        found = search.search_hybrid(&q, &visible, true).await?;
    }
    let hits = to_recall_hits(&c.services, found.results, RECALL_CONTEXT_CHARS).await;
    Ok(json!({ "mode": found.mode, "hits": hits }))
}

#[cfg(test)]
#[path = "recall_tests.rs"]
mod tests;
