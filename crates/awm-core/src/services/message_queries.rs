//! Read helpers shared by the messages and agents services (`services/message-queries.ts`): visibility, the read
//! cursor, unread counts and the newest unread messages. Plain functions over a connection, so a caller can use them
//! inside its own transaction. SQL in `awm_db::repo::message_queries`.
//!
//! Not ported here: `liveAgentsOf` (the agents service reads live agents with `repo::agents::live_agents`).

use crate::errors::AwmError;
use awm_db::repo::message_queries as repo;
pub use awm_db::repo::message_queries::{AgentKey, seed_read_cursor};
use awm_db::rows::MessagesRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::Message;

/// A message as the API returns it (no `seq`, no reactions).
pub fn to_message(row: MessagesRow) -> Message {
    Message {
        id: row.id,
        project_id: row.project_id,
        from_agent_id: row.from_agent_id,
        from_user_id: row.from_user_id,
        from_name: row.from_name,
        to_agent_id: row.to_agent_id,
        to_name: row.to_name,
        text: row.text,
        created_at: row.created_at,
        reactions: None,
    }
}

/// Highest message seq the agent has read (0 when it never read).
pub async fn cursor_of(conn: &mut SqliteConnection, agent_id: &str) -> Result<i64, AwmError> {
    Ok(repo::cursor_of(conn, agent_id).await?)
}

pub async fn unread_count_for(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<i64, AwmError> {
    let cursor = repo::cursor_of(conn, agent.id).await?;
    Ok(repo::unread_count(conn, agent, cursor, repo::Slice::Any).await?)
}

/// Newest unread message of the agent.
pub async fn latest_unread_for(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<Option<Message>, AwmError> {
    slice_of(conn, agent, repo::Slice::Any).await.map(|s| s.1)
}

/// Unread messages of the agent in `slice`: count and newest.
async fn slice_of(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
    slice: repo::Slice,
) -> Result<(i64, Option<Message>), AwmError> {
    let cursor = repo::cursor_of(conn, agent.id).await?;
    let count = repo::unread_count(conn, agent, cursor, slice).await?;
    let latest = repo::latest_unread(conn, agent, cursor, slice)
        .await?
        .map(to_message);
    Ok((count, latest))
}

/// Unread messages that need the agent (addressed to it, or sent by a human): count and newest.
pub async fn unread_direct_for(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<(i64, Option<Message>), AwmError> {
    slice_of(conn, agent, repo::Slice::Direct).await
}

/// Unread agent broadcasts: count and newest.
pub async fn unread_broadcast_for(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<(i64, Option<Message>), AwmError> {
    slice_of(conn, agent, repo::Slice::Broadcast).await
}

/// Unread messages sent by a human.
pub async fn unread_human_count_for(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<i64, AwmError> {
    let cursor = repo::cursor_of(conn, agent.id).await?;
    Ok(repo::unread_count(conn, agent, cursor, repo::Slice::Human).await?)
}

/// Seq of the agent's oldest unread direct message.
pub async fn oldest_unread_direct_seq(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> Result<Option<i64>, AwmError> {
    let cursor = repo::cursor_of(conn, agent.id).await?;
    Ok(repo::oldest_unread_direct_seq(conn, agent, cursor).await?)
}
