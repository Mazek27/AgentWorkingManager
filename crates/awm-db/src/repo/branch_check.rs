//! Queries of the `branch-check` service (`services/branch-check.ts`).

use crate::Conn;

/// `(github_repo, repo_url, root_path)` of a project (`BranchCheckProject`).
pub type BranchProject = (Option<String>, Option<String>, Option<String>);

pub async fn project_of(conn: &mut Conn, id: &str) -> Result<Option<BranchProject>, sqlx::Error> {
    crate::query_as("SELECT github_repo, repo_url, root_path FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}
