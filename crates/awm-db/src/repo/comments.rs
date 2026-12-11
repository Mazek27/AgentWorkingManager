//! Queries of the `comments` service (`services/comments.ts`).

use crate::rows::TaskCommentsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// `(project_id, title, deleted_at)` of a task (`mustGetLiveTaskRef` + the title).
pub async fn task_ref(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, title, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn find(conn: &mut SqliteConnection, id: &str) -> R<Option<TaskCommentsRow>> {
    sqlx::query_as("SELECT * FROM task_comments WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// A new comment; returns the stored row.
pub async fn insert(conn: &mut SqliteConnection, r: &TaskCommentsRow) -> R<TaskCommentsRow> {
    sqlx::query_as(
        "INSERT INTO task_comments (id, task_id, body, agent_id, agent_name, user_id, user_name, created_at, edited_at, \
         deleted_at, parent_comment_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
    .bind(&r.id)
    .bind(&r.task_id)
    .bind(&r.body)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .bind(&r.created_at)
    .bind(&r.edited_at)
    .bind(&r.deleted_at)
    .bind(&r.parent_comment_id)
    .fetch_one(conn)
    .await
}

/// `(created_at, rowid)` of a comment of the task: the `beforeId` cursor.
pub async fn cursor(
    conn: &mut SqliteConnection,
    task_id: &str,
    id: &str,
) -> R<Option<(String, i64)>> {
    // -- dialect: sqlite (rowid breaks ties between comments written in the same millisecond)
    sqlx::query_as("SELECT created_at, rowid FROM task_comments WHERE id = ? AND task_id = ?")
        .bind(id)
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// Comments of a task, newest first. `live_only` drops deleted ones; `before` = the cursor (exclusive).
pub async fn page(
    conn: &mut SqliteConnection,
    task_id: &str,
    live_only: bool,
    before: Option<&(String, i64)>,
    limit: i64,
) -> R<Vec<TaskCommentsRow>> {
    // -- dialect: sqlite (rowid)
    const HEAD: &str = "SELECT * FROM task_comments WHERE task_id = ?";
    const LIVE: &str = " AND deleted_at IS NULL";
    const BEFORE: &str = " AND (created_at < ? OR (created_at = ? AND rowid < ?))";
    const TAIL: &str = " ORDER BY created_at DESC, rowid DESC LIMIT ?";
    let sql = format!(
        "{HEAD}{}{}{TAIL}",
        if live_only { LIVE } else { "" },
        if before.is_some() { BEFORE } else { "" }
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql)).bind(task_id);
    if let Some((created_at, rowid)) = before {
        q = q.bind(created_at).bind(created_at).bind(rowid);
    }
    q.bind(limit).fetch_all(conn).await
}

/// Number of not-deleted comments of the task.
pub async fn total(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT count(*) FROM task_comments WHERE task_id = ? AND deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// `(comment_id, kind, target_id, target_name)` of the comments' mentions, in insertion order.
pub async fn mentions_of(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> R<Vec<(String, String, String, String)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // -- dialect: sqlite (rowid)
    let marks = vec!["?"; ids.len()].join(", ");
    let sql = format!(
        "SELECT comment_id, target_kind, target_id, target_name FROM comment_mentions \
         WHERE comment_id IN ({marks}) ORDER BY rowid ASC"
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// Stores one mention (a repeated `(comment, kind, target)` is ignored).
pub async fn insert_mention(
    conn: &mut SqliteConnection,
    comment_id: &str,
    kind: &str,
    target_id: &str,
    target_name: &str,
    task_id: &str,
    created_at: &str,
) -> R<()> {
    // -- dialect: sqlite (INSERT OR IGNORE)
    sqlx::query(
        "INSERT OR IGNORE INTO comment_mentions (comment_id, target_kind, target_id, target_name, task_id, created_at) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(comment_id)
    .bind(kind)
    .bind(target_id)
    .bind(target_name)
    .bind(task_id)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// The new body of an edited comment; returns the stored row.
pub async fn set_body(
    conn: &mut SqliteConnection,
    id: &str,
    body: &str,
    edited_at: &str,
) -> R<TaskCommentsRow> {
    sqlx::query_as("UPDATE task_comments SET body = ?, edited_at = ? WHERE id = ? RETURNING *")
        .bind(body)
        .bind(edited_at)
        .bind(id)
        .fetch_one(conn)
        .await
}

/// Soft delete (`body` '', `deleted_at`); returns the stored row.
pub async fn soft_delete(
    conn: &mut SqliteConnection,
    id: &str,
    deleted_at: &str,
) -> R<TaskCommentsRow> {
    sqlx::query_as("UPDATE task_comments SET body = '', deleted_at = ? WHERE id = ? RETURNING *")
        .bind(deleted_at)
        .bind(id)
        .fetch_one(conn)
        .await
}

/// Active users `(id, name)`, in insertion order.
pub async fn active_users(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as("SELECT id, name FROM users WHERE deactivated_at IS NULL ORDER BY rowid")
        .fetch_all(conn)
        .await
}

/// The project's agents that were not removed, `(id, name)`, in insertion order.
pub async fn live_agents(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as(
        "SELECT id, name FROM agents WHERE project_id = ? AND removed_at IS NULL ORDER BY rowid",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn project_exists(conn: &mut SqliteConnection, id: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM projects WHERE id = ?")
        .bind(id)
        .fetch_one(conn)
        .await?;
    Ok(n > 0)
}

/// Active users `(id, name, role)` by name, case-insensitively.
pub async fn mentionable_users(conn: &mut SqliteConnection) -> R<Vec<(String, String, String)>> {
    sqlx::query_as(
        "SELECT id, name, role FROM users WHERE deactivated_at IS NULL ORDER BY lower(name) ASC",
    )
    .fetch_all(conn)
    .await
}

/// The project's agents `(id, name, role, stale_at)`: live ones first, then by name.
pub async fn mentionable_agents(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, Option<String>, Option<String>)>> {
    sqlx::query_as(
        "SELECT id, name, role, stale_at FROM agents WHERE project_id = ? AND removed_at IS NULL \
         ORDER BY stale_at IS NOT NULL, lower(name) ASC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}
