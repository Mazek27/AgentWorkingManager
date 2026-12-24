//! Queries of the `labels` service (`services/labels.ts`).

use crate::Conn;
use crate::rows::LabelsRow;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<LabelsRow>> {
    crate::query_as("SELECT * FROM labels WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `name` is COLLATE NOCASE in the DDL, so the comparison is case-insensitive; `name` is trimmed like Node.
pub async fn get_by_name(conn: &mut Conn, project_id: &str, name: &str) -> R<Option<LabelsRow>> {
    crate::query_as(
        "SELECT * FROM labels WHERE project_id = ? AND lower(name) = lower(? COLLATE \"C\")",
    )
    .bind(project_id)
    .bind(name.trim())
    .fetch_optional(conn)
    .await
}

pub async fn list_plain(conn: &mut Conn, project_id: &str) -> R<Vec<LabelsRow>> {
    crate::query_as("SELECT * FROM labels WHERE project_id = ? ORDER BY lower(name), id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(label id, live tasks carrying it)`; live = not deleted, archived included.
pub async fn counts(conn: &mut Conn, project_id: &str) -> R<Vec<(String, i64)>> {
    crate::query_as(
        "SELECT tl.label_id, COUNT(*) FROM task_labels tl JOIN tasks t ON t.id = tl.task_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL GROUP BY tl.label_id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn live_task_count(conn: &mut Conn, label_id: &str) -> R<i64> {
    crate::query_scalar(
        "SELECT COUNT(*) FROM task_labels tl JOIN tasks t ON t.id = tl.task_id \
         WHERE tl.label_id = ? AND t.deleted_at IS NULL",
    )
    .bind(label_id)
    .fetch_one(conn)
    .await
}

/// Every task (deleted ones too) carrying the label.
pub async fn task_ids(conn: &mut Conn, label_id: &str) -> R<Vec<String>> {
    crate::query_scalar("SELECT task_id FROM task_labels WHERE label_id = ?")
        .bind(label_id)
        .fetch_all(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &LabelsRow) -> R<()> {
    crate::query(
        "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.name)
    .bind(&r.color)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update(conn: &mut Conn, id: &str, name: &str, color: &str, updated_at: &str) -> R<()> {
    crate::query("UPDATE labels SET name = ?, color = ?, updated_at = ? WHERE id = ?")
        .bind(name)
        .bind(color)
        .bind(updated_at)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// ON DELETE CASCADE removes the `task_labels` rows in the same statement.
pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    crate::query("DELETE FROM labels WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}
