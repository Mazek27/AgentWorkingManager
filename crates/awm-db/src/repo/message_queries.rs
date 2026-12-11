//! Read queries shared by the messages and agents services (`services/message-queries.ts`): visibility, the read
//! cursor, unread counts and slices. Numbered parameters: `?1` project, `?2` agent, `?3` read cursor.

use crate::rows::MessagesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Messages an agent may read: same project, broadcast or addressed to it, not sent by itself (`visibleTo`).
pub(crate) const VISIBLE: &str = "project_id = ?1 AND (to_agent_id IS NULL OR to_agent_id = ?2) AND (from_agent_id IS NULL OR from_agent_id <> ?2)";

/// `(id, project_id)` of an agent: what visibility needs.
#[derive(Debug, Clone, Copy)]
pub struct AgentKey<'a> {
    pub id: &'a str,
    pub project_id: &'a str,
}

/// A subset of an agent's messages (`directOf`, `broadcastOf`, from a human).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slice {
    Any,
    /// Addressed to the agent, or sent by a human.
    Direct,
    /// From an agent, to nobody.
    Broadcast,
    /// Sent by a human.
    Human,
}

impl Slice {
    pub(crate) fn sql(self) -> &'static str {
        match self {
            Self::Any => "",
            Self::Direct => " AND (to_agent_id = ?2 OR from_agent_id IS NULL)",
            Self::Broadcast => " AND (from_agent_id IS NOT NULL AND to_agent_id IS NULL)",
            Self::Human => " AND from_agent_id IS NULL",
        }
    }
}

/// Highest message seq the agent has read (0 when it never read).
pub async fn cursor_of(conn: &mut SqliteConnection, agent_id: &str) -> R<i64> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT last_read_seq FROM message_cursors WHERE agent_id = ?")
            .bind(agent_id)
            .fetch_optional(conn)
            .await?;
    Ok(row.map_or(0, |r| r.0))
}

/// Seeds the read cursor of a brand-new agent: messages of the project created before `before_iso` count as read.
/// Inserts a row only when such a message exists (a missing row means 0). Call on first registration only.
pub async fn seed_read_cursor(
    conn: &mut SqliteConnection,
    agent_id: &str,
    project_id: &str,
    before_iso: &str,
) -> R<()> {
    let row: Option<(Option<i64>,)> =
        sqlx::query_as("SELECT MAX(seq) FROM messages WHERE project_id = ? AND created_at < ?")
            .bind(project_id)
            .bind(before_iso)
            .fetch_optional(&mut *conn)
            .await?;
    let Some((Some(seq),)) = row else {
        return Ok(());
    };
    // -- dialect: sqlite (INSERT OR IGNORE = onConflictDoNothing)
    sqlx::query("INSERT OR IGNORE INTO message_cursors (agent_id, last_read_seq) VALUES (?, ?)")
        .bind(agent_id)
        .bind(seq)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Unread messages of `agent` (visible, newer than `cursor`) in `slice`: how many.
pub async fn unread_count(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
    cursor: i64,
    slice: Slice,
) -> R<i64> {
    let sql = format!(
        "SELECT COUNT(*) FROM messages WHERE {VISIBLE} AND seq > ?3{}",
        slice.sql()
    );
    let row: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(agent.project_id)
        .bind(agent.id)
        .bind(cursor)
        .fetch_one(conn)
        .await?;
    Ok(row.0)
}

/// The newest unread message of `agent` in `slice`.
pub async fn latest_unread(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
    cursor: i64,
    slice: Slice,
) -> R<Option<MessagesRow>> {
    let sql = format!(
        "SELECT * FROM messages WHERE {VISIBLE} AND seq > ?3{} ORDER BY seq DESC LIMIT 1",
        slice.sql()
    );
    sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(agent.project_id)
        .bind(agent.id)
        .bind(cursor)
        .fetch_optional(conn)
        .await
}

/// Seq of the agent's oldest unread direct message.
pub async fn oldest_unread_direct_seq(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
    cursor: i64,
) -> R<Option<i64>> {
    let sql = format!(
        "SELECT seq FROM messages WHERE {VISIBLE} AND seq > ?3{} ORDER BY seq LIMIT 1",
        Slice::Direct.sql()
    );
    let row: Option<(i64,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(agent.project_id)
        .bind(agent.id)
        .bind(cursor)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}
