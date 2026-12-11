//! Queries of the `reactions` service (`services/reactions.ts`).

use crate::rows::ReactionsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(task_id, deleted_at)` of a comment.
pub async fn comment_target(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT task_id, deleted_at FROM task_comments WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(project_id, deleted_at)` of a task.
/// STAND-IN (task_queries, AWM-728): `mustGetLiveTaskRef` reads the same two columns.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `(project_id, from_agent_id, to_agent_id)` of a message.
pub async fn message_target(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>, Option<String>)>> {
    sqlx::query_as("SELECT project_id, from_agent_id, to_agent_id FROM messages WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The reactions of the targets `ids`, oldest first (`rowid` breaks a tie of one millisecond).
pub async fn rows_of(
    conn: &mut SqliteConnection,
    kind: &str,
    ids: &[String],
) -> R<Vec<ReactionsRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // -- dialect: sqlite (rowid)
    let marks = vec!["?"; ids.len()].join(", ");
    let sql = format!(
        "SELECT * FROM reactions WHERE target_kind = ? AND target_id IN ({marks}) ORDER BY created_at ASC, rowid ASC"
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql)).bind(kind);
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// Id of the author's reaction with `emoji` on the target. Agent: `agent_id` matches; a human: no agent and the same
/// `user_id` (`None` = the anonymous local owner).
pub async fn find_by_author(
    conn: &mut SqliteConnection,
    kind: &str,
    target_id: &str,
    emoji: &str,
    agent_id: Option<&str>,
    user_id: Option<&str>,
) -> R<Option<String>> {
    let author = match (agent_id, user_id) {
        (Some(_), _) => "agent_id = ?4",
        (None, Some(_)) => "agent_id IS NULL AND user_id = ?4",
        (None, None) => "agent_id IS NULL AND user_id IS NULL AND ?4 IS NULL",
    };
    let sql = format!(
        "SELECT id FROM reactions WHERE target_kind = ?1 AND target_id = ?2 AND emoji = ?3 AND {author}"
    );
    let row: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(kind)
        .bind(target_id)
        .bind(emoji)
        .bind(agent_id.or(user_id))
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}

pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM reactions WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn insert(conn: &mut SqliteConnection, row: &ReactionsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO reactions (id, project_id, target_kind, target_id, emoji, agent_id, user_id, name, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.project_id)
    .bind(&row.target_kind)
    .bind(&row.target_id)
    .bind(&row.emoji)
    .bind(&row.agent_id)
    .bind(&row.user_id)
    .bind(&row.name)
    .bind(&row.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// An agent's display name.
pub async fn agent_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as("SELECT name FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}
