//! Queries of the `handoff-feedback` service (`services/handoff-feedback.ts`).

use crate::Conn;
use crate::rows::HandoffFeedbackRow;

type R<T> = Result<T, sqlx::Error>;

/// The rating of `(task, handoff, rater)`; `user_id` `None` = the anonymous rater (`IS ?` matches NULL).
pub async fn find(
    conn: &mut Conn,
    task_id: &str,
    handoff_created_at: &str,
    user_id: Option<&str>,
) -> R<Option<HandoffFeedbackRow>> {
    crate::query_as(
        "SELECT id, task_id, project_id, handoff_created_at, kind, reason, comment, user_id, created_at, updated_at \
         FROM handoff_feedback WHERE task_id = ? AND handoff_created_at = ? AND user_id IS NOT DISTINCT FROM ?",
    )
    .bind(task_id)
    .bind(handoff_created_at)
    .bind(user_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert(conn: &mut Conn, row: &HandoffFeedbackRow) -> R<()> {
    crate::query(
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
    conn: &mut Conn,
    id: &str,
    kind: &str,
    reason: Option<&str>,
    comment: Option<&str>,
    updated_at: &str,
) -> R<()> {
    crate::query(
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
    conn: &mut Conn,
    task_id: &str,
    handoff_created_at: &str,
    user_id: Option<&str>,
) -> R<u64> {
    Ok(crate::query(
        "DELETE FROM handoff_feedback WHERE task_id = ? AND handoff_created_at = ? AND user_id IS NOT DISTINCT FROM ?",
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
    conn: &mut Conn,
    project_id: &str,
    from: &str,
    to: &str,
) -> R<Vec<(String, Option<String>)>> {
    crate::query_as(
        "SELECT f.kind, f.reason FROM handoff_feedback f JOIN tasks t ON t.id = f.task_id \
         WHERE f.project_id = ? AND t.deleted_at IS NULL AND f.updated_at >= ? AND f.updated_at <= ?",
    )
    .bind(project_id)
    .bind(from)
    .bind(to)
    .fetch_all(conn)
    .await
}
