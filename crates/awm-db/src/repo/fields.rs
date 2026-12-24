//! Queries of the `fields` service (`services/fields.ts`): custom field definitions and the value rows the service
//! rewrites (option removal, delete). Task values themselves live in `repo::task_fields`.

use crate::Conn;
use crate::rows::{CustomFieldsRow, TaskFieldValuesRow};

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<CustomFieldsRow>> {
    crate::query_as("SELECT * FROM custom_fields WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Case-insensitive (the column is COLLATE NOCASE); `name` is already trimmed.
pub async fn get_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> R<Option<CustomFieldsRow>> {
    // -- dialect: sqlite (COLLATE NOCASE column)
    crate::query_as(
        "SELECT * FROM custom_fields WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name)
    .fetch_optional(conn)
    .await
}

/// Every field of the project (archived included) in position order.
pub async fn list(conn: &mut Conn, project_id: &str) -> R<Vec<CustomFieldsRow>> {
    crate::query_as("SELECT * FROM custom_fields WHERE project_id = ? ORDER BY position, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &CustomFieldsRow) -> R<()> {
    crate::query(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, archived_at, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    .await
    .map(|_| ())
}

/// Writes the editable columns of `r` (the caller merged its patch into the row it read in the same transaction).
pub async fn update(conn: &mut Conn, r: &CustomFieldsRow) -> R<()> {
    crate::query(
        "UPDATE custom_fields SET name = ?, options = ?::jsonb, on_card = ?, in_list = ?, filterable = ?, required = ?, archived_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.options)
    .bind(r.on_card)
    .bind(r.in_list)
    .bind(r.filterable)
    .bind(r.required)
    .bind(&r.archived_at)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_position(conn: &mut Conn, id: &str, position: i64, ts: &str) -> R<()> {
    crate::query("UPDATE custom_fields SET position = ?, updated_at = ? WHERE id = ?")
        .bind(position)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// ON DELETE CASCADE removes the field's `task_field_values` rows in the same statement.
pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    crate::query("DELETE FROM custom_fields WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `(field_id, value_text, value_json)` of every value of a project field on a live task.
pub async fn live_values(
    conn: &mut Conn,
    project_id: &str,
) -> R<Vec<(String, Option<String>, Option<String>)>> {
    crate::query_as(
        "SELECT v.field_id, v.value_text, v.value_json::text FROM task_field_values v \
         JOIN tasks ON tasks.id = v.task_id JOIN custom_fields f ON f.id = v.field_id \
         WHERE f.project_id = ? AND tasks.deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// Ids of the live tasks holding a value of the field.
pub async fn live_value_task_ids(conn: &mut Conn, field_id: &str) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT v.task_id FROM task_field_values v JOIN tasks ON tasks.id = v.task_id \
         WHERE v.field_id = ? AND tasks.deleted_at IS NULL",
    )
    .bind(field_id)
    .fetch_all(conn)
    .await
}

/// Every value row of the field (deleted tasks included).
pub async fn values_of(conn: &mut Conn, field_id: &str) -> R<Vec<TaskFieldValuesRow>> {
    crate::query_as("SELECT * FROM task_field_values WHERE field_id = ?")
        .bind(field_id)
        .fetch_all(conn)
        .await
}

/// All value rows of the field, deleted tasks included.
pub async fn value_count(conn: &mut Conn, field_id: &str) -> R<i64> {
    crate::query_scalar("SELECT count(*) FROM task_field_values WHERE field_id = ?")
        .bind(field_id)
        .fetch_one(conn)
        .await
}

pub async fn delete_value(conn: &mut Conn, task_id: &str, field_id: &str) -> R<()> {
    crate::query("DELETE FROM task_field_values WHERE task_id = ? AND field_id = ?")
        .bind(task_id)
        .bind(field_id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_value_json(
    conn: &mut Conn,
    task_id: &str,
    field_id: &str,
    json: &str,
    ts: &str,
) -> R<()> {
    crate::query(
        "UPDATE task_field_values SET value_json = ?::jsonb, updated_at = ? WHERE task_id = ? AND field_id = ?",
    )
    .bind(json)
    .bind(ts)
    .bind(task_id)
    .bind(field_id)
    .execute(conn)
    .await
    .map(|_| ())
}
