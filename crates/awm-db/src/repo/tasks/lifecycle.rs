//! SQL of the tasks lifecycle paths: delete / restore (trash cascade), archive, links and notes, plus the SQL of the
//! stand-ins for the counters, path reservations, questions and commit metadata services (AWM-727).

use crate::rows::{CommitMetaRow, SubtasksRow, TasksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

// --- trash cascade (`descendantsOf`, `applyDelete`, `restore`)

/// Live direct children of `parent_id` (`descendantsOf` with `liveTask`).
pub async fn live_children(conn: &mut SqliteConnection, parent_id: &str) -> R<Vec<TasksRow>> {
    sqlx::query_as(
        "SELECT * FROM tasks WHERE parent_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id",
    )
    .bind(parent_id)
    .fetch_all(conn)
    .await
}

/// Direct children of `parent_id` trashed with the stamp `deleted_at` (`descendantsOf` for `restore`).
pub async fn children_trashed_at(
    conn: &mut SqliteConnection,
    parent_id: &str,
    deleted_at: &str,
) -> R<Vec<TasksRow>> {
    sqlx::query_as(
        "SELECT * FROM tasks WHERE parent_id = ? AND deleted_at = ? ORDER BY position, created_at, id",
    )
    .bind(parent_id)
    .bind(deleted_at)
    .fetch_all(conn)
    .await
}

/// Trashes a task (`deleted_at` and `updated_at` = `ts`).
pub async fn trash(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Brings a task back from the trash (`updated_at` = `ts`).
pub async fn untrash(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET deleted_at = NULL, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Ids of the open questions of a task (`questionsOf(.., 'open')`), newest first.
pub async fn open_question_ids(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT id FROM questions WHERE task_id = ? AND status = 'open' ORDER BY created_at DESC, id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

// --- counters (STAND-IN, counters service: `releaseForTask` with reason `task_deleted`)

/// `(id, counter, value, agent_id)` of the active number reservations of a task.
pub async fn active_number_reservations(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, String, String, Option<String>)>> {
    sqlx::query_as(
        "SELECT id, counter, value, agent_id FROM number_reservations WHERE task_id = ? AND status = 'active'",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

pub async fn release_number_reservation(
    conn: &mut SqliteConnection,
    id: &str,
    reason: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE number_reservations SET status = 'released', release_reason = ?, released_at = ? WHERE id = ?",
    )
    .bind(reason)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- path reservations (STAND-IN, path_reservations service: `clearForTask`)

/// Deletes the task's path reservations and returns their patterns (insertion order).
pub async fn clear_path_reservations(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid is the insertion order `DELETE .. RETURNING` gives in Node)
    let patterns: Vec<String> = sqlx::query_scalar(
        "SELECT pattern FROM task_path_reservations WHERE task_id = ? ORDER BY rowid",
    )
    .bind(task_id)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM task_path_reservations WHERE task_id = ?")
        .bind(task_id)
        .execute(conn)
        .await?;
    Ok(patterns)
}

// --- archive

/// `(id, project_id)` of up to `limit` done, unarchived, live tasks not touched since `cutoff`, oldest first.
pub async fn archive_candidates(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    cutoff: &str,
    limit: i64,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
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
    conn: &mut SqliteConnection,
    id: &str,
    project_id: Option<&str>,
    cutoff: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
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

pub async fn subtask(conn: &mut SqliteConnection, id: &str) -> R<Option<SubtasksRow>> {
    sqlx::query_as("SELECT * FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn subtask_updated_at(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT updated_at FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn set_subtask_updated_at(conn: &mut SqliteConnection, id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE subtasks SET updated_at = ? WHERE id = ?")
        .bind(at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_subtask_links(
    conn: &mut SqliteConnection,
    id: &str,
    files: &str,
    commits: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query("UPDATE subtasks SET files = ?, commits = ?, updated_at = ? WHERE id = ?")
        .bind(files)
        .bind(commits)
        .bind(updated_at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_task_links(
    conn: &mut SqliteConnection,
    id: &str,
    files: &str,
    commits: &str,
    prs: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query("UPDATE tasks SET files = ?, commits = ?, prs = ?, updated_at = ? WHERE id = ?")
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
    conn: &mut SqliteConnection,
    task_id: &str,
    url: &str,
    source: &str,
    matched_key: &str,
    matched_in: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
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
pub async fn set_pr_source_manual(
    conn: &mut SqliteConnection,
    task_id: &str,
    url: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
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
pub async fn set_pr_source_removed(
    conn: &mut SqliteConnection,
    task_id: &str,
    url: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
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

// --- commit metadata (STAND-IN, task_queries: `upsertCommitMeta`)

pub async fn commit_meta(
    conn: &mut SqliteConnection,
    project_id: &str,
    sha: &str,
) -> R<Option<CommitMetaRow>> {
    sqlx::query_as("SELECT * FROM commit_meta WHERE project_id = ? AND sha = ?")
        .bind(project_id)
        .bind(sha)
        .fetch_optional(conn)
        .await
}

pub async fn insert_commit_meta(conn: &mut SqliteConnection, r: &CommitMetaRow) -> R<()> {
    sqlx::query(
        "INSERT INTO commit_meta (project_id, sha, subject, author, author_login, committed_at, source, fetched_at, \
         error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.project_id)
    .bind(&r.sha)
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update_commit_meta(conn: &mut SqliteConnection, r: &CommitMetaRow) -> R<()> {
    sqlx::query(
        "UPDATE commit_meta SET subject = ?, author = ?, author_login = ?, committed_at = ?, source = ?, \
         fetched_at = ?, error = ? WHERE project_id = ? AND sha = ?",
    )
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .bind(&r.project_id)
    .bind(&r.sha)
    .execute(conn)
    .await
    .map(|_| ())
}
