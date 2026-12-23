//! Queries of the `review` service (`services/review.ts`): the heuristics' reads over a project's live tasks and the
//! `project_reviews` row (settings, schedule, last result).

use crate::rows::ProjectReviewsRow;
use sqlx::SqliteConnection;
use std::collections::HashMap;

type R<T> = Result<T, sqlx::Error>;

/// A project's live (not deleted, not archived) tasks, aliased `t`.
macro_rules! live {
    () => {
        "t.project_id = ? AND t.deleted_at IS NULL AND t.archived_at IS NULL"
    };
}

pub async fn get_row(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Option<ProjectReviewsRow>> {
    sqlx::query_as(concat!(
        "SELECT project_id, enabled, cron, timezone, stale_days, question_days, min_steps, duplicate_threshold, ",
        "allow_proposals, post_message, last_run_at, next_run_at, last_result, consecutive_failures, last_error, ",
        "last_failed_at, created_at, updated_at, unassign_days FROM project_reviews WHERE project_id = ?"
    ))
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

// --- heuristics

/// In progress, not held by a stale agent, whose last activity (else `updated_at`) is before `cutoff`: `(id, title,
/// last)`, oldest first.
pub async fn stale_in_progress(
    conn: &mut SqliteConnection,
    project_id: &str,
    cutoff: &str,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(concat!(
        "SELECT t.id, t.title, coalesce(max(a.created_at), t.updated_at) AS last FROM tasks t ",
        "LEFT JOIN activity a ON a.task_id = t.id LEFT JOIN agents g ON g.id = t.assigned_agent_id ",
        "WHERE ",
        live!(),
        " AND t.status = 'in_progress' AND g.stale_at IS NULL GROUP BY t.id ",
        "HAVING coalesce(max(a.created_at), t.updated_at) < ? ORDER BY last ASC, t.id ASC"
    ))
    .bind(project_id)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// In progress with no assignee or a removed one, since before `cutoff`: `(id, title, since)`, oldest first. `since` is
/// the assignee's removal, else the last claim / release / status / assignee change (else the creation): notes and links
/// do not reset it.
pub async fn unassigned_in_progress(
    conn: &mut SqliteConnection,
    project_id: &str,
    cutoff: &str,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(concat!(
        "SELECT id, title, since FROM (SELECT t.id, t.title, coalesce(g.removed_at, ",
        "(SELECT max(a.created_at) FROM activity a WHERE a.task_id = t.id AND (a.type IN ",
        "('task.claimed', 'task.released', 'task.status_changed') OR (a.type = 'task.updated' AND EXISTS ",
        "(SELECT 1 FROM json_each(a.payload, '$.changed') c WHERE c.value = 'assignedAgentId')))), ",
        "t.created_at) AS since FROM tasks t LEFT JOIN agents g ON g.id = t.assigned_agent_id WHERE ",
        live!(),
        " AND t.status = 'in_progress' AND (t.assigned_agent_id IS NULL OR g.removed_at IS NOT NULL)) ",
        "WHERE since < ? ORDER BY since ASC, id ASC"
    ))
    .bind(project_id)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// A todo (owner-action tasks left out: they are the human's one-liners) with its live step count: `(id, title, description, created_at, steps)`, oldest first.
pub type TodoRow = (String, String, Option<String>, String, i64);

pub async fn todos(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<TodoRow>> {
    sqlx::query_as(concat!(
        "SELECT t.id, t.title, t.description, t.created_at, ",
        "(SELECT count(*) FROM subtasks s WHERE s.task_id = t.id AND s.deleted_at IS NULL) AS steps ",
        "FROM tasks t WHERE ",
        live!(),
        " AND t.status = 'todo' AND t.owner_action = 0 ORDER BY t.created_at ASC, t.id ASC"
    ))
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// The newest `limit` open (todo / in progress / blocked) tasks: `(id, title, created_at)`.
pub async fn open_tasks(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(concat!(
        "SELECT t.id, t.title, t.created_at FROM tasks t WHERE ",
        live!(),
        " AND t.status IN ('todo', 'in_progress', 'blocked') ORDER BY t.created_at DESC, t.id DESC LIMIT ?"
    ))
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Open questions asked before `cutoff` on live tasks: the count of all of them.
pub async fn old_questions_count(
    conn: &mut SqliteConnection,
    project_id: &str,
    cutoff: &str,
) -> R<i64> {
    let (n,): (i64,) = sqlx::query_as(concat!(
        "SELECT count(*) FROM questions q INNER JOIN tasks t ON t.id = q.task_id WHERE q.project_id = ? ",
        "AND q.status = 'open' AND q.created_at < ? AND ",
        live!()
    ))
    .bind(project_id)
    .bind(cutoff)
    .bind(project_id)
    .fetch_one(conn)
    .await?;
    Ok(n)
}

/// The oldest `limit` of them: `(task_id, title, question, created_at)`.
pub async fn old_questions(
    conn: &mut SqliteConnection,
    project_id: &str,
    cutoff: &str,
    limit: i64,
) -> R<Vec<(String, String, String, String)>> {
    sqlx::query_as(concat!(
        "SELECT t.id, t.title, q.question, q.created_at FROM questions q INNER JOIN tasks t ON t.id = q.task_id ",
        "WHERE q.project_id = ? AND q.status = 'open' AND q.created_at < ? AND ",
        live!(),
        " ORDER BY q.created_at ASC, q.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(cutoff)
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Milestones due before `today` (`YYYY-MM-DD`) with their open live task count: `(id, name, due_date, open)`.
pub async fn overdue_milestones(
    conn: &mut SqliteConnection,
    project_id: &str,
    today: &str,
) -> R<Vec<(String, String, String, i64)>> {
    sqlx::query_as(
        "SELECT m.id, m.name, m.due_date, (SELECT count(*) FROM tasks t WHERE t.milestone_id = m.id \
         AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done') AS open \
         FROM milestones m WHERE m.project_id = ? AND m.due_date IS NOT NULL AND m.due_date < ? \
         ORDER BY m.due_date ASC, m.name ASC",
    )
    .bind(project_id)
    .bind(today)
    .fetch_all(conn)
    .await
}

/// `id -> number` of the tasks `ids` (bounded by the report's finding count).
pub async fn task_numbers(conn: &mut SqliteConnection, ids: &[String]) -> R<HashMap<String, i64>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    // Only `?` placeholders are interpolated; the ids are bound.
    let sql = format!(
        "SELECT id, number FROM tasks WHERE id IN ({})",
        vec!["?"; ids.len()].join(", ")
    );
    let mut q = sqlx::query_as::<_, (String, i64)>(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    Ok(q.fetch_all(conn).await?.into_iter().collect())
}

// --- settings and runs

/// Every field `setSettings` writes.
pub struct SettingsFields<'a> {
    pub enabled: bool,
    pub cron: &'a str,
    pub timezone: &'a str,
    pub stale_days: i64,
    pub question_days: i64,
    pub min_steps: i64,
    pub duplicate_threshold: f64,
    pub allow_proposals: bool,
    pub post_message: bool,
    pub unassign_days: i64,
}

/// Inserts the settings, or on conflict replaces them (restarting the failure streak; the last run is kept).
pub async fn upsert_settings(
    conn: &mut SqliteConnection,
    project_id: &str,
    f: &SettingsFields<'_>,
    next_run_at: Option<&str>,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO project_reviews (project_id, enabled, cron, timezone, stale_days, question_days, min_steps, \
         duplicate_threshold, allow_proposals, post_message, unassign_days, next_run_at, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(project_id) DO UPDATE SET enabled = excluded.enabled, cron = excluded.cron, \
         timezone = excluded.timezone, stale_days = excluded.stale_days, question_days = excluded.question_days, \
         min_steps = excluded.min_steps, duplicate_threshold = excluded.duplicate_threshold, \
         allow_proposals = excluded.allow_proposals, post_message = excluded.post_message, \
         unassign_days = excluded.unassign_days, \
         next_run_at = excluded.next_run_at, consecutive_failures = 0, last_error = NULL, last_failed_at = NULL, \
         updated_at = excluded.updated_at",
    )
    .bind(project_id)
    .bind(f.enabled)
    .bind(f.cron)
    .bind(f.timezone)
    .bind(f.stale_days)
    .bind(f.question_days)
    .bind(f.min_steps)
    .bind(f.duplicate_threshold)
    .bind(f.allow_proposals)
    .bind(f.post_message)
    .bind(f.unassign_days)
    .bind(next_run_at)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await?;
    Ok(())
}

/// Deletes the stored settings; the number of rows removed.
pub async fn delete(conn: &mut SqliteConnection, project_id: &str) -> R<u64> {
    Ok(
        sqlx::query("DELETE FROM project_reviews WHERE project_id = ?")
            .bind(project_id)
            .execute(conn)
            .await?
            .rows_affected(),
    )
}

/// A run's result on the stored row.
pub async fn set_last_result(
    conn: &mut SqliteConnection,
    project_id: &str,
    last_run_at: &str,
    last_result: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_reviews SET last_run_at = ?, last_result = ?, updated_at = ? WHERE project_id = ?",
    )
    .bind(last_run_at)
    .bind(last_result)
    .bind(ts)
    .bind(project_id)
    .execute(conn)
    .await?;
    Ok(())
}

/// "Run now" without stored settings: a row with the default thresholds (schedule off) keeps the result.
pub async fn insert_with_result(
    conn: &mut SqliteConnection,
    project_id: &str,
    cron: &str,
    timezone: &str,
    last_run_at: &str,
    last_result: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO project_reviews (project_id, cron, timezone, last_run_at, last_result, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(project_id)
    .bind(cron)
    .bind(timezone)
    .bind(last_run_at)
    .bind(last_result)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await?;
    Ok(())
}

/// Due reviews (enabled, `next_run_at` <= `iso`), oldest first: `(project_id, consecutive_failures, last_failed_at)`.
pub async fn due(conn: &mut SqliteConnection, iso: &str) -> R<Vec<(String, i64, Option<String>)>> {
    sqlx::query_as(
        "SELECT project_id, consecutive_failures, last_failed_at FROM project_reviews \
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, project_id ASC",
    )
    .bind(iso)
    .fetch_all(conn)
    .await
}

/// After a successful scheduled run: the next time, and the failure streak cleared.
pub async fn advance(
    conn: &mut SqliteConnection,
    project_id: &str,
    next_run_at: Option<&str>,
) -> R<()> {
    sqlx::query(
        "UPDATE project_reviews SET next_run_at = ?, consecutive_failures = 0, last_error = NULL, \
         last_failed_at = NULL WHERE project_id = ?",
    )
    .bind(next_run_at)
    .bind(project_id)
    .execute(conn)
    .await?;
    Ok(())
}

/// A failed scheduled run; `disabled` also clears `next_run_at` (and stamps `updated_at` with `ts`).
pub async fn record_failure(
    conn: &mut SqliteConnection,
    project_id: &str,
    failures: i64,
    last_error: &str,
    failed_at: &str,
    disabled: bool,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_reviews SET consecutive_failures = ?, last_error = ?, last_failed_at = ?, \
         next_run_at = CASE WHEN ? THEN NULL ELSE next_run_at END, \
         updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE project_id = ?",
    )
    .bind(failures)
    .bind(last_error)
    .bind(failed_at)
    .bind(disabled)
    .bind(disabled)
    .bind(ts)
    .bind(project_id)
    .execute(conn)
    .await?;
    Ok(())
}
