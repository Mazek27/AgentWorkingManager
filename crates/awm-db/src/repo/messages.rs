//! Queries of the `messages` service (`services/messages.ts`). Visibility helpers live in `message_queries`.

use super::message_queries::{AgentKey, Slice, VISIBLE};
use crate::rows::MessagesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// A new message; returns the stored row (with its `seq`).
pub async fn insert(conn: &mut SqliteConnection, row: &MessagesRow) -> R<MessagesRow> {
    sqlx::query_as(
        "INSERT INTO messages (id, project_id, from_agent_id, from_user_id, from_name, to_agent_id, to_name, text, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
    .bind(&row.id)
    .bind(&row.project_id)
    .bind(&row.from_agent_id)
    .bind(&row.from_user_id)
    .bind(&row.from_name)
    .bind(&row.to_agent_id)
    .bind(&row.to_name)
    .bind(&row.text)
    .bind(&row.created_at)
    .fetch_one(conn)
    .await
}

/// Retention, age rule: the project's messages created before `cutoff`.
pub async fn delete_older(conn: &mut SqliteConnection, project_id: &str, cutoff: &str) -> R<()> {
    sqlx::query("DELETE FROM messages WHERE project_id = ? AND created_at < ?")
        .bind(project_id)
        .bind(cutoff)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Retention, count rule: everything but the project's newest `keep` messages.
pub async fn delete_beyond_newest(
    conn: &mut SqliteConnection,
    project_id: &str,
    keep: i64,
) -> R<()> {
    sqlx::query(
        "DELETE FROM messages WHERE project_id = ?1 AND seq NOT IN \
         (SELECT seq FROM messages WHERE project_id = ?1 ORDER BY seq DESC LIMIT ?2)",
    )
    .bind(project_id)
    .bind(keep)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Agent broadcasts (from an agent, to nobody) created before `cutoff`, in every project; returns how many.
pub async fn delete_agent_broadcasts_older(conn: &mut SqliteConnection, cutoff: &str) -> R<u64> {
    sqlx::query(
        "DELETE FROM messages WHERE from_agent_id IS NOT NULL AND to_agent_id IS NULL AND created_at < ?",
    )
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|r| r.rows_affected())
}

/// Moves the agent's read cursor to `seq`, never backwards.
pub async fn move_read_cursor(conn: &mut SqliteConnection, agent_id: &str, seq: i64) -> R<()> {
    // -- dialect: sqlite (scalar max(a, b) in DO UPDATE)
    sqlx::query(
        "INSERT INTO message_cursors (agent_id, last_read_seq) VALUES (?, ?) \
         ON CONFLICT(agent_id) DO UPDATE SET last_read_seq = max(last_read_seq, excluded.last_read_seq)",
    )
    .bind(agent_id)
    .bind(seq)
    .execute(conn)
    .await
    .map(|_| ())
}

/// A page window of `read`: visible messages after `floor` (unread mode) or created after `since` (history mode),
/// older than `before` (seq), narrowed to `slice` (`Any`, `Direct` or `Broadcast`).
#[derive(Debug, Clone)]
pub struct Window<'a> {
    pub agent: AgentKey<'a>,
    /// History mode: ISO time; `None` = unread mode.
    pub since: Option<&'a str>,
    pub floor: i64,
    pub before: Option<i64>,
    pub slice: Slice,
}

impl Window<'_> {
    fn where_sql(&self) -> String {
        let lower = if self.since.is_some() {
            "created_at > ?3"
        } else {
            "seq > ?3"
        };
        format!("{VISIBLE} AND {lower} AND seq < ?4{}", self.slice.sql())
    }
}

macro_rules! bind_window {
    ($q:expr, $w:expr) => {{
        let q = $q.bind($w.agent.project_id).bind($w.agent.id);
        let q = match $w.since {
            Some(s) => q.bind(s),
            None => q.bind($w.floor),
        };
        q.bind($w.before.unwrap_or(i64::MAX))
    }};
}

pub async fn window_total(conn: &mut SqliteConnection, w: &Window<'_>) -> R<i64> {
    let sql = format!("SELECT COUNT(*) FROM messages WHERE {}", w.where_sql());
    let row: (i64,) = bind_window!(sqlx::query_as(sqlx::AssertSqlSafe(sql)), w)
        .fetch_one(conn)
        .await?;
    Ok(row.0)
}

/// The newest `limit` rows of the window, newest first.
pub async fn window_page(
    conn: &mut SqliteConnection,
    w: &Window<'_>,
    limit: i64,
) -> R<Vec<MessagesRow>> {
    let sql = format!(
        "SELECT * FROM messages WHERE {} ORDER BY seq DESC LIMIT ?5",
        w.where_sql()
    );
    bind_window!(sqlx::query_as(sqlx::AssertSqlSafe(sql)), w)
        .bind(limit)
        .fetch_all(conn)
        .await
}

/// Seq of message `id` when it is visible to the agent.
pub async fn visible_seq_of(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
    id: &str,
) -> R<Option<i64>> {
    let sql = format!("SELECT seq FROM messages WHERE {VISIBLE} AND id = ?3");
    let row: Option<(i64,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(agent.project_id)
        .bind(agent.id)
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}

/// Seq of the newest message visible to the agent.
pub async fn newest_visible_seq(
    conn: &mut SqliteConnection,
    agent: AgentKey<'_>,
) -> R<Option<i64>> {
    let sql = format!("SELECT seq FROM messages WHERE {VISIBLE} ORDER BY seq DESC LIMIT 1");
    let row: Option<(i64,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(agent.project_id)
        .bind(agent.id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}

/// All messages of the project (direct ones included), newest first.
pub async fn list_for_project(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<MessagesRow>> {
    sqlx::query_as("SELECT * FROM messages WHERE project_id = ? ORDER BY seq DESC LIMIT ?")
        .bind(project_id)
        .bind(limit)
        .fetch_all(conn)
        .await
}
