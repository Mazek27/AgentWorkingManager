//! MCP tools of the `documents` group (AWM-751): attach_document, list_documents, get_document.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::errors::AwmError;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::documents::DocumentsService;
use awm_shared::model_b::{
    AttachDocumentInput, DocumentChunk, GetDocumentMcpInput, validate_attach_document_mcp_input,
    validate_get_document_mcp_input,
};
use serde::Deserialize;
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("attach_document", tool(attach_document)),
        ("list_documents", tool(list_documents)),
        ("get_document", tool(get_document)),
    ]
}

async fn touch(c: &ToolCtx) -> Result<(), ToolError> {
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attach {
    task_id: String,
    #[serde(flatten)]
    rest: AttachDocumentInput,
}

async fn attach_document(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: Attach = input(&a)?;
    validate_attach_document_mcp_input(&i.rest).map_err(ToolError::Invalid)?;
    let actor = Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        replayed: false,
    };
    let r = c
        .services
        .get::<DocumentsService>()
        .attach(&i.task_id, i.rest, &actor)
        .await?;
    Ok(json!(r))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    task_id: String,
    subtask_id: Option<String>,
}

async fn list_documents(c: ToolCtx, a: Args) -> ToolResult {
    let i: List = input(&a)?;
    touch(&c).await?;
    let documents = c
        .services
        .get::<DocumentsService>()
        .list(&i.task_id, i.subtask_id.as_deref())
        .await?;
    Ok(json!({ "documents": documents }))
}

/// `get_document`: a window of the content in JS string units (UTF-16), never splitting a surrogate pair.
async fn get_document(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: GetDocumentMcpInput = input(&a)?;
    validate_get_document_mcp_input(&i).map_err(ToolError::Invalid)?;
    touch(&c).await?;
    let doc = c
        .services
        .get::<DocumentsService>()
        .get(&i.document_id, i.version)
        .await?;
    let units: Vec<u16> = doc.content.encode_utf16().collect();
    let total = units.len() as i64;
    if i.offset >= total {
        return Err(AwmError::Conflict(format!(
            "offset {} is past the end ({total} chars)",
            i.offset
        ))
        .into());
    }
    let mut end = (i.offset + i.max_chars).min(total);
    if end < total {
        let (last, next) = (units[end as usize - 1], units[end as usize]);
        if (0xd800..=0xdbff).contains(&last) && (0xdc00..=0xdfff).contains(&next) {
            end = if end - 1 > i.offset { end - 1 } else { end + 1 };
        }
    }
    let mut document = doc;
    document.content = String::from_utf16_lossy(&units[i.offset as usize..end as usize]);
    let chunk = DocumentChunk {
        document,
        offset: i.offset,
        total_chars: total,
        truncated: end < total,
        next_offset: (end < total).then_some(end),
    };
    Ok(json!(chunk))
}
