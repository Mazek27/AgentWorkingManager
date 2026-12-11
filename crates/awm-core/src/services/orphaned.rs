//! Port of `packages/server/src/services/orphaned.ts`: live (not archived, not deleted) tasks of a project held by a
//! stale agent, longest stale first. A done task or one in review is never orphaned (CONTRACT "Review gate"). Shared by
//! the project digest and the board review.

use crate::errors::AwmError;
use awm_db::repo::orphaned as repo;
use awm_db::sqlx::SqliteConnection;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrphanedTask {
    pub task_id: String,
    pub title: String,
    pub agent_name: String,
    pub stale_since: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrphanedTasks {
    /// All of them.
    pub total: i64,
    /// At most `limit`.
    pub items: Vec<OrphanedTask>,
}

/// Works on a pool connection or inside a transaction (`tx.conn()`).
pub async fn orphaned_tasks(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> Result<OrphanedTasks, AwmError> {
    let total = repo::count(conn, project_id).await?;
    let items = repo::list(conn, project_id, limit)
        .await?
        .into_iter()
        .map(|(task_id, title, agent_name, stale_since)| OrphanedTask {
            task_id,
            title,
            agent_name,
            stale_since,
        })
        .collect();
    Ok(OrphanedTasks { total, items })
}

#[cfg(test)]
mod tests;
