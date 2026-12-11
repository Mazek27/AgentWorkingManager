//! Queries of the activity log (`services/activity.ts`). The worked example of the porting recipe.

use crate::rows::ActivityRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Which rows a listing covers.
#[derive(Debug, Clone, Copy)]
pub enum Scope<'a> {
    Task(&'a str),
    Project(&'a str),
}

/// Position of a row in the newest-first order: `(created_at, rowid)`; `rowid` breaks ties of one millisecond.
pub type Cursor = (String, i64);

pub async fn insert(conn: &mut SqliteConnection, row: &ActivityRow) -> R<()> {
    sqlx::query(
        "INSERT INTO activity (id, project_id, task_id, subtask_id, agent_id, agent_name, user_id, user_name, type, payload, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.project_id)
    .bind(&row.task_id)
    .bind(&row.subtask_id)
    .bind(&row.agent_id)
    .bind(&row.agent_name)
    .bind(&row.user_id)
    .bind(&row.user_name)
    .bind(&row.r#type)
    .bind(&row.payload)
    .bind(&row.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Cursor of activity `id` when it lies within `scope` (the `before` parameter of a listing).
pub async fn cursor_of(
    conn: &mut SqliteConnection,
    scope: Scope<'_>,
    id: &str,
) -> R<Option<Cursor>> {
    // -- dialect: sqlite (rowid; PostgreSQL gets a sequence column)
    let (sql, scope_id) = match scope {
        Scope::Task(s) => (
            "SELECT created_at, rowid FROM activity WHERE task_id = ? AND id = ?",
            s,
        ),
        Scope::Project(s) => (
            "SELECT created_at, rowid FROM activity WHERE project_id = ? AND id = ?",
            s,
        ),
    };
    sqlx::query_as(sql)
        .bind(scope_id)
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The scope's rows, newest first; with `before`, only rows strictly older than that cursor.
pub async fn list(
    conn: &mut SqliteConnection,
    scope: Scope<'_>,
    limit: i64,
    before: Option<&Cursor>,
) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (rowid)
    let (sql, scope_id) = match (scope, before.is_some()) {
        (Scope::Task(s), false) => (
            "SELECT * FROM activity WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            s,
        ),
        (Scope::Project(s), false) => (
            "SELECT * FROM activity WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            s,
        ),
        (Scope::Task(s), true) => (
            "SELECT * FROM activity WHERE task_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?)) \
             ORDER BY created_at DESC, rowid DESC LIMIT ?",
            s,
        ),
        (Scope::Project(s), true) => (
            "SELECT * FROM activity WHERE project_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?)) \
             ORDER BY created_at DESC, rowid DESC LIMIT ?",
            s,
        ),
    };
    let q = sqlx::query_as::<_, ActivityRow>(sql).bind(scope_id);
    let q = match before {
        Some((at, rowid)) => q.bind(at).bind(at).bind(*rowid),
        None => q,
    };
    q.bind(limit).fetch_all(conn).await
}

/// Name of agent `id`, `None` when the agent is gone.
pub async fn agent_name(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn task_title(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT title FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn subtask_title(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT title FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn project_ids(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT id FROM projects")
        .fetch_all(conn)
        .await
}
