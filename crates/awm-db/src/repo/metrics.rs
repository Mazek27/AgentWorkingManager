//! Queries of the `metrics` service (`services/metrics.ts`): one read of a project's activity and of the current rows
//! of its tasks, subtasks and agents. The service runs them in one read transaction (one snapshot).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(type, task_id, subtask_id, agent_id, agent_name, payload JSON, created_at)` of an activity row.
pub type ActivityRec = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
);

/// `(id, title, status, created_at, archived_at, estimate JSON, assigned_agent_id, effective budget_usd, task key)`.
pub type TaskRec = (
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<f64>,
    Option<String>,
);

/// `(id, task_id, title, status, position, created_at, effort JSON)`.
pub type SubtaskRec = (String, String, String, String, i64, String, Option<String>);

/// `(id, name, last_seen_at)`.
pub type AgentRec = (String, String, String);

/// Every activity row of the project, oldest first (insertion order within one millisecond).
pub async fn activity_rows(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<ActivityRec>> {
    // -- dialect: sqlite (rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT type, task_id, subtask_id, agent_id, agent_name, payload, created_at FROM activity \
         WHERE project_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Live tasks with the effective budget (own, else the project default) and the task key (`KEY-number`).
pub async fn task_rows(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<TaskRec>> {
    sqlx::query_as(
        "SELECT t.id, t.title, t.status, t.created_at, t.archived_at, t.estimate, t.assigned_agent_id, \
         CAST(COALESCE(t.budget_usd, (SELECT p.budget_usd FROM projects p WHERE p.id = t.project_id)) AS REAL), \
         (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number \
         FROM tasks t WHERE t.project_id = ? AND t.deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Live subtasks of live tasks of the project.
pub async fn subtask_rows(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<SubtaskRec>> {
    sqlx::query_as(
        "SELECT s.id, s.task_id, s.title, s.status, s.position, s.created_at, s.effort FROM subtasks s \
         INNER JOIN tasks t ON s.task_id = t.id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND s.deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn agent_rows(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<AgentRec>> {
    sqlx::query_as("SELECT id, name, last_seen_at FROM agents WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}
