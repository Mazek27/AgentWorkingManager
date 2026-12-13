//! Queries of the `project-import` service (`services/project-import.ts`): the reads `prepare` does (titles, labels,
//! milestones, sprints, app types, custom fields of the target project) and the custom field writes the importer
//! needs while the fields service is not ported (STAND-IN, see `awm-core` `project_import/write.rs`).

use crate::rows::CustomFieldsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Titles of the project's live tasks (any status, archived included).
pub async fn live_titles(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT title FROM tasks WHERE project_id = ? AND deleted_at IS NULL")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(name, color)` of the project's labels in insertion order.
pub async fn labels(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT name, color FROM labels WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Names of the project's milestones.
pub async fn milestone_names(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM milestones WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(name, state)` of the project's sprints in insertion order.
pub async fn sprints(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT name, state FROM sprints WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(name, color)` of the project's app types in insertion order.
pub async fn app_types(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT name, color FROM app_types WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The project's custom fields (archived included), in position order (`fields.allOf`).
pub async fn fields(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE project_id = ? ORDER BY position, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// A custom field by name (the column is `COLLATE NOCASE`).
pub async fn field_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name.trim())
        .fetch_optional(conn)
        .await
}

pub async fn field_get(conn: &mut SqliteConnection, id: &str) -> R<Option<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn field_insert(conn: &mut SqliteConnection, r: &CustomFieldsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, \
         position, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.r#type)
    .bind(&r.options)
    .bind(r.on_card)
    .bind(r.in_list)
    .bind(r.filterable)
    .bind(r.required)
    .bind(r.position)
    .bind(&r.archived_at)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await?;
    Ok(())
}

/// Sets `archived_at` (the importer archives a field once its values are written).
pub async fn field_archive(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE custom_fields SET archived_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Live tasks holding a value of the field.
pub async fn field_live_value_count(conn: &mut SqliteConnection, field_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT count(*) FROM task_field_values v JOIN tasks t ON t.id = v.task_id \
         WHERE v.field_id = ? AND t.deleted_at IS NULL",
    )
    .bind(field_id)
    .fetch_one(conn)
    .await
}
