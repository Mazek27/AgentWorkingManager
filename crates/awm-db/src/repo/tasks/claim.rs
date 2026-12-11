//! SQL of the tasks claim paths: claim / release, the WIP list, the claimable list of an agent, the handoff briefs
//! and the handoff history.

use crate::rows::{ActivityRow, TasksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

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
