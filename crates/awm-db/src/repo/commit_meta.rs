//! Queries of the commit-metadata store and job (`services/commit-meta.ts`, `upsertCommitMeta` / `commitMetaOf` of
//! `task-queries.ts`).

use crate::Conn;
use crate::rows::CommitMetaRow;

type R<T> = Result<T, sqlx::Error>;

/// One linked SHA of a live task (or its live subtask): `(project_id, task_id, sha, element type, github_repo,
/// repo_url)`; the type is `text` for a string.
pub type LinkedShaRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
);

pub async fn find(conn: &mut Conn, project_id: &str, sha: &str) -> R<Option<CommitMetaRow>> {
    crate::query_as("SELECT * FROM commit_meta WHERE project_id = ? AND sha = ?")
        .bind(project_id)
        .bind(sha)
        .fetch_optional(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &CommitMetaRow) -> R<()> {
    crate::query(
        "INSERT INTO commit_meta (project_id, sha, subject, author, author_login, committed_at, source, fetched_at, \
         error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.project_id)
    .bind(&r.sha)
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update(conn: &mut Conn, r: &CommitMetaRow) -> R<()> {
    crate::query(
        "UPDATE commit_meta SET subject = ?, author = ?, author_login = ?, committed_at = ?, source = ?, \
         fetched_at = ?, error = ? WHERE project_id = ? AND sha = ?",
    )
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .bind(&r.project_id)
    .bind(&r.sha)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Moves only the attempt time of a `github` row (an identical error again).
pub async fn touch_github_fetched_at(
    conn: &mut Conn,
    project_id: &str,
    sha: &str,
    at: &str,
) -> R<()> {
    crate::query(
        "UPDATE commit_meta SET fetched_at = ? WHERE project_id = ? AND sha = ? AND source = 'github'",
    )
    .bind(at)
    .bind(project_id)
    .bind(sha)
    .execute(conn)
    .await
    .map(|_| ())
}

/// [`by_heads`]: a range per head, so that the primary key (`sha` is `COLLATE "C"`) finds the rows; `~` sorts after
/// every hex digit. `OFFSET 0` keeps the planner from turning the lookups into a join that reads the whole project.
pub const BY_HEADS_SQL: &str = "SELECT c.* FROM jsonb_array_elements_text(?::jsonb) AS h(head), LATERAL ( \
     SELECT * FROM commit_meta WHERE project_id = ? AND sha >= h.head AND sha < h.head || '~' OFFSET 0) c ORDER BY c.rowid";

/// Rows of the project whose SHA starts with one of `heads_json` (a JSON array of distinct 7 character strings).
pub async fn by_heads(
    conn: &mut Conn,
    project_id: &str,
    heads_json: &str,
) -> R<Vec<CommitMetaRow>> {
    // rowid = insertion order
    crate::query_as(BY_HEADS_SQL)
        .bind(heads_json)
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The elements of the `jsonb` array `column` as `j`: the columns `value` (text) and `type` (`text` for a string).
pub(super) fn elements(column: &str) -> String {
    format!(
        "LATERAL (SELECT e #>> '{{}}' AS value, CASE jsonb_typeof(e) WHEN 'string' THEN 'text' \
         ELSE jsonb_typeof(e) END AS type FROM jsonb_array_elements({column}) e) j"
    )
}

/// SHAs linked to live, non-archived, not-done tasks (and their live subtasks).
pub async fn linked_shas(conn: &mut Conn) -> R<Vec<LinkedShaRow>> {
    let sql = format!(
        "SELECT t.project_id AS project_id, t.id AS task_id, CAST(j.value AS TEXT) AS sha, j.type AS kind, \
                p.github_repo AS github_repo, p.repo_url AS repo_url \
         FROM tasks t JOIN projects p ON p.id = t.project_id, \
           {} \
         WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done' \
         UNION ALL \
         SELECT t.project_id, t.id, CAST(j.value AS TEXT), j.type, p.github_repo, p.repo_url \
         FROM subtasks s JOIN tasks t ON t.id = s.task_id JOIN projects p ON p.id = t.project_id, \
           {} \
         WHERE s.deleted_at IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done'",
        elements("t.commits"),
        elements("s.commits")
    );
    crate::query_as(sqlx::AssertSqlSafe(sql))
        .fetch_all(conn)
        .await
}
