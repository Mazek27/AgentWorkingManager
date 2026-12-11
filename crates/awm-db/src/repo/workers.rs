//! Queries of the `workers` service (`services/workers.ts`): worker slots (`workers`) and their runs (`worker_runs`).

use crate::rows::{WorkerRunsRow, WorkersRow};
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// A run with its task title and the task's number / project key (for the task key).
#[derive(Debug, Clone, PartialEq)]
pub struct RunWithTask {
    pub run: WorkerRunsRow,
    pub task_title: String,
    pub task_number: Option<i64>,
    pub project_key: Option<String>,
}

impl<'r> FromRow<'r, sqlx::sqlite::SqliteRow> for RunWithTask {
    fn from_row(row: &'r sqlx::sqlite::SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            run: WorkerRunsRow::from_row(row)?,
            task_title: row.try_get("task_title")?,
            task_number: row.try_get("task_number")?,
            project_key: row.try_get("project_key")?,
        })
    }
}

/// `(id, project_id, assigned_agent_id)` of a live (not deleted) task.
pub type LiveTask = (String, String, Option<String>);

/// The columns a run row adds to `worker_runs.*` for a listing.
const WITH_TASK: &str = "SELECT wr.*, t.title AS task_title, t.number AS task_number, p.key AS project_key \
     FROM worker_runs wr JOIN tasks t ON t.id = wr.task_id JOIN projects p ON p.id = t.project_id";

/// The finished runs of one agent, newest first, bounded (`?` = agent id, limit). Reads `idx_worker_runs_finished`.
pub const RECENT_RUNS_SQL: &str = "SELECT wr.*, t.title AS task_title, t.number AS task_number, p.key AS project_key \
     FROM worker_runs wr JOIN tasks t ON t.id = wr.task_id JOIN projects p ON p.id = t.project_id \
     WHERE wr.agent_id = ? AND wr.outcome IS NOT NULL ORDER BY wr.finished_at DESC, wr.started_at DESC LIMIT ?";

pub async fn worker(conn: &mut SqliteConnection, agent_id: &str) -> R<Option<WorkersRow>> {
    sqlx::query_as("SELECT * FROM workers WHERE agent_id = ?")
        .bind(agent_id)
        .fetch_optional(conn)
        .await
}

/// Whether the slot agent `name` of the project is a worker whose process reported its exit.
pub async fn is_stopped_slot(conn: &mut SqliteConnection, project_id: &str, name: &str) -> R<bool> {
    sqlx::query_scalar::<_, i64>(
        "SELECT 1 FROM agents a JOIN workers w ON w.agent_id = a.id \
         WHERE a.project_id = ? AND a.name = ? AND w.stopped_at IS NOT NULL",
    )
    .bind(project_id)
    .bind(name)
    .fetch_optional(conn)
    .await
    .map(|r| r.is_some())
}

/// Inserts the worker row or replaces every column of an existing one (a re-registration).
pub async fn upsert_worker(conn: &mut SqliteConnection, w: &WorkersRow) -> R<()> {
    sqlx::query(
        "INSERT INTO workers (agent_id, project_id, host, slot, pid, version, label_id, config, started_at, stopped_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT (agent_id) DO UPDATE SET project_id = excluded.project_id, host = excluded.host, \
         slot = excluded.slot, pid = excluded.pid, version = excluded.version, label_id = excluded.label_id, \
         config = excluded.config, started_at = excluded.started_at, stopped_at = excluded.stopped_at",
    )
    .bind(&w.agent_id)
    .bind(&w.project_id)
    .bind(&w.host)
    .bind(w.slot)
    .bind(w.pid)
    .bind(&w.version)
    .bind(&w.label_id)
    .bind(&w.config)
    .bind(&w.started_at)
    .bind(&w.stopped_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_stopped(conn: &mut SqliteConnection, agent_id: &str, at: &str) -> R<()> {
    sqlx::query("UPDATE workers SET stopped_at = ? WHERE agent_id = ?")
        .bind(at)
        .bind(agent_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Workers with their marker label's name, ordered by host, slot, agent id. Stopped ones only with
/// `include_stopped`; `project_id` narrows to one project.
pub async fn list_workers(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    include_stopped: bool,
) -> R<Vec<(WorkersRow, Option<String>)>> {
    const HEAD: &str = "SELECT w.*, l.name AS label_name FROM workers w \
         INNER JOIN agents a ON a.id = w.agent_id LEFT JOIN labels l ON l.id = w.label_id";
    const ORDER: &str = " ORDER BY w.host, w.slot, w.agent_id";
    let rows = match (project_id, include_stopped) {
        (Some(p), true) => {
            sqlx::query(cat(&[HEAD, " WHERE w.project_id = ?", ORDER]))
                .bind(p)
                .fetch_all(conn)
                .await?
        }
        (Some(p), false) => {
            sqlx::query(cat(&[
                HEAD,
                " WHERE w.project_id = ? AND w.stopped_at IS NULL",
                ORDER,
            ]))
            .bind(p)
            .fetch_all(conn)
            .await?
        }
        (None, true) => sqlx::query(cat(&[HEAD, ORDER])).fetch_all(conn).await?,
        (None, false) => {
            sqlx::query(cat(&[HEAD, " WHERE w.stopped_at IS NULL", ORDER]))
                .fetch_all(conn)
                .await?
        }
    };
    rows.iter()
        .map(|r| Ok((WorkersRow::from_row(r)?, r.try_get("label_name")?)))
        .collect()
}

/// Joins constant SQL pieces of this file (never user input) into one statement.
fn cat(parts: &[&str]) -> sqlx::AssertSqlSafe<String> {
    sqlx::AssertSqlSafe(parts.concat())
}

pub async fn run(conn: &mut SqliteConnection, id: &str) -> R<Option<WorkerRunsRow>> {
    sqlx::query_as("SELECT * FROM worker_runs WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn open_run_of(conn: &mut SqliteConnection, agent_id: &str) -> R<Option<WorkerRunsRow>> {
    sqlx::query_as("SELECT * FROM worker_runs WHERE agent_id = ? AND outcome IS NULL")
        .bind(agent_id)
        .fetch_optional(conn)
        .await
}

pub async fn open_runs_of(conn: &mut SqliteConnection, agent_id: &str) -> R<Vec<WorkerRunsRow>> {
    sqlx::query_as("SELECT * FROM worker_runs WHERE agent_id = ? AND outcome IS NULL")
        .bind(agent_id)
        .fetch_all(conn)
        .await
}

pub async fn open_run_with_task(
    conn: &mut SqliteConnection,
    agent_id: &str,
) -> R<Option<RunWithTask>> {
    sqlx::query_as(cat(&[
        WITH_TASK,
        " WHERE wr.agent_id = ? AND wr.outcome IS NULL",
    ]))
    .bind(agent_id)
    .fetch_optional(conn)
    .await
}

pub async fn recent_runs_with_task(
    conn: &mut SqliteConnection,
    agent_id: &str,
    limit: i64,
) -> R<Vec<RunWithTask>> {
    sqlx::query_as(RECENT_RUNS_SQL)
        .bind(agent_id)
        .bind(limit)
        .fetch_all(conn)
        .await
}

/// `(id, project_id, assigned_agent_id)` of the task unless it is in the trash.
pub async fn live_task(conn: &mut SqliteConnection, task_id: &str) -> R<Option<LiveTask>> {
    sqlx::query_as(
        "SELECT id, project_id, assigned_agent_id FROM tasks WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
}

/// Start of the task's latest escalated run.
pub async fn last_escalated_at(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT started_at FROM worker_runs WHERE task_id = ? AND escalated = 1 ORDER BY started_at DESC LIMIT 1",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
}

/// Time of the task's latest `task.returned` activity.
pub async fn last_returned_at(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT created_at FROM activity WHERE task_id = ? AND type = 'task.returned' ORDER BY created_at DESC LIMIT 1",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
}

/// Runs of the task with one of the three counted outcomes, started after `cutoff` (none = all).
pub async fn count_counted_runs(
    conn: &mut SqliteConnection,
    task_id: &str,
    counted: [&str; 3],
    cutoff: Option<&str>,
) -> R<i64> {
    match cutoff {
        Some(c) => {
            sqlx::query_scalar(
                "SELECT count(*) FROM worker_runs WHERE task_id = ? AND outcome IN (?, ?, ?) AND started_at > ?",
            )
            .bind(task_id)
            .bind(counted[0])
            .bind(counted[1])
            .bind(counted[2])
            .bind(c)
            .fetch_one(conn)
            .await
        }
        None => {
            sqlx::query_scalar(
                "SELECT count(*) FROM worker_runs WHERE task_id = ? AND outcome IN (?, ?, ?)",
            )
            .bind(task_id)
            .bind(counted[0])
            .bind(counted[1])
            .bind(counted[2])
            .fetch_one(conn)
            .await
        }
    }
}

pub async fn insert_run(conn: &mut SqliteConnection, r: &WorkerRunsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO worker_runs (id, agent_id, project_id, task_id, attempt, phase, phase_at, last_output_at, branch, \
         worktree, session_id, pr_url, outcome, error, escalated, started_at, finished_at, exit_code) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.agent_id)
    .bind(&r.project_id)
    .bind(&r.task_id)
    .bind(r.attempt)
    .bind(&r.phase)
    .bind(&r.phase_at)
    .bind(&r.last_output_at)
    .bind(&r.branch)
    .bind(&r.worktree)
    .bind(&r.session_id)
    .bind(&r.pr_url)
    .bind(&r.outcome)
    .bind(&r.error)
    .bind(r.escalated)
    .bind(&r.started_at)
    .bind(&r.finished_at)
    .bind(r.exit_code)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes every mutable column of the run (the service computes the new row).
pub async fn update_run(conn: &mut SqliteConnection, r: &WorkerRunsRow) -> R<()> {
    sqlx::query(
        "UPDATE worker_runs SET phase = ?, phase_at = ?, last_output_at = ?, branch = ?, worktree = ?, session_id = ?, \
         pr_url = ?, outcome = ?, error = ?, escalated = ?, finished_at = ?, exit_code = ? WHERE id = ?",
    )
    .bind(&r.phase)
    .bind(&r.phase_at)
    .bind(&r.last_output_at)
    .bind(&r.branch)
    .bind(&r.worktree)
    .bind(&r.session_id)
    .bind(&r.pr_url)
    .bind(&r.outcome)
    .bind(&r.error)
    .bind(r.escalated)
    .bind(&r.finished_at)
    .bind(r.exit_code)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The task's runs, newest first.
pub async fn runs_of_task(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<WorkerRunsRow>> {
    sqlx::query_as(
        "SELECT * FROM worker_runs WHERE task_id = ? ORDER BY started_at DESC, attempt DESC",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}
