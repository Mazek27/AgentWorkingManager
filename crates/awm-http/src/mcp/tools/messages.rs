//! MCP tools of the `messages` group (AWM-751): post_message, read_messages, mark_messages_read. `react` (toggle an
//! emoji on a comment or message) lives here too: the comments group does not register it.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::context::Actor;
use awm_core::services::messages::{MessagesService, PostOptions};
use awm_core::services::reactions::ReactionsService;
use awm_shared::model_a::{ReactionEmoji, ReactionTargetKind};
use awm_shared::model_c::{
    MarkMessagesReadInput, PostMessageInput, ReadMessagesInput, validate_post_message_input,
    validate_read_messages_input,
};
use serde_json::json;

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("post_message", tool(post_message)),
        ("read_messages", tool(read_messages)),
        ("mark_messages_read", tool(mark_messages_read)),
        ("react", tool(react)),
    ]
}

/// `post_message`: the sender is `agentId` (required here); the result is just `{ id, createdAt }`.
async fn post_message(c: ToolCtx, a: Args) -> ToolResult {
    let i: PostMessageInput = input(&a)?;
    if i.agent_id.is_none() {
        return Err(ToolError::Invalid("agentId: Required".into()));
    }
    validate_post_message_input(&i).map_err(|m| ToolError::Invalid(format!("{m} at text")))?;
    let m = c
        .services
        .get::<MessagesService>()
        .post(i, &Actor::default(), PostOptions::default())
        .await?;
    Ok(json!({ "id": m.id, "createdAt": m.created_at }))
}

/// `read_messages`: one page of the agent's unread (or `since`) messages.
async fn read_messages(c: ToolCtx, a: Args) -> ToolResult {
    let i: ReadMessagesInput = input(&a)?;
    if let Some(since) = &i.since
        && chrono::DateTime::parse_from_rfc3339(since).is_err()
    {
        return Err(ToolError::Invalid("Invalid ISO datetime at since".into()));
    }
    validate_read_messages_input(&i).map_err(|m| {
        let field = if m.contains("number") {
            " at limit"
        } else {
            " at cursor"
        };
        ToolError::Invalid(format!("{m}{field}"))
    })?;
    Ok(json!(c.services.get::<MessagesService>().read(i).await?))
}

/// `mark_messages_read`: marks the inbox read up to `upTo` (else all); `{ marked, unread }`.
async fn mark_messages_read(c: ToolCtx, a: Args) -> ToolResult {
    let i: MarkMessagesReadInput = input(&a)?;
    Ok(json!(
        c.services.get::<MessagesService>().mark_read(i).await?
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReactArgs {
    target_kind: ReactionTargetKind,
    target_id: String,
    emoji: ReactionEmoji,
}

/// `react`: toggles the caller's emoji reaction on a comment or message. MCP calls always act as an agent.
async fn react(c: ToolCtx, a: Args) -> ToolResult {
    let i: ReactArgs = input(&a)?;
    let kind = match i.target_kind {
        ReactionTargetKind::Comment => AccessKind::Comment,
        ReactionTargetKind::Message => AccessKind::Message,
    };
    {
        let mut conn = c
            .services
            .ctx()
            .db
            .pool()
            .acquire()
            .await
            .map_err(AwmError::from)?;
        c.services
            .get::<AccessService>()
            .assert_resource(&mut conn, kind, &i.target_id, None)
            .await?;
    }
    let actor = Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        replayed: false,
    };
    let r = c
        .services
        .get::<ReactionsService>()
        .toggle(i.target_kind, &i.target_id, i.emoji, &actor)
        .await?;
    Ok(json!(r))
}
