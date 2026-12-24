//! SQL of the tasks claim paths: claim / release, the WIP list, the claimable list of an agent, the handoff briefs
//! and the handoff history.

use crate::Conn;
use crate::rows::{ActivityRow, TasksRow};

type R<T> = Result<T, sqlx::Error>;

/// Assigns the task to `agent_id` and sets it `in_progress` (claim).
pub async fn set_claimed(conn: &mut Conn, id: &str, agent_id: &str, at: &str) -> R<()> {
    crate::query(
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
pub async fn set_released(conn: &mut Conn, id: &str, status: &str, at: &str) -> R<()> {
    crate::query(
        "UPDATE tasks SET assigned_agent_id = NULL, status = ?, updated_at = ? WHERE id = ?",
    )
    .bind(status)
    .bind(at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Live todo tasks whose assignee was removed or marked stale more than the project's `unassign_days` (no review row:
/// `default_days`) before `now`: `(task_id, agent_id, removed, days)`, oldest task first.
pub async fn abandoned_todos(
    conn: &mut Conn,
    default_days: i64,
    now: &str,
) -> R<Vec<(String, String, bool, i64)>> {
    // `now` minus the row's `days`, in the text form of the stored timestamps.
    let cutoff = if conn.is_pg() {
        "to_char((?::timestamptz - make_interval(days => days::int)) AT TIME ZONE 'UTC', \
         'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
    } else {
        "strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || days || ' days')"
    };
    let sql = format!(
        "SELECT id, agent_id, removed_at IS NOT NULL, days FROM (SELECT t.id, t.created_at, g.id AS agent_id, \
         g.removed_at, g.stale_at, coalesce(r.unassign_days, ?) AS days FROM tasks t \
         INNER JOIN agents g ON g.id = t.assigned_agent_id \
         LEFT JOIN project_reviews r ON r.project_id = t.project_id \
         WHERE t.status = 'todo' AND t.deleted_at IS NULL AND t.archived_at IS NULL \
         AND (g.removed_at IS NOT NULL OR g.stale_at IS NOT NULL)) AS abandoned \
         WHERE removed_at < {cutoff} OR stale_at < {cutoff} ORDER BY created_at, id"
    );
    crate::query_as(sqlx::AssertSqlSafe(sql))
        .bind(default_days)
        .bind(now)
        .bind(now)
        .fetch_all(conn)
        .await
}

/// `(id, key, title, status)` of the agent's live in_progress tasks, board order (`inProgressOf`).
pub async fn in_progress_of(conn: &mut Conn, agent_id: &str) -> R<Vec<super::RefRow>> {
    crate::query_as(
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
pub async fn open_tasks(conn: &mut Conn, project_id: &str) -> R<Vec<TasksRow>> {
    crate::query_as(
        "SELECT * FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress', 'blocked') \
         AND deleted_at IS NULL AND archived_at IS NULL ORDER BY position, created_at, id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// The task's `task.handoff` / `task.claimed` / `task.released` rows, oldest first (`handoffHistory`).
pub async fn handoff_activity(conn: &mut Conn, task_id: &str) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    crate::query_as(
        "SELECT * FROM activity WHERE task_id = ? AND type IN ('task.handoff', 'task.claimed', 'task.released') \
         ORDER BY created_at, rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}
