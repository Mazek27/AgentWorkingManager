//! Queries of the `pr-key-sync` service (`services/pr-key-sync.ts`).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// True when a `task_pr_sources` row says the PR was unlinked from the task by hand.
pub async fn was_unlinked(conn: &mut SqliteConnection, task_id: &str, url: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM task_pr_sources WHERE task_id = ? AND url = ? AND removed_at IS NOT NULL",
    )
    .bind(task_id)
    .bind(url)
    .fetch_one(conn)
    .await?;
    Ok(n > 0)
}

/// The stored validator of the project's PR list (`projects.pr_sync_etag`); None for no row or no ETag.
pub async fn etag_of(conn: &mut SqliteConnection, project_id: &str) -> R<Option<String>> {
    let r: Option<Option<String>> =
        sqlx::query_scalar("SELECT pr_sync_etag FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(conn)
            .await?;
    Ok(r.flatten())
}

pub async fn set_etag(conn: &mut SqliteConnection, project_id: &str, etag: Option<&str>) -> R<()> {
    sqlx::query("UPDATE projects SET pr_sync_etag = ? WHERE id = ?")
        .bind(etag)
        .bind(project_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `(id, github_repo, repo_url)` of the projects with `pr_key_match` on, in table order.
pub async fn key_match_projects(
    conn: &mut SqliteConnection,
) -> R<Vec<(String, Option<String>, Option<String>)>> {
    // -- dialect: sqlite (rowid: the table order Node's unordered select returns)
    sqlx::query_as(
        "SELECT id, github_repo, repo_url FROM projects WHERE pr_key_match = 1 ORDER BY rowid",
    )
    .fetch_all(conn)
    .await
}
