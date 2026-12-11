//! Queries of the `checks` service (`services/checks.ts`): reported test / lint / typecheck runs (`task_checks`) and
//! the flaky-test registry (`flaky_tests`).

use crate::rows::{FlakyTestsRow, TaskChecksRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(project_id, deleted_at)` of the task; `None` when it does not exist (`mustGetLiveTaskRef`).
pub async fn task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `(task_id, deleted_at)` of the subtask (`assertLiveSubtaskOf`).
pub async fn subtask_ref(
    conn: &mut SqliteConnection,
    subtask_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT task_id, deleted_at FROM subtasks WHERE id = ?")
        .bind(subtask_id)
        .fetch_optional(conn)
        .await
}

/// True when the agent row exists (`agents.get`).
pub async fn agent_exists(conn: &mut SqliteConnection, agent_id: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agents WHERE id = ?")
        .bind(agent_id)
        .fetch_one(conn)
        .await?;
    Ok(n > 0)
}

pub async fn insert_check(conn: &mut SqliteConnection, r: &TaskChecksRow) -> R<()> {
    sqlx::query(
        "INSERT INTO task_checks (id, task_id, subtask_id, agent_id, kind, status, command, duration_ms, total, \
         failures, retried_pass, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.agent_id)
    .bind(&r.kind)
    .bind(&r.status)
    .bind(&r.command)
    .bind(r.duration_ms)
    .bind(r.total)
    .bind(&r.failures)
    .bind(&r.retried_pass)
    .bind(&r.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The task's checks, newest first (at most `limit`).
pub async fn checks_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: Option<i64>,
) -> R<Vec<TaskChecksRow>> {
    // -- dialect: sqlite (rowid breaks ties of equal created_at; LIMIT -1 = no limit)
    sqlx::query_as(
        "SELECT * FROM task_checks WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(limit.unwrap_or(-1))
    .fetch_all(conn)
    .await
}

/// Status of the task's newest check of `kind`.
pub async fn latest_check_status(
    conn: &mut SqliteConnection,
    task_id: &str,
    kind: &str,
) -> R<Option<String>> {
    // -- dialect: sqlite (rowid breaks ties of equal created_at)
    sqlx::query_scalar(
        "SELECT status FROM task_checks WHERE task_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(task_id)
    .bind(kind)
    .fetch_optional(conn)
    .await
}

pub async fn find_flaky(
    conn: &mut SqliteConnection,
    project_id: &str,
    file: &str,
    name: &str,
) -> R<Option<FlakyTestsRow>> {
    sqlx::query_as("SELECT * FROM flaky_tests WHERE project_id = ? AND file = ? AND name = ?")
        .bind(project_id)
        .bind(file)
        .bind(name)
        .fetch_optional(conn)
        .await
}

pub async fn insert_flaky(conn: &mut SqliteConnection, r: &FlakyTestsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO flaky_tests (id, project_id, file, name, count, first_seen, last_seen, task_ids) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.file)
    .bind(&r.name)
    .bind(r.count)
    .bind(&r.first_seen)
    .bind(&r.last_seen)
    .bind(&r.task_ids)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update_flaky(
    conn: &mut SqliteConnection,
    id: &str,
    count: i64,
    last_seen: &str,
    task_ids: &str,
) -> R<()> {
    sqlx::query("UPDATE flaky_tests SET count = ?, last_seen = ?, task_ids = ? WHERE id = ?")
        .bind(count)
        .bind(last_seen)
        .bind(task_ids)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// The project's flaky tests, most retried first, then most recently seen.
pub async fn list_flaky(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<FlakyTestsRow>> {
    sqlx::query_as(
        "SELECT * FROM flaky_tests WHERE project_id = ? ORDER BY count DESC, last_seen DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}
