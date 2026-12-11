//! Queries of the milestone forecast (`services/milestones.ts` `forecastOf`, `atRisk`): the activity replay inputs.

use crate::rows::MilestonesRow;
use sqlx::{AssertSqlSafe, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// `(id, status, created_at, milestone_id)` of a live task.
pub type ForecastTaskRow = (String, String, String, Option<String>);
/// `(type, task_id, payload JSON, created_at)` of an activity row.
pub type ForecastHistoryRow = (String, Option<String>, String, String);

/// Ids of the tasks that left milestone `milestone_id` (`task.updated` rows with `milestoneId.from` = it).
pub async fn left_task_ids(
    conn: &mut SqliteConnection,
    project_id: &str,
    milestone_id: &str,
) -> R<Vec<String>> {
    // -- dialect: sqlite (json_extract)
    sqlx::query_scalar(
        "SELECT DISTINCT task_id FROM activity WHERE project_id = ? AND type = 'task.updated' \
         AND task_id IS NOT NULL AND json_extract(payload, '$.milestoneId.from') = ?",
    )
    .bind(project_id)
    .bind(milestone_id)
    .fetch_all(conn)
    .await
}

fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// Live tasks that are in the milestone or in `left_ids`.
pub async fn tasks(
    conn: &mut SqliteConnection,
    milestone_id: &str,
    left_ids: &[String],
) -> R<Vec<ForecastTaskRow>> {
    let cond = if left_ids.is_empty() {
        "milestone_id = ?".to_string()
    } else {
        format!("(milestone_id = ? OR id IN ({}))", marks(left_ids.len()))
    };
    let sql = format!(
        "SELECT id, status, created_at, milestone_id FROM tasks WHERE {cond} AND deleted_at IS NULL"
    );
    let mut q = sqlx::query_as::<_, ForecastTaskRow>(AssertSqlSafe(sql)).bind(milestone_id);
    for id in left_ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// The created / status / milestone-move rows of the tasks, oldest first (`task.updated` rows are the bulk of the
/// log; only those that changed `milestoneId` are read).
pub async fn history(
    conn: &mut SqliteConnection,
    task_ids: &[String],
) -> R<Vec<ForecastHistoryRow>> {
    // -- dialect: sqlite (json_each, rowid)
    let sql = format!(
        "SELECT type, task_id, payload, created_at FROM activity \
         WHERE type IN ('task.created', 'task.status_changed', 'task.updated') \
         AND (type <> 'task.updated' OR EXISTS (SELECT 1 FROM json_each(payload, '$.changed') WHERE value = 'milestoneId')) \
         AND task_id IN ({}) ORDER BY created_at ASC, rowid ASC",
        marks(task_ids.len())
    );
    let mut q = sqlx::query_as::<_, ForecastHistoryRow>(AssertSqlSafe(sql));
    for id in task_ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// Ids of the milestones that have a live task that is not done.
pub async fn ids_with_open_tasks(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT DISTINCT milestone_id FROM tasks WHERE milestone_id IS NOT NULL AND deleted_at IS NULL AND status <> 'done'",
    )
    .fetch_all(conn)
    .await
}

/// Milestones of every project that have a due date, in insertion order.
pub async fn with_due_date(conn: &mut SqliteConnection) -> R<Vec<MilestonesRow>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as("SELECT * FROM milestones WHERE due_date IS NOT NULL ORDER BY rowid")
        .fetch_all(conn)
        .await
}
