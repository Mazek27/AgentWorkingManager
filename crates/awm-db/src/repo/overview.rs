//! Queries of the `overview` service (`services/overview.ts`): project names, live agents, throughput timestamps.

use crate::rows::AgentsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(id, name)` of every project.
pub async fn project_names(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT id, name FROM projects")
        .fetch_all(conn)
        .await
}

/// Agents not removed that were seen at or after `cutoff` (ISO) or are in `assignees`, newest seen first.
pub async fn agents(
    conn: &mut SqliteConnection,
    cutoff: &str,
    assignees: &[String],
) -> R<Vec<AgentsRow>> {
    let marks = vec!["?"; assignees.len()].join(", ");
    let extra = if assignees.is_empty() {
        String::new()
    } else {
        format!(" OR id IN ({marks})")
    };
    // Text built from constants and `?` placeholders only.
    let sql = format!(
        "SELECT {} FROM agents WHERE removed_at IS NULL AND (last_seen_at >= ?{extra}) \
         ORDER BY last_seen_at DESC, id",
        AgentsRow::COLS
    );
    let mut q = sqlx::query_as::<_, AgentsRow>(sqlx::AssertSqlSafe(sql)).bind(cutoff.to_string());
    for a in assignees {
        q = q.bind(a.clone());
    }
    q.fetch_all(conn).await
}

/// `(created_at, project_id)` of live tasks created at or after `since`.
pub async fn created_since(conn: &mut SqliteConnection, since: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT created_at, project_id FROM tasks WHERE deleted_at IS NULL AND created_at >= ?",
    )
    .bind(since)
    .fetch_all(conn)
    .await
}

/// `(latest '-> done' time, project_id)` of live `done` tasks, when that time is at or after `since`.
pub async fn completed_since(conn: &mut SqliteConnection, since: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_extract on the activity payload)
    sqlx::query_as(
        "SELECT max(a.created_at) AS at, t.project_id AS project_id FROM activity a JOIN tasks t ON t.id = a.task_id \
         WHERE t.deleted_at IS NULL AND t.status = 'done' AND a.type = 'task.status_changed' \
           AND json_extract(a.payload, '$.to') = 'done' \
         GROUP BY a.task_id HAVING max(a.created_at) >= ?",
    )
    .bind(since)
    .fetch_all(conn)
    .await
}

/// `(task_id, latest claim or assignment time)`: `task.claimed` rows and `task.updated` rows that changed
/// `assignedAgentId`, for the tasks in `ids` (JSON array).
pub async fn claimed_at(conn: &mut SqliteConnection, ids: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each on the activity payload)
    sqlx::query_as(
        "SELECT task_id, max(created_at) FROM activity WHERE task_id IN (SELECT value FROM json_each(?)) \
           AND subtask_id IS NULL AND (type = 'task.claimed' OR (type = 'task.updated' \
           AND EXISTS (SELECT 1 FROM json_each(payload, '$.changed') WHERE value = 'assignedAgentId'))) \
         GROUP BY task_id",
    )
    .bind(ids)
    .fetch_all(conn)
    .await
}
