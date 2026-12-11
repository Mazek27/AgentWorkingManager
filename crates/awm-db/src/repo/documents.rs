//! Queries of the `documents` service (`services/documents.ts`): task documents and their kept versions.

use crate::rows::{DocumentVersionsRow, TaskDocumentsRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// STAND-IN (task_queries, AWM-728): `mustGetLiveTaskRef`; `(project_id, deleted_at)` of the task.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// STAND-IN (task_queries, AWM-728): `assertLiveSubtaskOf`; `(task_id, deleted_at)` of the subtask.
pub async fn subtask_ref(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT task_id, deleted_at FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn find(conn: &mut SqliteConnection, id: &str) -> R<Option<TaskDocumentsRow>> {
    sqlx::query_as("SELECT * FROM task_documents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The document `name` of the task (`subtask_id` `None` = task level).
pub async fn find_by_name(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: Option<&str>,
    name: &str,
) -> R<Option<TaskDocumentsRow>> {
    match subtask_id {
        None => sqlx::query_as(
            "SELECT * FROM task_documents WHERE task_id = ? AND subtask_id IS NULL AND name = ?",
        )
        .bind(task_id)
        .bind(name)
        .fetch_optional(conn)
        .await,
        Some(s) => {
            sqlx::query_as(
                "SELECT * FROM task_documents WHERE task_id = ? AND subtask_id = ? AND name = ?",
            )
            .bind(task_id)
            .bind(s)
            .bind(name)
            .fetch_optional(conn)
            .await
        }
    }
}

pub async fn insert(conn: &mut SqliteConnection, r: &TaskDocumentsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO task_documents (id, project_id, task_id, subtask_id, name, content, size, version, agent_id, \
         agent_name, user_id, user_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.name)
    .bind(&r.content)
    .bind(r.size)
    .bind(r.version)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// New content, size, version, author and `updated_at` of an existing document.
pub async fn replace_content(conn: &mut SqliteConnection, r: &TaskDocumentsRow) -> R<()> {
    sqlx::query(
        "UPDATE task_documents SET content = ?, size = ?, version = ?, agent_id = ?, agent_name = ?, user_id = ?, \
         user_name = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.content)
    .bind(r.size)
    .bind(r.version)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn insert_version(conn: &mut SqliteConnection, r: &DocumentVersionsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO document_versions (id, document_id, version, content, size, agent_id, agent_name, user_id, \
         user_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.document_id)
    .bind(r.version)
    .bind(&r.content)
    .bind(r.size)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .bind(&r.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Deletes all but the newest `keep` versions of the document.
pub async fn prune_versions(conn: &mut SqliteConnection, document_id: &str, keep: i64) -> R<()> {
    sqlx::query(
        "DELETE FROM document_versions WHERE document_id = ? AND id NOT IN \
         (SELECT id FROM document_versions WHERE document_id = ? ORDER BY version DESC LIMIT ?)",
    )
    .bind(document_id)
    .bind(document_id)
    .bind(keep)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn find_version(
    conn: &mut SqliteConnection,
    document_id: &str,
    version: i64,
) -> R<Option<DocumentVersionsRow>> {
    sqlx::query_as("SELECT * FROM document_versions WHERE document_id = ? AND version = ?")
        .bind(document_id)
        .bind(version)
        .fetch_optional(conn)
        .await
}

/// Kept older versions, newest first.
pub async fn versions(
    conn: &mut SqliteConnection,
    document_id: &str,
) -> R<Vec<DocumentVersionsRow>> {
    sqlx::query_as("SELECT * FROM document_versions WHERE document_id = ? ORDER BY version DESC")
        .bind(document_id)
        .fetch_all(conn)
        .await
}

/// Hard delete (the versions cascade).
pub async fn delete(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM task_documents WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn touch_task(conn: &mut SqliteConnection, task_id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}

const META_SELECT: &str = "SELECT d.id, d.project_id, d.task_id, d.subtask_id, d.name, '' AS content, d.size, d.version, \
     d.agent_id, d.agent_name, d.created_at, d.updated_at, d.user_id, d.user_name \
     FROM task_documents d LEFT JOIN subtasks s ON s.id = d.subtask_id";

/// Visible documents of a task (its own and its live subtasks'), without content (`content` is `''`):
/// task-level first, then by subtask id and name.
pub async fn metas(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<TaskDocumentsRow>> {
    // -- dialect: sqlite (NULL subtask ids sort first in ASC order)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{META_SELECT} WHERE d.task_id = ? AND s.deleted_at IS NULL ORDER BY d.subtask_id ASC, d.name ASC"
    )))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// [`metas`] narrowed to one subtask.
pub async fn metas_of_subtask(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: &str,
) -> R<Vec<TaskDocumentsRow>> {
    // -- dialect: sqlite (NULL subtask ids sort first in ASC order)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{META_SELECT} WHERE d.task_id = ? AND d.subtask_id = ? AND s.deleted_at IS NULL \
         ORDER BY d.subtask_id ASC, d.name ASC"
    )))
    .bind(task_id)
    .bind(subtask_id)
    .fetch_all(conn)
    .await
}
