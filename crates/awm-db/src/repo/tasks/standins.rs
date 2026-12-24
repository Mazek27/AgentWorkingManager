//! STAND-IN SQL of the tasks service for services that are not ported yet. Each block names the Node function it
//! stands in for; the ticket porting that service replaces the block with its own repo function.

use crate::Conn;
use crate::rows::{AppTypesRow, LabelsRow, MilestonesRow, SprintsRow, TaskTemplatesRow};

type R<T> = Result<T, sqlx::Error>;

// --- labels (`labels.ts` getByName / listPlain / resolveIds)

pub async fn label_by_name(conn: &mut Conn, project_id: &str, name: &str) -> R<Option<LabelsRow>> {
    // `name` is COLLATE NOCASE in the DDL.
    crate::query_as(
        "SELECT * FROM labels WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn label_by_id(conn: &mut Conn, id: &str) -> R<Option<LabelsRow>> {
    crate::query_as("SELECT * FROM labels WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn label_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT name FROM labels WHERE project_id = ? ORDER BY lower(name), id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The task's labels `(id, name, color)`, by name (`labelsByTask`).
pub async fn labels_of_task(conn: &mut Conn, task_id: &str) -> R<Vec<(String, String, String)>> {
    crate::query_as(
        "SELECT l.id, l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ? \
         ORDER BY lower(l.name), l.id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

// --- milestones (`milestones.ts` getByName / mustGet / listPlain)

pub async fn milestone_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<MilestonesRow>> {
    crate::query_as(
        "SELECT * FROM milestones WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn milestone_by_id(conn: &mut Conn, id: &str) -> R<Option<MilestonesRow>> {
    crate::query_as("SELECT * FROM milestones WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn milestone_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT name FROM milestones WHERE project_id = ? ORDER BY lower(name)")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- sprints (read directly by `resolveSprintId` in tasks.ts)

pub async fn active_sprint(conn: &mut Conn, project_id: &str) -> R<Option<SprintsRow>> {
    crate::query_as("SELECT * FROM sprints WHERE project_id = ? AND state = 'active'")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}

pub async fn sprint_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<SprintsRow>> {
    crate::query_as(
        "SELECT * FROM sprints WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name)
    .fetch_optional(conn)
    .await
}

pub async fn sprint_by_id(conn: &mut Conn, id: &str) -> R<Option<SprintsRow>> {
    crate::query_as("SELECT * FROM sprints WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Names of the planned / active sprints, by start date then name.
pub async fn open_sprint_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT name FROM sprints WHERE project_id = ? AND state IN ('planned', 'active') ORDER BY start_date, lower(name)",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

// --- app types (`app-types.ts` getByName / mustGet / listPlain)

pub async fn app_type_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<AppTypesRow>> {
    crate::query_as(
        "SELECT * FROM app_types WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn app_type_by_id(conn: &mut Conn, id: &str) -> R<Option<AppTypesRow>> {
    crate::query_as("SELECT * FROM app_types WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn app_type_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT name FROM app_types WHERE project_id = ? ORDER BY lower(name), id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- templates (`templates.ts` getRowByName / list)

pub async fn template_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<TaskTemplatesRow>> {
    crate::query_as("SELECT * FROM task_templates WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn template_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT name FROM task_templates WHERE project_id = ? ORDER BY lower(name)")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Ids of the project's labels (to drop a template's deleted labels).
pub async fn label_ids(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT id FROM labels WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- custom fields (`fields.ts` liveOf, required ones only)

/// Names of the project's live required fields, in field order.
pub async fn required_field_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT name FROM custom_fields WHERE project_id = ? AND archived_at IS NULL AND required = TRUE \
         ORDER BY position, created_at, id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Ids of the project's trashed tasks, newest trashed first (`deletedTasksInProject` order).
pub async fn deleted_task_ids(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    // -- dialect: sqlite (rowid breaks deleted_at ties)
    crate::query_scalar(
        "SELECT id FROM tasks WHERE project_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Trashed subtasks of the project's live tasks with their task's title, newest trashed first.
pub async fn deleted_subtasks(
    conn: &mut Conn,
    project_id: &str,
) -> R<Vec<(crate::rows::SubtasksRow, String)>> {
    // -- dialect: sqlite (rowid breaks deleted_at ties)
    let rows = crate::query(
        "SELECT s.*, t.title AS task_title FROM subtasks s JOIN tasks t ON t.id = s.task_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND s.deleted_at IS NOT NULL \
         ORDER BY s.deleted_at DESC, s.rowid DESC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|r| {
            Ok((
                r.read::<crate::rows::SubtasksRow>()?,
                r.try_get("task_title")?,
            ))
        })
        .collect()
}
