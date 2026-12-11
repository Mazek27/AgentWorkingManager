//! STAND-IN SQL of the tasks service for services that are not ported yet. Each block names the Node function it
//! stands in for; the ticket porting that service replaces the block with its own repo function.

use crate::rows::{AppTypesRow, LabelsRow, MilestonesRow, SprintsRow, TaskTemplatesRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

// --- labels (`labels.ts` getByName / listPlain / resolveIds)

pub async fn label_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<LabelsRow>> {
    // `name` is COLLATE NOCASE in the DDL.
    sqlx::query_as("SELECT * FROM labels WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn label_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<LabelsRow>> {
    sqlx::query_as("SELECT * FROM labels WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn label_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM labels WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The task's labels `(id, name, color)`, by name (`labelsByTask`).
pub async fn labels_of_task(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(
        "SELECT l.id, l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ? \
         ORDER BY l.name, l.id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

// --- milestones (`milestones.ts` getByName / mustGet / listPlain)

pub async fn milestone_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<MilestonesRow>> {
    sqlx::query_as("SELECT * FROM milestones WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn milestone_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<MilestonesRow>> {
    sqlx::query_as("SELECT * FROM milestones WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn milestone_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM milestones WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- sprints (read directly by `resolveSprintId` in tasks.ts)

pub async fn active_sprint(conn: &mut SqliteConnection, project_id: &str) -> R<Option<SprintsRow>> {
    sqlx::query_as("SELECT * FROM sprints WHERE project_id = ? AND state = 'active'")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}

pub async fn sprint_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<SprintsRow>> {
    sqlx::query_as("SELECT * FROM sprints WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

pub async fn sprint_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<SprintsRow>> {
    sqlx::query_as("SELECT * FROM sprints WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Names of the planned / active sprints, by start date then name.
pub async fn open_sprint_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT name FROM sprints WHERE project_id = ? AND state IN ('planned', 'active') ORDER BY start_date, name",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

// --- app types (`app-types.ts` getByName / mustGet / listPlain)

pub async fn app_type_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<AppTypesRow>> {
    sqlx::query_as("SELECT * FROM app_types WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn app_type_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<AppTypesRow>> {
    sqlx::query_as("SELECT * FROM app_types WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn app_type_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM app_types WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- templates (`templates.ts` getRowByName / list)

pub async fn template_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<TaskTemplatesRow>> {
    sqlx::query_as("SELECT * FROM task_templates WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn template_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM task_templates WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Ids of the project's labels (to drop a template's deleted labels).
pub async fn label_ids(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM labels WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- custom fields (`fields.ts` liveOf, required ones only)

/// Names of the project's live required fields, in field order.
pub async fn required_field_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT name FROM custom_fields WHERE project_id = ? AND archived_at IS NULL AND required = 1 \
         ORDER BY position, created_at, id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

// --- task queries (`task-queries.ts` queryTasks rollups for one task)

/// The task key (`taskKeySql`), `None` while the project or the task has none.
pub async fn key_of(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    let k: Option<Option<String>> = sqlx::query_scalar(
        "SELECT (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number FROM tasks t WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await?;
    Ok(k.flatten())
}

/// The task's parent id when the parent is live (the effective parent).
pub async fn live_parent_of(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    let p: Option<Option<String>> = sqlx::query_scalar(
        "SELECT lp.id FROM tasks t LEFT JOIN tasks lp ON lp.id = t.parent_id AND lp.deleted_at IS NULL WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await?;
    Ok(p.flatten())
}

/// `(status, model, count)` of the task's live subtasks.
pub async fn subtask_counts(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, Option<String>, i64)>> {
    sqlx::query_as(
        "SELECT status, model, COUNT(*) FROM subtasks WHERE task_id = ? AND deleted_at IS NULL GROUP BY status, model",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// `(total, done)` of the task's acceptance criteria.
pub async fn criteria_counts(conn: &mut SqliteConnection, task_id: &str) -> R<(i64, i64)> {
    sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(done), 0) FROM task_criteria WHERE task_id = ?")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// `(total, done)` of the task's live children; archived ones count as done.
pub async fn child_counts(conn: &mut SqliteConnection, task_id: &str) -> R<(i64, i64)> {
    sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN status = 'done' OR archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) \
         FROM tasks WHERE parent_id = ? AND deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

pub async fn open_question_count(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM questions WHERE task_id = ? AND status = 'open'")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// Number of linked PRs (`prCount`).
pub async fn pr_count(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    // -- dialect: sqlite (json_valid / json_array_length)
    sqlx::query_scalar(
        "SELECT CASE WHEN json_valid(prs) THEN json_array_length(prs) ELSE 0 END FROM tasks WHERE id = ?",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// Ids of the project's trashed tasks, newest trashed first (`deletedTasksInProject` order).
pub async fn deleted_task_ids(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid breaks deleted_at ties)
    sqlx::query_scalar(
        "SELECT id FROM tasks WHERE project_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Trashed subtasks of the project's live tasks with their task's title, newest trashed first.
pub async fn deleted_subtasks(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(crate::rows::SubtasksRow, String)>> {
    use sqlx::Row;
    // -- dialect: sqlite (rowid breaks deleted_at ties)
    let rows = sqlx::query(
        "SELECT s.*, t.title AS task_title FROM subtasks s JOIN tasks t ON t.id = s.task_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND s.deleted_at IS NOT NULL \
         ORDER BY s.deleted_at DESC, s.rowid DESC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|r| Ok((sqlx::FromRow::from_row(r)?, r.try_get("task_title")?)))
        .collect()
}
