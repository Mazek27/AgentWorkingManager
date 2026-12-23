//! Queries of the `timeline` service (`services/timeline.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(type, task_id, subtask_id, agent_id, agent_name, payload, created_at)` of an activity row.
pub type ActivityTuple = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
);

/// `(id, name, last_seen_at, stale_at)` of an agent.
pub type AgentTuple = (String, String, String, Option<String>);

/// `(id, task_id, subtask_id, asked_by_agent_id, status, created_at, answered_at, updated_at)` of a question.
pub type QuestionTuple = (
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
    Option<String>,
    String,
);

/// Newest first (the cap keeps the newest rows); `limit` is the cap plus one.
pub async fn activity_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    from: &str,
    to: &str,
    limit: i64,
) -> R<Vec<ActivityTuple>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond; PostgreSQL gets a sequence column)
    sqlx::query_as(
        "SELECT type, task_id, subtask_id, agent_id, agent_name, payload, created_at FROM activity \
         WHERE project_id = ? AND created_at >= ? AND created_at <= ? \
         ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(from)
    .bind(to)
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn agents(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<AgentTuple>> {
    sqlx::query_as("SELECT id, name, last_seen_at, stale_at FROM agents WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Effort JSON of live subtasks of live tasks whose `measuredAt` is in `[from, to]`.
pub async fn efforts(
    conn: &mut SqliteConnection,
    project_id: &str,
    from: &str,
    to: &str,
) -> R<Vec<String>> {
    // -- dialect: sqlite (json_extract on the effort JSON column)
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT s.effort FROM subtasks s INNER JOIN tasks t ON s.task_id = t.id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND s.deleted_at IS NULL AND s.effort IS NOT NULL \
         AND json_extract(s.effort, '$.measuredAt') >= ? AND json_extract(s.effort, '$.measuredAt') <= ?",
    )
    .bind(project_id)
    .bind(from)
    .bind(to)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Agent-asked questions of live tasks: every open one plus the closed ones overlapping `[from, to]`. Provisional ones
/// are left out: the agent never waited for them.
pub async fn questions(
    conn: &mut SqliteConnection,
    project_id: &str,
    from: &str,
    to: &str,
) -> R<Vec<QuestionTuple>> {
    sqlx::query_as(
        "SELECT q.id, q.task_id, q.subtask_id, q.asked_by_agent_id, q.status, q.created_at, q.answered_at, q.updated_at \
         FROM questions q INNER JOIN tasks t ON q.task_id = t.id \
         WHERE q.project_id = ? AND t.deleted_at IS NULL AND q.asked_by_agent_id IS NOT NULL \
         AND q.provisional IS NULL \
         AND (q.status = 'open' OR (q.created_at <= ? AND coalesce(q.answered_at, q.updated_at) >= ?))",
    )
    .bind(project_id)
    .bind(to)
    .bind(from)
    .fetch_all(conn)
    .await
}
