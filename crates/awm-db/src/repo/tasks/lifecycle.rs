//! SQL of the tasks lifecycle paths: delete / restore (trash cascade), archive, links and notes, plus the SQL of the
//! stand-ins for the counters, path reservations, questions and commit metadata services (AWM-727).

use crate::Conn;
use crate::rows::{SubtasksRow, TasksRow};

type R<T> = Result<T, sqlx::Error>;

// --- trash cascade (`descendantsOf`, `applyDelete`, `restore`)

/// Live direct children of `parent_id` (`descendantsOf` with `liveTask`).
pub async fn live_children(conn: &mut Conn, parent_id: &str) -> R<Vec<TasksRow>> {
    crate::query_as(
        "SELECT * FROM tasks WHERE parent_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id",
    )
    .bind(parent_id)
    .fetch_all(conn)
    .await
}

/// Direct children of `parent_id` trashed with the stamp `deleted_at` (`descendantsOf` for `restore`).
pub async fn children_trashed_at(
    conn: &mut Conn,
    parent_id: &str,
    deleted_at: &str,
) -> R<Vec<TasksRow>> {
    crate::query_as(
        "SELECT * FROM tasks WHERE parent_id = ? AND deleted_at = ? ORDER BY position, created_at, id",
    )
    .bind(parent_id)
    .bind(deleted_at)
    .fetch_all(conn)
    .await
}

/// Trashes a task (`deleted_at` and `updated_at` = `ts`).
pub async fn trash(conn: &mut Conn, id: &str, ts: &str) -> R<()> {
    crate::query("UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Brings a task back from the trash (`updated_at` = `ts`).
pub async fn untrash(conn: &mut Conn, id: &str, ts: &str) -> R<()> {
    crate::query("UPDATE tasks SET deleted_at = NULL, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Ids of the open questions of a task (`questionsOf(.., 'open')`), newest first.
pub async fn open_question_ids(conn: &mut Conn, task_id: &str) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT id FROM questions WHERE task_id = ? AND status = 'open' ORDER BY created_at DESC, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

// --- counters (STAND-IN, counters service: `releaseForTask` with reason `task_deleted`)

/// `(id, counter, value, agent_id)` of the active number reservations of a task.
pub async fn active_number_reservations(
    conn: &mut Conn,
    task_id: &str,
) -> R<Vec<(String, String, String, Option<String>)>> {
    crate::query_as(
        "SELECT id, counter, value, agent_id FROM number_reservations WHERE task_id = ? AND status = 'active'",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

pub async fn release_number_reservation(
    conn: &mut Conn,
    id: &str,
    reason: &str,
    ts: &str,
) -> R<()> {
    crate::query(
        "UPDATE number_reservations SET status = 'released', release_reason = ?, released_at = ? WHERE id = ?",
    )
    .bind(reason)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- archive

/// `(id, project_id)` of up to `limit` done, unarchived, live tasks not touched since `cutoff`, oldest first.
pub async fn archive_candidates(
    conn: &mut Conn,
    project_id: Option<&str>,
    cutoff: &str,
    limit: i64,
) -> R<Vec<(String, String)>> {
    crate::query_as(
        "SELECT id, project_id FROM tasks WHERE (? IS NULL OR project_id = ?) AND status = 'done' \
         AND archived_at IS NULL AND deleted_at IS NULL AND updated_at <= ? ORDER BY updated_at LIMIT ?",
    )
    .bind(project_id)
    .bind(project_id)
    .bind(cutoff)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Archives one task when it is still eligible (a concurrent reopen wins).
pub async fn archive(
    conn: &mut Conn,
    id: &str,
    project_id: Option<&str>,
    cutoff: &str,
    ts: &str,
) -> R<()> {
    crate::query(
        "UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ? AND (? IS NULL OR project_id = ?) \
         AND status = 'done' AND archived_at IS NULL AND deleted_at IS NULL AND updated_at <= ?",
    )
    .bind(ts)
    .bind(ts)
    .bind(id)
    .bind(project_id)
    .bind(project_id)
    .bind(cutoff)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- links and notes

pub async fn subtask(conn: &mut Conn, id: &str) -> R<Option<SubtasksRow>> {
    crate::query_as("SELECT * FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn subtask_updated_at(conn: &mut Conn, id: &str) -> R<Option<String>> {
    crate::query_scalar("SELECT updated_at FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn set_subtask_updated_at(conn: &mut Conn, id: &str, at: &str) -> R<()> {
    crate::query("UPDATE subtasks SET updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_subtask_links(
    conn: &mut Conn,
    id: &str,
    files: &str,
    commits: &str,
    updated_at: &str,
) -> R<()> {
    crate::query(
        "UPDATE subtasks SET files = ?::jsonb, commits = ?::jsonb, updated_at = ? WHERE id = ?",
    )
    .bind(files)
    .bind(commits)
    .bind(updated_at)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_task_links(
    conn: &mut Conn,
    id: &str,
    files: &str,
    commits: &str,
    prs: &str,
    updated_at: &str,
) -> R<()> {
    crate::query("UPDATE tasks SET files = ?::jsonb, commits = ?::jsonb, prs = ?::jsonb, updated_at = ? WHERE id = ?")
        .bind(files)
        .bind(commits)
        .bind(prs)
        .bind(updated_at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// A linked PR from a key match / the plugin: its `task_pr_sources` row, live again (`addLinksTx` with a source).
pub async fn upsert_pr_source(
    conn: &mut Conn,
    task_id: &str,
    url: &str,
    source: &str,
    matched_key: &str,
    matched_in: &str,
    ts: &str,
) -> R<()> {
    crate::query(
        "INSERT INTO task_pr_sources (task_id, url, source, matched_key, matched_in, linked_at, removed_at) \
         VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (task_id, url) DO UPDATE SET source = excluded.source, \
         matched_key = excluded.matched_key, matched_in = excluded.matched_in, linked_at = excluded.linked_at, \
         removed_at = NULL",
    )
    .bind(task_id)
    .bind(url)
    .bind(source)
    .bind(matched_key)
    .bind(matched_in)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}

/// An added PR the user links by hand: an existing source row becomes `manual` and live (`notePrChanges`).
pub async fn set_pr_source_manual(conn: &mut Conn, task_id: &str, url: &str, ts: &str) -> R<()> {
    crate::query(
        "UPDATE task_pr_sources SET source = 'manual', matched_key = NULL, matched_in = NULL, linked_at = ?, \
         removed_at = NULL WHERE task_id = ? AND url = ?",
    )
    .bind(ts)
    .bind(task_id)
    .bind(url)
    .execute(conn)
    .await
    .map(|_| ())
}

/// An unlinked PR: a `manual` source row marked removed, so the key sync never links it again (`notePrChanges`).
pub async fn set_pr_source_removed(conn: &mut Conn, task_id: &str, url: &str, ts: &str) -> R<()> {
    crate::query(
        "INSERT INTO task_pr_sources (task_id, url, source, matched_key, matched_in, linked_at, removed_at) \
         VALUES (?, ?, 'manual', NULL, NULL, ?, ?) ON CONFLICT (task_id, url) DO UPDATE SET removed_at = ?",
    )
    .bind(task_id)
    .bind(url)
    .bind(ts)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}
