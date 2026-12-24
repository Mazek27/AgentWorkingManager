//! Queries of the `templates` service (`services/templates.ts`): `task_templates` rows (+ STAND-IN reads of labels and
//! app types, which are not ported yet).

use crate::Conn;
use crate::rows::{AppTypesRow, LabelsRow, TaskTemplatesRow};

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<TaskTemplatesRow>> {
    crate::query_as("SELECT * FROM task_templates WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Case-insensitive (the `name` column is COLLATE NOCASE); the caller trims.
pub async fn get_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<TaskTemplatesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    crate::query_as("SELECT * FROM task_templates WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

/// The project's templates ordered by name.
pub async fn list(conn: &mut Conn, project_id: &str) -> R<Vec<TaskTemplatesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE ordering)
    crate::query_as("SELECT * FROM task_templates WHERE project_id = ? ORDER BY lower(name)")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &TaskTemplatesRow) -> R<()> {
    crate::query(
        "INSERT INTO task_templates (id, project_id, name, description, created_at, updated_at, label_ids, \
         task_description, criteria, priority, estimate, steps, params, verification, app_type_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.description)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.label_ids)
    .bind(&r.task_description)
    .bind(&r.criteria)
    .bind(&r.priority)
    .bind(&r.estimate)
    .bind(&r.steps)
    .bind(&r.params)
    .bind(&r.verification)
    .bind(&r.app_type_id)
    .execute(conn)
    .await?;
    Ok(())
}

/// Writes every mutable column of the row (the service diffed the fields already).
pub async fn update(conn: &mut Conn, r: &TaskTemplatesRow) -> R<()> {
    crate::query(
        "UPDATE task_templates SET name = ?, description = ?, updated_at = ?, label_ids = ?::jsonb, task_description = ?, \
         criteria = ?::jsonb, priority = ?, estimate = ?, steps = ?::jsonb, params = ?::jsonb, verification = ?::jsonb, app_type_id = ? \
         WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.description)
    .bind(&r.updated_at)
    .bind(&r.label_ids)
    .bind(&r.task_description)
    .bind(&r.criteria)
    .bind(&r.priority)
    .bind(&r.estimate)
    .bind(&r.steps)
    .bind(&r.params)
    .bind(&r.verification)
    .bind(&r.app_type_id)
    .bind(&r.id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    crate::query("DELETE FROM task_templates WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

// --- STAND-IN (labels, `labels.ts` getByName / listPlain): replace with the labels repo when it is ported

/// `(id, name)` of the project's labels.
pub async fn label_names_by_id(conn: &mut Conn, project_id: &str) -> R<Vec<(String, String)>> {
    crate::query_as("SELECT id, name FROM labels WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn label_by_name(conn: &mut Conn, project_id: &str, name: &str) -> R<Option<LabelsRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    crate::query_as(
        "SELECT * FROM labels WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn label_names(conn: &mut Conn, project_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT name FROM labels WHERE project_id = ? ORDER BY lower(name), id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

// --- STAND-IN (app types, `app-types.ts` getByName / listPlain / get): replace with the app_types repo when ported

pub async fn app_type_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<AppTypesRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    crate::query_as(
        "SELECT * FROM app_types WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn app_type_name(conn: &mut Conn, id: &str) -> R<Option<String>> {
    crate::query_scalar("SELECT name FROM app_types WHERE id = ?")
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
