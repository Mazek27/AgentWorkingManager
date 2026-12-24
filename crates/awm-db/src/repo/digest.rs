//! Queries of the `digest` service (`services/digest.ts`): the report's sections over a project's live tasks, the
//! `project_digests` schedule row and the `project_digest_notices` row.

use crate::Conn;
use crate::rows::{ProjectDigestNoticesRow, ProjectDigestsRow};

type R<T> = Result<T, sqlx::Error>;

/// A project's live (not deleted, not archived) tasks, aliased `t`.
macro_rules! live {
    () => {
        "t.project_id = ? AND t.deleted_at IS NULL AND t.archived_at IS NULL"
    };
}

// --- report

/// Tasks created in `[since, until)` (deleted ones excluded, archived ones included).
pub async fn opened_total(conn: &mut Conn, project_id: &str, since: &str, until: &str) -> R<i64> {
    crate::query_scalar(
        "SELECT COUNT(*) FROM tasks t WHERE t.project_id = ? AND t.deleted_at IS NULL \
         AND t.created_at >= ? AND t.created_at < ?",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .fetch_one(conn)
    .await
}

/// Newest first: `(id, title, status, created_at)`.
pub async fn opened_items(
    conn: &mut Conn,
    project_id: &str,
    since: &str,
    until: &str,
    limit: i64,
) -> R<Vec<(String, String, String, String)>> {
    // -- dialect: sqlite (rowid breaks the tie of one millisecond)
    crate::query_as(
        "SELECT t.id, t.title, t.status, t.created_at FROM tasks t WHERE t.project_id = ? AND t.deleted_at IS NULL \
         AND t.created_at >= ? AND t.created_at < ? ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Live tasks per status: `(status, count)`.
pub async fn status_counts(conn: &mut Conn, project_id: &str) -> R<Vec<(String, i64)>> {
    crate::query_as(concat!(
        "SELECT t.status, COUNT(*) FROM tasks t WHERE ",
        live!(),
        " GROUP BY t.status"
    ))
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// The stored `effort` JSON of every live step that has one.
pub async fn effort_rows(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar(concat!(
        "SELECT s.effort FROM subtasks s INNER JOIN tasks t ON t.id = s.task_id WHERE ",
        live!(),
        " AND s.deleted_at IS NULL AND s.effort IS NOT NULL"
    ))
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn blocked_tasks_total(conn: &mut Conn, project_id: &str) -> R<i64> {
    crate::query_scalar(concat!(
        "SELECT COUNT(*) FROM tasks t WHERE ",
        live!(),
        " AND t.status = 'blocked'"
    ))
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// A step of a finished task (done, or in review) is not blocking anyone.
pub async fn blocked_steps_total(conn: &mut Conn, project_id: &str) -> R<i64> {
    crate::query_scalar(concat!(
        "SELECT COUNT(*) FROM subtasks s INNER JOIN tasks t ON t.id = s.task_id WHERE ",
        live!(),
        " AND s.deleted_at IS NULL AND s.status = 'blocked' AND t.status NOT IN ('done', 'in_review')"
    ))
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// `(id, title, notes, agent_name)` of the blocked tasks, most recently updated first.
pub async fn blocked_tasks(
    conn: &mut Conn,
    project_id: &str,
    limit: i64,
) -> R<Vec<(String, String, Option<String>, Option<String>)>> {
    crate::query_as(concat!(
        "SELECT t.id, t.title, t.notes, a.name FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!(),
        " AND t.status = 'blocked' ORDER BY t.updated_at DESC, t.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// A blocked step: `(id, task_id, title, notes, task_title, agent_name)`.
pub type BlockedStepRow = (
    String,
    String,
    String,
    Option<String>,
    String,
    Option<String>,
);

pub async fn blocked_steps(
    conn: &mut Conn,
    project_id: &str,
    limit: i64,
) -> R<Vec<BlockedStepRow>> {
    crate::query_as(concat!(
        "SELECT s.id, t.id, s.title, s.notes, t.title, a.name FROM subtasks s INNER JOIN tasks t ON t.id = s.task_id ",
        "LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!(),
        " AND s.deleted_at IS NULL AND s.status = 'blocked' AND t.status NOT IN ('done', 'in_review') ",
        "ORDER BY s.updated_at DESC, s.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Body of the newest note entry of a step.
pub async fn newest_step_note(conn: &mut Conn, subtask_id: &str) -> R<Option<String>> {
    // -- dialect: sqlite (rowid breaks the tie of one millisecond)
    crate::query_scalar(
        "SELECT body FROM note_entries WHERE subtask_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(subtask_id)
    .fetch_optional(conn)
    .await
}

/// Body of the newest task-level note entry (not on a step).
pub async fn newest_task_note(conn: &mut Conn, task_id: &str) -> R<Option<String>> {
    // -- dialect: sqlite (rowid breaks the tie of one millisecond)
    crate::query_scalar(
        "SELECT body FROM note_entries WHERE task_id = ? AND subtask_id IS NULL \
         ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
}

/// Open questions on tasks that are not deleted.
pub async fn open_questions_total(conn: &mut Conn, project_id: &str) -> R<i64> {
    crate::query_scalar(
        "SELECT COUNT(*) FROM questions q INNER JOIN tasks t ON t.id = q.task_id \
         WHERE q.project_id = ? AND q.status = 'open' AND t.deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// `(question_id, task_id, task_title, question, asked_by, asked_at)`, oldest first.
pub type QuestionRow = (String, String, String, String, Option<String>, String);

pub async fn open_questions(conn: &mut Conn, project_id: &str, limit: i64) -> R<Vec<QuestionRow>> {
    crate::query_as(
        "SELECT q.id, t.id, t.title, q.question, a.name, q.created_at FROM questions q \
         INNER JOIN tasks t ON t.id = q.task_id LEFT JOIN agents a ON a.id = q.asked_by_agent_id \
         WHERE q.project_id = ? AND q.status = 'open' AND t.deleted_at IS NULL \
         ORDER BY q.created_at ASC, q.id ASC LIMIT ?",
    )
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn in_review_total(conn: &mut Conn, project_id: &str) -> R<i64> {
    crate::query_scalar(concat!(
        "SELECT COUNT(*) FROM tasks t WHERE ",
        live!(),
        " AND t.status = 'in_review'"
    ))
    .bind(project_id)
    .fetch_one(conn)
    .await
}

/// `(id, title, agent_name, summary, updated_at, waiting_since)`: longest waiting first. Waiting since = the task's
/// latest move to `in_review` in the activity log (a status change, or a creation in review), else `updated_at`.
pub type InReviewRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
);

pub async fn in_review(conn: &mut Conn, project_id: &str, limit: i64) -> R<Vec<InReviewRow>> {
    // -- dialect: sqlite (json_extract reads the status out of the activity payload)
    crate::query_as(concat!(
        "SELECT t.id, t.title, a.name, t.summary, t.updated_at, coalesce((",
        "SELECT max(x.created_at) FROM activity x WHERE x.task_id = t.id AND x.subtask_id IS NULL AND (",
        "(x.type = 'task.status_changed' AND json_extract(x.payload, '$.to') = 'in_review') ",
        "OR (x.type = 'task.created' AND json_extract(x.payload, '$.status') = 'in_review'))",
        "), t.updated_at) AS waiting FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!(),
        " AND t.status = 'in_review' ORDER BY waiting ASC, t.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn overdue_total(conn: &mut Conn, project_id: &str, today: &str) -> R<i64> {
    crate::query_scalar(concat!(
        "SELECT COUNT(*) FROM tasks t WHERE ",
        live!(),
        " AND t.status != 'done' AND t.due_date IS NOT NULL AND t.due_date < ?"
    ))
    .bind(project_id)
    .bind(today)
    .fetch_one(conn)
    .await
}

/// `(id, title, due_date, agent_name)`, most overdue first.
pub async fn overdue(
    conn: &mut Conn,
    project_id: &str,
    today: &str,
    limit: i64,
) -> R<Vec<(String, String, String, Option<String>)>> {
    crate::query_as(concat!(
        "SELECT t.id, t.title, t.due_date, a.name FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!(),
        " AND t.status != 'done' AND t.due_date IS NOT NULL AND t.due_date < ? ORDER BY t.due_date ASC, t.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(today)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Agents with activity in `[since, until)` (not `agent.*` rows): `(agent_id, name, changes)`.
pub async fn agent_activity(
    conn: &mut Conn,
    project_id: &str,
    since: &str,
    until: &str,
) -> R<Vec<(String, Option<String>, i64)>> {
    crate::query_as(
        "SELECT agent_id, max(agent_name), COUNT(*) FROM activity WHERE project_id = ? AND agent_id IS NOT NULL \
         AND type NOT LIKE 'agent.%' AND created_at >= ? AND created_at < ? GROUP BY agent_id",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .fetch_all(conn)
    .await
}

/// `(agent_id, payload)` of the `links.changed` rows in the same window.
pub async fn link_payloads(
    conn: &mut Conn,
    project_id: &str,
    since: &str,
    until: &str,
) -> R<Vec<(String, String)>> {
    crate::query_as(
        "SELECT agent_id, payload FROM activity WHERE project_id = ? AND agent_id IS NOT NULL \
         AND type NOT LIKE 'agent.%' AND created_at >= ? AND created_at < ? AND type = 'links.changed'",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .fetch_all(conn)
    .await
}

/// `(id, name)` of the project's agents with one of these names.
pub async fn agents_named(
    conn: &mut Conn,
    project_id: &str,
    names_json: &str,
) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (json_each unpacks the name list)
    crate::query_as(
        "SELECT id, name FROM agents WHERE project_id = ? AND name IN (SELECT value FROM json_each(?))",
    )
    .bind(project_id)
    .bind(names_json)
    .fetch_all(conn)
    .await
}

/// Questions asked in `[since, until)` (any status) on live tasks of the project.
pub async fn questions_asked_in(
    conn: &mut Conn,
    project_id: &str,
    since: &str,
    until: &str,
) -> R<i64> {
    crate::query_scalar(
        "SELECT COUNT(*) FROM questions q INNER JOIN tasks t ON t.id = q.task_id \
         WHERE q.project_id = ? AND t.deleted_at IS NULL AND q.created_at >= ? AND q.created_at < ?",
    )
    .bind(project_id)
    .bind(since)
    .bind(until)
    .fetch_one(conn)
    .await
}

// --- schedule

pub async fn get_row(conn: &mut Conn, project_id: &str) -> R<Option<ProjectDigestsRow>> {
    crate::query_as(
        "SELECT project_id, cron, timezone, webhook_id, last_run_at, next_run_at, created_at, updated_at, \
         consecutive_failures, last_error, last_failed_at FROM project_digests WHERE project_id = ?",
    )
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

/// `(name, enabled)` of a webhook.
pub async fn webhook_info(conn: &mut Conn, webhook_id: &str) -> R<Option<(String, bool)>> {
    crate::query_as("SELECT name, enabled FROM webhooks WHERE id = ?")
        .bind(webhook_id)
        .fetch_optional(conn)
        .await
}

/// Ids of the users (of `ids_json`) that have an address and are not deactivated.
pub async fn reachable_users(conn: &mut Conn, ids_json: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (json_each unpacks the id list)
    crate::query_scalar(
        "SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND email IS NOT NULL AND email != '' \
         AND deactivated_at IS NULL",
    )
    .bind(ids_json)
    .fetch_all(conn)
    .await
}

pub async fn get_notice(conn: &mut Conn, project_id: &str) -> R<Option<ProjectDigestNoticesRow>> {
    crate::query_as(
        "SELECT project_id, reason, webhook_name, created_at FROM project_digest_notices WHERE project_id = ?",
    )
    .bind(project_id)
    .fetch_optional(conn)
    .await
}

/// Rows deleted (0 or 1).
pub async fn delete_notice(conn: &mut Conn, project_id: &str) -> R<u64> {
    crate::query("DELETE FROM project_digest_notices WHERE project_id = ?")
        .bind(project_id)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Creates the schedule or replaces cron / time zone / webhook, restarting the failure streak; the window start
/// (`last_run_at`) of an existing row stays.
#[allow(clippy::too_many_arguments)]
pub async fn upsert(
    conn: &mut Conn,
    project_id: &str,
    cron: &str,
    timezone: &str,
    webhook_id: &str,
    last_run_at: &str,
    next_run_at: Option<&str>,
    ts: &str,
) -> R<ProjectDigestsRow> {
    // -- dialect: sqlite (ON CONFLICT upsert with RETURNING)
    crate::query_as(
        "INSERT INTO project_digests (project_id, cron, timezone, webhook_id, last_run_at, next_run_at, created_at, \
         updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET cron = excluded.cron, \
         timezone = excluded.timezone, webhook_id = excluded.webhook_id, next_run_at = excluded.next_run_at, \
         consecutive_failures = 0, last_error = NULL, last_failed_at = NULL, updated_at = excluded.updated_at \
         RETURNING project_id, cron, timezone, webhook_id, last_run_at, next_run_at, created_at, updated_at, \
         consecutive_failures, last_error, last_failed_at",
    )
    .bind(project_id)
    .bind(cron)
    .bind(timezone)
    .bind(webhook_id)
    .bind(last_run_at)
    .bind(next_run_at)
    .bind(ts)
    .bind(ts)
    .fetch_one(conn)
    .await
}

/// Rows deleted (0 or 1).
pub async fn delete_row(conn: &mut Conn, project_id: &str) -> R<u64> {
    crate::query("DELETE FROM project_digests WHERE project_id = ?")
        .bind(project_id)
        .execute(conn)
        .await
        .map(|r| r.rows_affected())
}

/// Rows whose `next_run_at` has passed: `(project_id, consecutive_failures, last_failed_at)`, oldest first.
pub async fn due(conn: &mut Conn, iso_now: &str) -> R<Vec<(String, i64, Option<String>)>> {
    crate::query_as(
        "SELECT project_id, consecutive_failures, last_failed_at FROM project_digests \
         WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, project_id ASC",
    )
    .bind(iso_now)
    .fetch_all(conn)
    .await
}

/// A successful run: the new window start and next run, the failure streak cleared.
pub async fn advance(
    conn: &mut Conn,
    project_id: &str,
    last_run_at: &str,
    next_run_at: Option<&str>,
    ts: &str,
) -> R<()> {
    crate::query(
        "UPDATE project_digests SET last_run_at = ?, next_run_at = ?, consecutive_failures = 0, last_error = NULL, \
         last_failed_at = NULL, updated_at = ? WHERE project_id = ?",
    )
    .bind(last_run_at)
    .bind(next_run_at)
    .bind(ts)
    .bind(project_id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Bookkeeping of a failed run; `disabled` also clears `next_run_at` and bumps `updated_at`.
pub async fn record_failure(
    conn: &mut Conn,
    project_id: &str,
    failures: i64,
    last_error: &str,
    failed_at: &str,
    disabled: bool,
    ts: &str,
) -> R<()> {
    if disabled {
        crate::query(
            "UPDATE project_digests SET consecutive_failures = ?, last_error = ?, last_failed_at = ?, \
             next_run_at = NULL, updated_at = ? WHERE project_id = ?",
        )
        .bind(failures)
        .bind(last_error)
        .bind(failed_at)
        .bind(ts)
        .bind(project_id)
        .execute(conn)
        .await
        .map(|_| ())
    } else {
        crate::query(
            "UPDATE project_digests SET consecutive_failures = ?, last_error = ?, last_failed_at = ? \
             WHERE project_id = ?",
        )
        .bind(failures)
        .bind(last_error)
        .bind(failed_at)
        .bind(project_id)
        .execute(conn)
        .await
        .map(|_| ())
    }
}
