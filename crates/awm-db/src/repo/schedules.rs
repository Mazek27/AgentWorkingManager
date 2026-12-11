//! Queries of the `schedules` service (`services/schedules.ts`): `schedules` rows, their template / milestone names
//! and the state of a run's previous task. Label and milestone lookups reuse the stand-ins in `repo::templates` and
//! `repo::tasks::standins`.

use crate::rows::SchedulesRow;
use sqlx::sqlite::SqliteRow;
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// A schedule with the names of its template and milestone (left joins; None when unset or deleted).
#[derive(Debug, Clone)]
pub struct ScheduleView {
    pub row: SchedulesRow,
    pub template: Option<String>,
    pub milestone: Option<String>,
}

fn view(r: &SqliteRow) -> R<ScheduleView> {
    Ok(ScheduleView {
        row: SchedulesRow::from_row(r)?,
        template: r.try_get("template_name")?,
        milestone: r.try_get("milestone_name")?,
    })
}

const VIEW_SELECT: &str = "SELECT s.*, t.name AS template_name, m.name AS milestone_name FROM schedules s \
     LEFT JOIN task_templates t ON t.id = s.template_id LEFT JOIN milestones m ON m.id = s.milestone_id";

pub async fn view_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<ScheduleView>> {
    let sql = format!("{VIEW_SELECT} WHERE s.id = ?");
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(conn)
        .await?
        .as_ref()
        .map(view)
        .transpose()
}

/// The project's schedules ordered by name (case-insensitively), then id.
pub async fn views_of_project(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<ScheduleView>> {
    // -- dialect: sqlite (COLLATE NOCASE ordering)
    let sql = format!("{VIEW_SELECT} WHERE s.project_id = ? ORDER BY s.name, s.id");
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(project_id)
        .fetch_all(conn)
        .await?
        .iter()
        .map(view)
        .collect()
}

pub async fn get(conn: &mut SqliteConnection, id: &str) -> R<Option<SchedulesRow>> {
    sqlx::query_as("SELECT * FROM schedules WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Case-insensitive (the `name` column is COLLATE NOCASE); the caller trims.
pub async fn get_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<SchedulesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    sqlx::query_as("SELECT * FROM schedules WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// Enabled schedules whose `next_run_at` is at or before `at` (ISO strings compare in time order), oldest first.
pub async fn due(conn: &mut SqliteConnection, at: &str) -> R<Vec<SchedulesRow>> {
    sqlx::query_as(
        "SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id",
    )
    .bind(at)
    .fetch_all(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &SchedulesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO schedules (id, project_id, name, cron, timezone, title, description, template_id, milestone_id, \
         enabled, last_run_at, next_run_at, last_task_id, created_at, updated_at, label_ids, consecutive_failures, \
         last_error, last_failed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.cron)
    .bind(&r.timezone)
    .bind(&r.title)
    .bind(&r.description)
    .bind(&r.template_id)
    .bind(&r.milestone_id)
    .bind(r.enabled)
    .bind(&r.last_run_at)
    .bind(&r.next_run_at)
    .bind(&r.last_task_id)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.label_ids)
    .bind(r.consecutive_failures)
    .bind(&r.last_error)
    .bind(&r.last_failed_at)
    .execute(conn)
    .await?;
    Ok(())
}

/// Writes every mutable column of the row (the service re-read it in the same transaction and changed it).
pub async fn update(conn: &mut SqliteConnection, r: &SchedulesRow) -> R<()> {
    sqlx::query(
        "UPDATE schedules SET name = ?, cron = ?, timezone = ?, title = ?, description = ?, template_id = ?, \
         milestone_id = ?, enabled = ?, last_run_at = ?, next_run_at = ?, last_task_id = ?, updated_at = ?, \
         label_ids = ?, consecutive_failures = ?, last_error = ?, last_failed_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.cron)
    .bind(&r.timezone)
    .bind(&r.title)
    .bind(&r.description)
    .bind(&r.template_id)
    .bind(&r.milestone_id)
    .bind(r.enabled)
    .bind(&r.last_run_at)
    .bind(&r.next_run_at)
    .bind(&r.last_task_id)
    .bind(&r.updated_at)
    .bind(&r.label_ids)
    .bind(r.consecutive_failures)
    .bind(&r.last_error)
    .bind(&r.last_failed_at)
    .bind(&r.id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM schedules WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// `(status, deleted_at)` of a task, for the previous run's task.
pub async fn task_state(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT status, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}
