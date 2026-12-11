//! Queries of the `orphaned` service (`services/orphaned.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// One orphaned task: `(task_id, title, agent_name, stale_since)`.
pub type OrphanedRow = (String, String, String, String);

macro_rules! live {
    () => {
        "t.project_id = ? AND t.deleted_at IS NULL AND t.archived_at IS NULL \
         AND t.status NOT IN ('done', 'in_review') AND a.stale_at IS NOT NULL"
    };
}

/// Live (not archived, not deleted) tasks of the project held by a stale agent: the count of all of them.
pub async fn count(conn: &mut SqliteConnection, project_id: &str) -> R<i64> {
    let (n,): (i64,) = sqlx::query_as(concat!(
        "SELECT COUNT(*) FROM tasks t INNER JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!()
    ))
    .bind(project_id)
    .fetch_one(conn)
    .await?;
    Ok(n)
}

/// The first `limit` of them, longest stale first.
pub async fn list(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<OrphanedRow>> {
    sqlx::query_as(concat!(
        "SELECT t.id, t.title, a.name, a.stale_at FROM tasks t INNER JOIN agents a ON a.id = t.assigned_agent_id WHERE ",
        live!(),
        " ORDER BY a.stale_at ASC, t.id ASC LIMIT ?"
    ))
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}
