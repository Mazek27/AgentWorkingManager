//! Queries of the `agents` service (`services/agents.ts`). The agent secret lives in `agents.secret_hash`.

use crate::rows::AgentsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<AgentsRow>> {
    sqlx::query_as("SELECT * FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn find_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<AgentsRow>> {
    sqlx::query_as("SELECT * FROM agents WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// The stored sha256 hex of the agent's secret; `None` = none issued (legacy agent) or unknown agent.
pub async fn secret_hash_of(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT secret_hash FROM agents WHERE id = ?")
            .bind(id)
            .fetch_optional(conn)
            .await?;
    Ok(row.and_then(|r| r.0))
}

pub async fn set_secret_hash(conn: &mut SqliteConnection, id: &str, hash: &str) -> R<()> {
    sqlx::query("UPDATE agents SET secret_hash = ? WHERE id = ?")
        .bind(hash)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// A new agent: `secret_hash` stays NULL until the secret is issued.
pub async fn insert(conn: &mut SqliteConnection, r: &AgentsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO agents (id, name, project_id, session_label, registered_at, last_seen_at, role, parent_agent_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.name)
    .bind(&r.project_id)
    .bind(&r.session_label)
    .bind(&r.registered_at)
    .bind(&r.last_seen_at)
    .bind(&r.role)
    .bind(&r.parent_agent_id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Re-registration of an existing agent: refreshes it and clears the stale and removed marks (a pause and a stop
/// request survive).
pub async fn update_registration(
    conn: &mut SqliteConnection,
    id: &str,
    parent_agent_id: Option<&str>,
    last_seen_at: &str,
    session_label: Option<&str>,
    role: Option<&str>,
) -> R<AgentsRow> {
    sqlx::query_as(
        "UPDATE agents SET parent_agent_id = ?, last_seen_at = ?, stale_at = NULL, removed_at = NULL, \
         session_label = ?, role = ? WHERE id = ? RETURNING *",
    )
    .bind(parent_agent_id)
    .bind(last_seen_at)
    .bind(session_label)
    .bind(role)
    .bind(id)
    .fetch_one(conn)
    .await
}

/// Heartbeat of a live agent (not stale, not removed); `None` when it is stale, removed or unknown.
pub async fn touch_live(
    conn: &mut SqliteConnection,
    id: &str,
    last_seen_at: &str,
) -> R<Option<AgentsRow>> {
    sqlx::query_as(
        "UPDATE agents SET last_seen_at = ? WHERE id = ? AND stale_at IS NULL AND removed_at IS NULL RETURNING *",
    )
    .bind(last_seen_at)
    .bind(id)
    .fetch_optional(conn)
    .await
}

/// Heartbeat that also clears the stale mark.
pub async fn resume(
    conn: &mut SqliteConnection,
    id: &str,
    last_seen_at: &str,
) -> R<Option<AgentsRow>> {
    sqlx::query_as("UPDATE agents SET last_seen_at = ?, stale_at = NULL WHERE id = ? RETURNING *")
        .bind(last_seen_at)
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn clear_removed(conn: &mut SqliteConnection, id: &str) -> R<AgentsRow> {
    sqlx::query_as("UPDATE agents SET removed_at = NULL WHERE id = ? RETURNING *")
        .bind(id)
        .fetch_one(conn)
        .await
}

pub async fn set_removed(conn: &mut SqliteConnection, id: &str, removed_at: &str) -> R<()> {
    sqlx::query("UPDATE agents SET removed_at = ? WHERE id = ?")
        .bind(removed_at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_role(conn: &mut SqliteConnection, id: &str, role: Option<&str>) -> R<AgentsRow> {
    sqlx::query_as("UPDATE agents SET role = ? WHERE id = ? RETURNING *")
        .bind(role)
        .bind(id)
        .fetch_one(conn)
        .await
}

pub async fn set_description(
    conn: &mut SqliteConnection,
    id: &str,
    description: Option<&str>,
) -> R<AgentsRow> {
    sqlx::query_as("UPDATE agents SET description = ? WHERE id = ? RETURNING *")
        .bind(description)
        .bind(id)
        .fetch_one(conn)
        .await
}

/// Pauses (`Some((at, reason, by))`) or resumes (`None`) the agent.
pub async fn set_pause(
    conn: &mut SqliteConnection,
    id: &str,
    pause: Option<(&str, Option<&str>, Option<&str>)>,
) -> R<AgentsRow> {
    let (at, reason, by) = match pause {
        Some((a, r, b)) => (Some(a), r, b),
        None => (None, None, None),
    };
    sqlx::query_as(
        "UPDATE agents SET paused_at = ?, pause_reason = ?, paused_by = ? WHERE id = ? RETURNING *",
    )
    .bind(at)
    .bind(reason)
    .bind(by)
    .bind(id)
    .fetch_one(conn)
    .await
}

/// Sets (`Some((at, reason))`) or clears (`None`) the stop request.
pub async fn set_stop(
    conn: &mut SqliteConnection,
    id: &str,
    stop: Option<(&str, Option<&str>)>,
) -> R<AgentsRow> {
    let (at, reason) = match stop {
        Some((a, r)) => (Some(a), r),
        None => (None, None),
    };
    sqlx::query_as(
        "UPDATE agents SET stop_requested_at = ?, stop_reason = ? WHERE id = ? RETURNING *",
    )
    .bind(at)
    .bind(reason)
    .bind(id)
    .fetch_one(conn)
    .await
}

/// `(id, status)` of the agent's open tasks: not done and not in review, not deleted (those can be orphaned).
pub async fn open_tasks(conn: &mut SqliteConnection, agent_id: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT id, status FROM tasks WHERE assigned_agent_id = ? AND status NOT IN ('done', 'in_review') \
         AND deleted_at IS NULL",
    )
    .bind(agent_id)
    .fetch_all(conn)
    .await
}

/// Marks every not yet stale agent last seen before `cutoff` stale; returns them.
pub async fn mark_stale(
    conn: &mut SqliteConnection,
    cutoff: &str,
    stale_at: &str,
) -> R<Vec<AgentsRow>> {
    sqlx::query_as(
        "UPDATE agents SET stale_at = ? WHERE stale_at IS NULL AND last_seen_at < ? RETURNING *",
    )
    .bind(stale_at)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// Removes (marks) the project's listed agents last seen before `cutoff`.
pub async fn mark_removed_idle(
    conn: &mut SqliteConnection,
    project_id: &str,
    removed_at: &str,
    cutoff: &str,
) -> R<Vec<AgentsRow>> {
    sqlx::query_as(
        "UPDATE agents SET removed_at = ? WHERE project_id = ? AND removed_at IS NULL AND last_seen_at < ? RETURNING *",
    )
    .bind(removed_at)
    .bind(project_id)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// Newest-seen first; `project_id` `None` = all projects; removed agents only with `include_removed`.
pub async fn list(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    include_removed: bool,
) -> R<Vec<AgentsRow>> {
    let sql = match (project_id.is_some(), include_removed) {
        (false, true) => "SELECT * FROM agents ORDER BY last_seen_at DESC",
        (false, false) => {
            "SELECT * FROM agents WHERE removed_at IS NULL ORDER BY last_seen_at DESC"
        }
        (true, true) => "SELECT * FROM agents WHERE project_id = ? ORDER BY last_seen_at DESC",
        (true, false) => {
            "SELECT * FROM agents WHERE project_id = ? AND removed_at IS NULL ORDER BY last_seen_at DESC"
        }
    };
    let q = sqlx::query_as(sql);
    match project_id {
        Some(p) => q.bind(p).fetch_all(conn).await,
        None => q.fetch_all(conn).await,
    }
}

/// Other live agents of the project (seen after `since`, not stale, not removed), newest-seen first.
pub async fn live_agents(
    conn: &mut SqliteConnection,
    project_id: &str,
    except_id: &str,
    since: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT id, name FROM agents WHERE project_id = ? AND id != ? AND stale_at IS NULL \
         AND removed_at IS NULL AND last_seen_at > ? ORDER BY last_seen_at DESC",
    )
    .bind(project_id)
    .bind(except_id)
    .bind(since)
    .fetch_all(conn)
    .await
}

pub async fn project_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as("SELECT name FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}

/// `agent_cleanup` JSON of the project (as stored); `None` for an unknown project.
pub async fn project_agent_cleanup(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as("SELECT agent_cleanup FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|r| r.0))
}

/// `(id, agent_cleanup JSON)` of every project.
pub async fn projects_agent_cleanup(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT id, agent_cleanup FROM projects")
        .fetch_all(conn)
        .await
}

/// A new agent starts with a read cursor: messages created before `before_iso` are read.
/// Stand-in for `seedReadCursor` of `message-queries.ts` until the messages service is ported.
pub async fn seed_read_cursor(
    conn: &mut SqliteConnection,
    agent_id: &str,
    project_id: &str,
    before_iso: &str,
) -> R<()> {
    let seq: Option<(Option<i64>,)> =
        sqlx::query_as("SELECT MAX(seq) FROM messages WHERE project_id = ? AND created_at < ?")
            .bind(project_id)
            .bind(before_iso)
            .fetch_optional(&mut *conn)
            .await?;
    let Some((Some(seq),)) = seq else {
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
