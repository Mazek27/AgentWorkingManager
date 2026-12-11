//! Queries of the tips service (`services/tips.ts`): the window reads of `collect` and the `tips_reports` table.
//! `project_id` `None` is "all projects" (reads) or the global report (`tips_reports.project_id IS NULL`).

use crate::rows::TipsReportsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `task_checks` row of the window with its task's project: `(task_id, project_id, kind, status, failures, retried_pass)`
/// (the last two are JSON text), oldest first.
pub type CheckRow = (String, String, String, String, String, String);

/// Checks reported in `[start, end)` (all projects when `project_id` is `None`).
pub async fn check_rows(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    start: &str,
    end: &str,
) -> R<Vec<CheckRow>> {
    // -- dialect: sqlite (rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT c.task_id, t.project_id, c.kind, c.status, c.failures, c.retried_pass \
         FROM task_checks c INNER JOIN tasks t ON t.id = c.task_id \
         WHERE (?1 IS NULL OR t.project_id = ?1) AND c.created_at >= ?2 AND c.created_at < ?3 \
         ORDER BY c.created_at ASC, c.rowid ASC",
    )
    .bind(project_id)
    .bind(start)
    .bind(end)
    .fetch_all(conn)
    .await
}

/// `(project_id, task_id, type, payload JSON, created_at)` of an activity row.
pub type ActRow = (String, Option<String>, String, String, String);

/// The handoff and warning rows of the window (`task.path_conflict` is matched by name only).
pub async fn warning_rows(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    start: &str,
    end: &str,
) -> R<Vec<ActRow>> {
    // -- dialect: sqlite (rowid as the tie-break of one millisecond)
    sqlx::query_as(
        "SELECT project_id, task_id, type, payload, created_at FROM activity \
         WHERE (?1 IS NULL OR project_id = ?1) AND created_at >= ?2 AND created_at < ?3 \
         AND type IN ('task.handoff', 'task.overlap_warned', 'task.path_conflict', 'task.budget_warned', \
                      'task.auto_resumed', 'task.auto_resume_gave_up') \
         ORDER BY created_at ASC, rowid ASC",
    )
    .bind(project_id)
    .bind(start)
    .bind(end)
    .fetch_all(conn)
    .await
}

/// `(id, key, title, project_id)` of the tasks in `ids_json` (a JSON array of ids), deleted ones too. `key` is
/// `<project key>-<number>`, null for a row an older server wrote (until the boot heal).
pub async fn task_refs(
    conn: &mut SqliteConnection,
    ids_json: &str,
) -> R<Vec<(String, Option<String>, String, String)>> {
    // -- dialect: sqlite (json_each)
    sqlx::query_as(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, t.title, t.project_id \
         FROM tasks t WHERE t.id IN (SELECT value FROM json_each(?))",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

/// All-time retried-pass count of a flaky test.
pub async fn flaky_count(
    conn: &mut SqliteConnection,
    project_id: &str,
    file: &str,
    name: &str,
) -> R<Option<i64>> {
    sqlx::query_scalar(
        "SELECT count FROM flaky_tests WHERE project_id = ? AND file = ? AND name = ?",
    )
    .bind(project_id)
    .bind(file)
    .bind(name)
    .fetch_optional(conn)
    .await
}

/// Whether any activity row lies in `[start, end)`.
pub async fn has_activity(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    start: &str,
    end: &str,
) -> R<bool> {
    let id: Option<String> = sqlx::query_scalar(
        "SELECT id FROM activity WHERE (?1 IS NULL OR project_id = ?1) AND created_at >= ?2 AND created_at < ?3 LIMIT 1",
    )
    .bind(project_id)
    .bind(start)
    .bind(end)
    .fetch_optional(conn)
    .await?;
    Ok(id.is_some())
}

/// Projects (that exist, the board pseudo project excluded) with any activity row in `[start, end)`.
pub async fn active_project_ids(
    conn: &mut SqliteConnection,
    start: &str,
    end: &str,
    board_project_id: &str,
) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT DISTINCT project_id FROM activity WHERE created_at >= ?1 AND created_at < ?2 AND project_id <> ?3 \
         AND project_id IN (SELECT id FROM projects) ORDER BY project_id",
    )
    .bind(start)
    .bind(end)
    .bind(board_project_id)
    .fetch_all(conn)
    .await
}

// --- tips_reports

/// The scope's report of `day`.
pub async fn find_report(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    day: &str,
) -> R<Option<TipsReportsRow>> {
    sqlx::query_as(
        "SELECT id, project_id, day, json, markdown, created_at, updated_at FROM tips_reports \
         WHERE ((?1 IS NULL AND project_id IS NULL) OR project_id = ?1) AND day = ?2",
    )
    .bind(project_id)
    .bind(day)
    .fetch_optional(conn)
    .await
}

pub async fn insert_report(conn: &mut SqliteConnection, r: &TipsReportsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO tips_reports (id, project_id, day, json, markdown, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.day)
    .bind(&r.json)
    .bind(&r.markdown)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await?;
    Ok(())
}

/// A rerun: data, Markdown and `updated_at` only.
pub async fn update_report(
    conn: &mut SqliteConnection,
    id: &str,
    json: &str,
    markdown: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query("UPDATE tips_reports SET json = ?, markdown = ?, updated_at = ? WHERE id = ?")
        .bind(json)
        .bind(markdown)
        .bind(updated_at)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// The scope's reports, newest day first, at most `limit`.
pub async fn list_reports(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    limit: i64,
) -> R<Vec<TipsReportsRow>> {
    sqlx::query_as(
        "SELECT id, project_id, day, json, markdown, created_at, updated_at FROM tips_reports \
         WHERE ((?1 IS NULL AND project_id IS NULL) OR project_id = ?1) ORDER BY day DESC LIMIT ?2",
    )
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}
