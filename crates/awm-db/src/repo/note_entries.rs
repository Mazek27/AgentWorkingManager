//! Queries of the note entries (`services/note-entries.ts`): one row per add_note / release_task note.
//!
//! "Visible" entries: the task's own and those of its live subtasks (a trashed subtask hides its entries).

use crate::rows::NoteEntriesRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Position of an entry in the newest-first order: `(created_at, rowid)`.
pub type Cursor = (String, i64);

pub async fn agent_name(conn: &mut SqliteConnection, agent_id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT name FROM agents WHERE id = ?")
        .bind(agent_id)
        .fetch_optional(conn)
        .await
}

/// `Some(deleted_at)` of the task, `None` when it does not exist.
pub async fn task_deleted_at(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `(task_id, deleted_at)` of the subtask, `None` when it does not exist.
pub async fn subtask_ref(
    conn: &mut SqliteConnection,
    subtask_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT task_id, deleted_at FROM subtasks WHERE id = ?")
        .bind(subtask_id)
        .fetch_optional(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, row: &NoteEntriesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO note_entries (id, task_id, subtask_id, body, agent_id, agent_name, user_id, user_name, created_at) \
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

/// Cursor of entry `id` when it belongs to the task.
pub async fn cursor_of(conn: &mut SqliteConnection, task_id: &str, id: &str) -> R<Option<Cursor>> {
    // -- dialect: sqlite (rowid)
    sqlx::query_as("SELECT created_at, rowid FROM note_entries WHERE id = ? AND task_id = ?")
        .bind(id)
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// Visible entries, newest first; `before`: only older than that time, `after_cursor`: only after that cursor.
pub async fn page(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: Option<&str>,
    before: Option<&str>,
    after_cursor: Option<&Cursor>,
    limit: i64,
) -> R<Vec<NoteEntriesRow>> {
    let (cur_at, cur_rowid) =
        after_cursor.map_or((None, None), |(a, r)| (Some(a.as_str()), Some(*r)));
    // -- dialect: sqlite (rowid tie-break of one millisecond)
    sqlx::query_as(
        "SELECT e.* FROM note_entries e LEFT JOIN subtasks s ON s.id = e.subtask_id \
         WHERE e.task_id = ? AND (? IS NULL OR e.subtask_id = ?) AND s.deleted_at IS NULL \
         AND (? IS NULL OR e.created_at < ?) \
         AND (? IS NULL OR e.created_at < ? OR (e.created_at = ? AND e.rowid < ?)) \
         ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(subtask_id)
    .bind(subtask_id)
    .bind(before)
    .bind(before)
    .bind(cur_at)
    .bind(cur_at)
    .bind(cur_at)
    .bind(cur_rowid)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Count of every visible entry (of one subtask when `subtask_id` is set).
pub async fn total(conn: &mut SqliteConnection, task_id: &str, subtask_id: Option<&str>) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM note_entries e LEFT JOIN subtasks s ON s.id = e.subtask_id \
         WHERE e.task_id = ? AND (? IS NULL OR e.subtask_id = ?) AND s.deleted_at IS NULL",
    )
    .bind(task_id)
    .bind(subtask_id)
    .bind(subtask_id)
    .fetch_one(conn)
    .await
}
