//! SQL of the tasks claim paths: claim / release, the WIP list, the claimable list of an agent, the handoff briefs
//! and the handoff history.

use crate::rows::{ActivityRow, TasksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(id, title, status, summary)` of a task with a stored handoff (`briefColumns`).
pub type BriefRow = (String, String, String, Option<String>);

/// Assigns the task to `agent_id` and sets it `in_progress` (claim).
pub async fn set_claimed(conn: &mut SqliteConnection, id: &str, agent_id: &str, at: &str) -> R<()> {
    sqlx::query(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'in_progress', updated_at = ? WHERE id = ?",
    )
    .bind(agent_id)
    .bind(at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Unassigns the task and sets `status` (release).
pub async fn set_released(conn: &mut SqliteConnection, id: &str, status: &str, at: &str) -> R<()> {
    sqlx::query(
        "UPDATE tasks SET assigned_agent_id = NULL, status = ?, updated_at = ? WHERE id = ?",
    )
    .bind(status)
    .bind(at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(id, key, title, status)` of the agent's live in_progress tasks, board order (`inProgressOf`).
pub async fn in_progress_of(conn: &mut SqliteConnection, agent_id: &str) -> R<Vec<super::RefRow>> {
    sqlx::query_as(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, t.title, \
         t.status FROM tasks t WHERE t.assigned_agent_id = ? AND t.status = 'in_progress' AND t.deleted_at IS NULL \
         ORDER BY t.position, t.created_at, t.id",
    )
    .bind(agent_id)
    .fetch_all(conn)
    .await
}

/// Live, not archived todo / in_progress / blocked tasks of the project, board order
/// (`tasksInProject(db, id, ['todo', 'in_progress', 'blocked'])`).
pub async fn open_tasks(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<TasksRow>> {
    sqlx::query_as(
        "SELECT * FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress', 'blocked') \
         AND deleted_at IS NULL AND archived_at IS NULL ORDER BY position, created_at, id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Up to `limit` live tasks of the project with a valid JSON handoff, newest handoff first (`recentHandoffs`).
pub async fn recent_handoffs(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<BriefRow>> {
    // -- dialect: sqlite (json_valid / json_extract on the summary column, rowid breaks ties)
    sqlx::query_as(
        "SELECT id, title, status, summary FROM tasks WHERE project_id = ? AND deleted_at IS NULL \
         AND summary IS NOT NULL AND json_valid(summary) \
         ORDER BY json_extract(summary, '$.createdAt') DESC, rowid DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// The live prerequisites of `task_id` with a handoff, blockedBy order (`dependencyHandoffs`).
pub async fn dependency_handoffs(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<BriefRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT t.id, t.title, t.status, t.summary FROM task_dependencies d \
         JOIN tasks t ON t.id = d.depends_on_task_id \
         WHERE d.task_id = ? AND t.deleted_at IS NULL AND t.summary IS NOT NULL ORDER BY d.created_at, d.rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// The task's `task.handoff` / `task.claimed` / `task.released` rows, oldest first (`handoffHistory`).
pub async fn handoff_activity(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM activity WHERE task_id = ? AND type IN ('task.handoff', 'task.claimed', 'task.released') \
         ORDER BY created_at, rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// STAND-IN (path_reservations `clearForTask`): deletes the task's path reservations, returns their patterns.
pub async fn delete_path_reservations(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<String>> {
    // -- dialect: sqlite (DELETE ... RETURNING)
    sqlx::query_scalar("DELETE FROM task_path_reservations WHERE task_id = ? RETURNING pattern")
        .bind(task_id)
        .fetch_all(conn)
        .await
}
