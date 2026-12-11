//! Queries of the `handoff-feedback` service (`services/handoff-feedback.ts`).

use crate::rows::HandoffFeedbackRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

// STAND-IN (AWM-727): `rawSummaryOf` of task-queries; the tasks repo owns it later.
/// The task's stored summary column (raw JSON text); outer `None` for an unknown task.
pub async fn raw_summary(conn: &mut SqliteConnection, task_id: &str) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT summary FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

// STAND-IN (AWM-727): `mustGetLiveTaskRef` of task-queries. `(project_id, deleted_at)`.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// The rating of `(task, handoff, rater)`; `user_id` `None` = the anonymous rater (`IS ?` matches NULL).
pub async fn find(
    conn: &mut SqliteConnection,
    task_id: &str,
    handoff_created_at: &str,
    user_id: Option<&str>,
) -> R<Option<HandoffFeedbackRow>> {
    sqlx::query_as(
        "SELECT id, task_id, project_id, handoff_created_at, kind, reason, comment, user_id, created_at, updated_at \
         FROM handoff_feedback WHERE task_id = ? AND handoff_created_at = ? AND user_id IS ?",
    )
    .bind(task_id)
    .bind(handoff_created_at)
    .bind(user_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert(conn: &mut SqliteConnection, row: &HandoffFeedbackRow) -> R<()> {
    sqlx::query(
        "INSERT INTO handoff_feedback (id, task_id, project_id, handoff_created_at, kind, reason, comment, user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.task_id)
    .bind(&row.project_id)
    .bind(&row.handoff_created_at)
    .bind(&row.kind)
    .bind(&row.reason)
    .bind(&row.comment)
    .bind(&row.user_id)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn update(
    conn: &mut SqliteConnection,
    id: &str,
    kind: &str,
    reason: Option<&str>,
    comment: Option<&str>,
    updated_at: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE handoff_feedback SET kind = ?, reason = ?, comment = ?, updated_at = ? WHERE id = ?",
    )
    .bind(kind)
    .bind(reason)
    .bind(comment)
    .bind(updated_at)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

/// Deletes the rater's rating of the handoff; returns the number of rows removed.
pub async fn delete(
    conn: &mut SqliteConnection,
    task_id: &str,
    handoff_created_at: &str,
    user_id: Option<&str>,
) -> R<u64> {
    Ok(sqlx::query(
        "DELETE FROM handoff_feedback WHERE task_id = ? AND handoff_created_at = ? AND user_id IS ?",
    )
    .bind(task_id)
    .bind(handoff_created_at)
    .bind(user_id)
    .execute(conn)
    .await?
    .rows_affected())
}

/// `(kind, reason)` of the ratings updated in `[from, to]` on live tasks of the project.
pub async fn stats_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    from: &str,
    to: &str,
) -> R<Vec<(String, Option<String>)>> {
    sqlx::query_as(
        "SELECT f.kind, f.reason FROM handoff_feedback f JOIN tasks t ON t.id = f.task_id \
         WHERE f.project_id = ? AND t.deleted_at IS NULL AND f.updated_at >= ? AND f.updated_at <= ?",
    )
    .bind(project_id)
    .bind(from)
    .bind(to)
    .fetch_all(conn)
    .await
}
