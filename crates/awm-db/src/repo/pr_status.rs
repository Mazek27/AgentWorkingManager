//! Queries of the `pr-status` service (`services/pr-status.ts`) and the PR readers of the task detail.

use crate::Conn;
use crate::rows::PrStatusesRow;

type R<T> = Result<T, sqlx::Error>;

/// A task linking a PR: `(id, project_id, status, archived_at, prs)`.
pub type LinkingTask = (String, String, String, Option<String>, String);
/// A PR URL of a live task with its stored state: `(url, state, fetched_at, etag)`.
pub type DueRow = (String, Option<String>, Option<String>, Option<String>);
/// A live `task_pr_sources` row of the task: `(url, source, matched_key, matched_in, linked_at)`.
pub type SourceRow = (String, String, Option<String>, Option<String>, String);

pub async fn find(conn: &mut Conn, url: &str) -> R<Option<PrStatusesRow>> {
    crate::query_as("SELECT * FROM pr_statuses WHERE url = ?")
        .bind(url)
        .fetch_optional(conn)
        .await
}

/// The rows of `urls` that have one, in `urls` order (`prStatusesOf`).
pub async fn find_in_order(conn: &mut Conn, urls: &[String]) -> R<Vec<PrStatusesRow>> {
    let mut out = Vec::new();
    for u in urls {
        if let Some(r) = find(conn, u).await? {
            out.push(r);
        }
    }
    Ok(out)
}

/// A first fetch that failed: the row is `open` / `none` with the error and never checked.
pub async fn insert_error(
    conn: &mut Conn,
    url: &str,
    repo: &str,
    number: i64,
    error: &str,
    fetched_at: &str,
) -> R<()> {
    crate::query(
        "INSERT INTO pr_statuses (url, repo, number, state, checks, error, fetched_at) \
         VALUES (?, ?, ?, 'open', 'none', ?, ?)",
    )
    .bind(url)
    .bind(repo)
    .bind(number)
    .bind(error)
    .bind(fetched_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update_error(conn: &mut Conn, url: &str, error: &str, fetched_at: &str) -> R<()> {
    crate::query("UPDATE pr_statuses SET error = ?, fetched_at = ? WHERE url = ?")
        .bind(error)
        .bind(fetched_at)
        .bind(url)
        .execute(conn)
        .await
        .map(|_| ())
}

/// A 304: the error is cleared, `checks` only changes when given.
pub async fn touch_not_modified(
    conn: &mut Conn,
    url: &str,
    checks: Option<&str>,
    at: &str,
) -> R<()> {
    crate::query(
        "UPDATE pr_statuses SET checks = COALESCE(?, checks), error = NULL, fetched_at = ?, checked_at = ? \
         WHERE url = ?",
    )
    .bind(checks)
    .bind(at)
    .bind(at)
    .bind(url)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The values of a fetched PR (`error` is cleared, `fetched_at` = `checked_at` = `at`).
pub struct PrValues<'a> {
    pub url: &'a str,
    pub repo: &'a str,
    pub number: i64,
    pub title: &'a str,
    pub state: &'a str,
    pub checks: &'a str,
    pub head_sha: &'a str,
    pub merged_at: Option<&'a str>,
    pub etag: Option<&'a str>,
    pub at: &'a str,
}

pub async fn upsert(conn: &mut Conn, v: &PrValues<'_>) -> R<()> {
    crate::query(
        "INSERT INTO pr_statuses (url, repo, number, title, state, checks, head_sha, merged_at, etag, error, \
         fetched_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) \
         ON CONFLICT(url) DO UPDATE SET repo = excluded.repo, number = excluded.number, title = excluded.title, \
         state = excluded.state, checks = excluded.checks, head_sha = excluded.head_sha, \
         merged_at = excluded.merged_at, etag = excluded.etag, error = NULL, fetched_at = excluded.fetched_at, \
         checked_at = excluded.checked_at",
    )
    .bind(v.url)
    .bind(v.repo)
    .bind(v.number)
    .bind(v.title)
    .bind(v.state)
    .bind(v.checks)
    .bind(v.head_sha)
    .bind(v.merged_at)
    .bind(v.etag)
    .bind(v.at)
    .bind(v.at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Live tasks linking `url` (archived ones too: they get the activity, never a move).
pub async fn tasks_linking(conn: &mut Conn, url: &str) -> R<Vec<LinkingTask>> {
    // -- dialect: sqlite (json_each, json_valid)
    crate::query_as(
        "SELECT t.id, t.project_id, t.status, t.archived_at, t.prs::text \
         FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j \
         WHERE t.deleted_at IS NULL AND j.value = ? GROUP BY t.id",
    )
    .bind(url)
    .fetch_all(conn)
    .await
}

/// True when one of the linked PRs `prs` (a JSON array of URLs) is still open or draft, by the cached rows.
pub async fn has_open_pr(conn: &mut Conn, prs: &str) -> R<bool> {
    // -- dialect: sqlite (json_each)
    let n: i64 = crate::query_scalar(
        "SELECT COUNT(*) FROM json_each(?) j JOIN pr_statuses ps ON ps.url = j.value \
         WHERE ps.state IN ('open', 'draft')",
    )
    .bind(prs)
    .fetch_one(conn)
    .await?;
    Ok(n > 0)
}

/// Deletes the rows no live task links any more.
pub async fn gc(conn: &mut Conn) -> R<()> {
    // -- dialect: sqlite (json_each, json_valid)
    crate::query(
        "DELETE FROM pr_statuses WHERE url NOT IN (\
         SELECT j.value FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j \
         WHERE t.deleted_at IS NULL)",
    )
    .execute(conn)
    .await
    .map(|_| ())
}

/// The PR URLs (strings only) of live, non-archived, not-done tasks with the stored state of their row.
pub async fn due_rows(conn: &mut Conn) -> R<Vec<DueRow>> {
    let lite = "SELECT DISTINCT j.value AS url, ps.state AS state, ps.fetched_at AS fetched_at, ps.etag AS etag \
         FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j \
         LEFT JOIN pr_statuses ps ON ps.url = j.value \
         WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done' AND j.type = 'text'";
    let sql = if conn.is_pg() {
        lite.replace(
            "json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j",
            &super::commit_meta::pg_elements("t.prs"),
        )
    } else {
        lite.to_string()
    };
    crate::query_as(sqlx::AssertSqlSafe(sql))
        .fetch_all(conn)
        .await
}

/// The link sources of the task not removed (`prSourcesOf`; the caller orders them by `prs`).
pub async fn sources_of(conn: &mut Conn, task_id: &str) -> R<Vec<SourceRow>> {
    crate::query_as(
        "SELECT url, source, matched_key, matched_in, linked_at FROM task_pr_sources \
         WHERE task_id = ? AND removed_at IS NULL",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}
