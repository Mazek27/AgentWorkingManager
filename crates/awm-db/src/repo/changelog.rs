//! Queries of the changelog export (`services/changelog.ts`): read-only. The candidate ids are found first, the other
//! reads take them as one JSON array (`json_each`), so a project with many done tasks does not hit the bind limit.

use crate::rows::{ActivityRow, CustomFieldsRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Done, live tasks of `project_id` that can have completed in `[since, until]` (CONTRACT "Changelog export"): with a
/// bound only tasks created in the window or with a task-level status row in it (`REPLAY_TYPES`); without one all.
pub async fn candidate_ids(
    conn: &mut SqliteConnection,
    project_id: &str,
    since: Option<&str>,
    until: Option<&str>,
) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT t.id FROM tasks t WHERE t.project_id = ?1 AND t.status = 'done' AND t.deleted_at IS NULL AND ( \
           (?2 IS NULL AND ?3 IS NULL) \
           OR ((?2 IS NULL OR t.created_at >= ?2) AND (?3 IS NULL OR t.created_at <= ?3)) \
           OR t.id IN (SELECT a.task_id FROM activity a WHERE a.project_id = ?1 \
                AND (?2 IS NULL OR a.created_at >= ?2) AND (?3 IS NULL OR a.created_at <= ?3) \
                AND a.subtask_id IS NULL \
                AND a.type IN ('task.created', 'task.status_changed', 'task.claimed', 'task.released', 'task.deleted'))) \
         ORDER BY t.id",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .fetch_all(conn)
    .await
}

/// Task-level status rows of the tasks in `ids_json` (a JSON array of ids), oldest first.
pub async fn replay_rows(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (json_each, rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT id, project_id, task_id, subtask_id, agent_id, agent_name, type, payload, created_at, user_id, user_name \
         FROM activity WHERE task_id IN (SELECT value FROM json_each(?)) AND subtask_id IS NULL \
         AND type IN ('task.created', 'task.status_changed', 'task.claimed', 'task.released', 'task.deleted') \
         ORDER BY created_at ASC, rowid ASC",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// `(task_id, effort JSON)` of the live subtasks with a measured effort.
pub async fn effort_rows(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each)
    sqlx::query_as(
        "SELECT task_id, effort FROM subtasks WHERE task_id IN (SELECT value FROM json_each(?)) \
         AND deleted_at IS NULL AND effort IS NOT NULL",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// `(task_id, title)` of the done, live subtasks, board order.
pub async fn done_subtasks(
    conn: &mut SqliteConnection,
    ids_json: &str,
) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each)
    sqlx::query_as(
        "SELECT task_id, title FROM subtasks WHERE task_id IN (SELECT value FROM json_each(?)) \
         AND status = 'done' AND deleted_at IS NULL ORDER BY position ASC, created_at ASC, id ASC",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// `(task_id, body)` of the task-level note entries, oldest first (the caller keeps the newest per task).
pub async fn last_entries(conn: &mut SqliteConnection, ids_json: &str) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each, rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT task_id, body FROM note_entries WHERE task_id IN (SELECT value FROM json_each(?)) \
         AND subtask_id IS NULL ORDER BY created_at ASC, rowid ASC",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// STAND-IN (fields service, not ported yet): the live custom fields of a project in board order.
pub async fn live_fields(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<CustomFieldsRow>> {
    sqlx::query_as(
        "SELECT id, project_id, name, type, options, on_card, in_list, filterable, required, position, archived_at, created_at, updated_at \
         FROM custom_fields WHERE project_id = ? AND archived_at IS NULL ORDER BY position ASC, id ASC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}
