//! Queries of the note versions (`services/note-versions.ts`): previous texts of task / subtask notes.

use crate::rows::NoteVersionsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

pub async fn agent_name(conn: &mut SqliteConnection, agent_id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM agents WHERE id = ?")
        .bind(agent_id)
        .fetch_optional(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, row: &NoteVersionsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO note_versions (id, task_id, subtask_id, body, agent_id, agent_name, user_id, user_name, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.task_id)
    .bind(&row.subtask_id)
    .bind(&row.body)
    .bind(&row.agent_id)
    .bind(&row.agent_name)
    .bind(&row.user_id)
    .bind(&row.user_name)
    .bind(&row.created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Deletes all but the newest `keep` versions of the target (`subtask_id` `None` = the task's own notes).
pub async fn prune(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: Option<&str>,
    keep: i64,
) -> R<()> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond; `IS ?` is a null-safe comparison)
    sqlx::query(
        "DELETE FROM note_versions WHERE task_id = ? AND subtask_id IS ? AND id NOT IN \
         (SELECT id FROM note_versions WHERE task_id = ? AND subtask_id IS ? \
          ORDER BY created_at DESC, rowid DESC LIMIT ?)",
    )
    .bind(task_id)
    .bind(subtask_id)
    .bind(task_id)
    .bind(subtask_id)
    .bind(keep)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn body(conn: &mut SqliteConnection, id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT body FROM note_versions WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn task_exists(conn: &mut SqliteConnection, task_id: &str) -> R<bool> {
    Ok(
        sqlx::query_scalar::<_, String>("SELECT id FROM tasks WHERE id = ?")
            .bind(task_id)
            .fetch_optional(conn)
            .await?
            .is_some(),
    )
}

/// The task a subtask belongs to.
pub async fn subtask_task_id(conn: &mut SqliteConnection, subtask_id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT task_id FROM subtasks WHERE id = ?")
        .bind(subtask_id)
        .fetch_optional(conn)
        .await
}

/// Versions of the target, newest first.
pub async fn list(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: Option<&str>,
    limit: i64,
) -> R<Vec<NoteVersionsRow>> {
    // -- dialect: sqlite (rowid tie-break; `IS ?` null-safe comparison)
    sqlx::query_as(
        "SELECT * FROM note_versions WHERE task_id = ? AND subtask_id IS ? \
         ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(subtask_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}
