//! MCP tools of the `comments` group (AWM-751): add_comment, list_comments, edit_comment, delete_comment.
//! (`react` lives in `messages.rs`.)

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::comments::CommentsService;
use awm_core::services::context::Actor;
use awm_shared::model_b::{
    AddCommentInput, EditCommentInput, ListCommentsQuery, validate_add_comment_input,
    validate_edit_comment_input, validate_list_comments_query,
};
use serde::Deserialize;
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("add_comment", tool(add_comment)),
        ("list_comments", tool(list_comments)),
        ("edit_comment", tool(edit_comment)),
        ("delete_comment", tool(delete_comment)),
    ]
}

fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        replayed: false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Add {
    task_id: String,
    body: String,
    reply_to: Option<String>,
}

async fn add_comment(c: ToolCtx, a: Args) -> ToolResult {
    let i: Add = input(&a)?;
    let input = AddCommentInput {
        body: i.body,
        parent_comment_id: i.reply_to,
    };
    validate_add_comment_input(&input).map_err(ToolError::Invalid)?;
    let r = c
        .services
        .get::<CommentsService>()
        .add(&i.task_id, &input, &actor(&c))
        .await?;
    Ok(json!(r))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    task_id: String,
    limit: Option<i64>,
    before_id: Option<String>,
}

async fn list_comments(c: ToolCtx, a: Args) -> ToolResult {
    let i: List = input(&a)?;
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    let mut q: ListCommentsQuery = input(&Args::new())?;
    if let Some(l) = i.limit {
        q.limit = l;
    }
    q.before_id = i.before_id;
    validate_list_comments_query(&q).map_err(ToolError::Invalid)?;
    let r = c
        .services
        .get::<CommentsService>()
        .list(&i.task_id, &q, &actor(&c))
        .await?;
    Ok(json!(r))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    comment_id: String,
    body: String,
}

async fn edit_comment(c: ToolCtx, a: Args) -> ToolResult {
    let i: Edit = input(&a)?;
    let input = EditCommentInput { body: i.body };
    validate_edit_comment_input(&input).map_err(ToolError::Invalid)?;
    let r = c
        .services
        .get::<CommentsService>()
        .edit(&i.comment_id, &input, &actor(&c))
        .await?;
    Ok(json!(r))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delete {
    comment_id: String,
}

async fn delete_comment(c: ToolCtx, a: Args) -> ToolResult {
    let i: Delete = input(&a)?;
    c.services
        .get::<CommentsService>()
        .remove(&i.comment_id, &actor(&c))
        .await?;
    Ok(json!({ "commentId": i.comment_id, "deleted": true }))
}
