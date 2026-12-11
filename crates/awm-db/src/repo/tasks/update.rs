//! SQL of the tasks update paths (`applyUpdate`, `move`, `returnFromReview`, `updateWithHandoffOverflow`) and of their
//! STAND-INs for services that are not ported yet (questions, counters, path reservations, checks, comments, messages,
//! documents, fields): each block names the Node function it stands in for.

use crate::rows::{
    CustomFieldsRow, NumberReservationsRow, ProjectCountersRow, TaskCommentsRow, TaskDocumentsRow,
    TasksRow,
};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Writes every mutable column of a task row (the update path builds the next row from the current one).
pub async fn update_row(conn: &mut SqliteConnection, r: &TasksRow) -> R<()> {
    sqlx::query(
        "UPDATE tasks SET title = ?, description = ?, status = ?, assigned_agent_id = ?, notes = ?, position = ?, \
         updated_at = ?, summary = ?, files = ?, commits = ?, dod_check = ?, archived_at = ?, milestone_id = ?, \
         priority = ?, prs = ?, estimate = ?, parent_id = ?, due_date = ?, sprint_id = ?, budget_usd = ?, \
         app_type_id = ? WHERE id = ?",
    )
    .bind(&r.title)
    .bind(&r.description)
    .bind(&r.status)
    .bind(&r.assigned_agent_id)
    .bind(&r.notes)
    .bind(r.position)
    .bind(&r.updated_at)
    .bind(&r.summary)
    .bind(&r.files)
    .bind(&r.commits)
    .bind(&r.dod_check)
    .bind(&r.archived_at)
    .bind(&r.milestone_id)
    .bind(&r.priority)
    .bind(&r.prs)
    .bind(&r.estimate)
    .bind(&r.parent_id)
    .bind(&r.due_date)
    .bind(&r.sprint_id)
    .bind(r.budget_usd)
    .bind(&r.app_type_id)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete_task_label(
    conn: &mut SqliteConnection,
    task_id: &str,
    label_id: &str,
) -> R<()> {
    sqlx::query("DELETE FROM task_labels WHERE task_id = ? AND label_id = ?")
        .bind(task_id)
        .bind(label_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `notePrChanges`, added: a re-added PR becomes a live manual link.
pub async fn pr_source_relink(
    conn: &mut SqliteConnection,
    task_id: &str,
    url: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE task_pr_sources SET source = 'manual', matched_key = NULL, matched_in = NULL, linked_at = ?, \
         removed_at = NULL WHERE task_id = ? AND url = ?",
    )
    .bind(ts)
    .bind(task_id)
    .bind(url)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `notePrChanges`, removed: `removed_at` set (a `manual` row inserted when there is none).
pub async fn pr_source_mark_removed(
    conn: &mut SqliteConnection,
    task_id: &str,
    url: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_pr_sources (task_id, url, source, matched_key, matched_in, linked_at, removed_at) \
         VALUES (?, ?, 'manual', NULL, NULL, ?, ?) ON CONFLICT (task_id, url) DO UPDATE SET removed_at = excluded.removed_at",
    )
    .bind(task_id)
    .bind(url)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}

/// True when the task has a child row (trashed ones too).
pub async fn has_child(conn: &mut SqliteConnection, id: &str) -> R<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM tasks WHERE parent_id = ?)")
        .bind(id)
        .fetch_one(conn)
        .await
}

/// True when a decision is linked to the task.
pub async fn has_decision(conn: &mut SqliteConnection, task_id: &str) -> R<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM decisions WHERE task_id = ?)")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// `(id, status, position)` of every task of the project in read order (`move`).
pub async fn order_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, i64)>> {
    sqlx::query_as("SELECT id, status, position FROM tasks WHERE project_id = ? ORDER BY position, created_at, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn set_position(conn: &mut SqliteConnection, id: &str, position: i64) -> R<()> {
    sqlx::query("UPDATE tasks SET position = ? WHERE id = ?")
        .bind(position)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

// --- fields (STAND-IN, fields service: allOf / get)

/// Every field of the project (archived included), position order (`fields.allOf`).
pub async fn project_fields(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE project_id = ? ORDER BY position, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

pub async fn field_by_id(conn: &mut SqliteConnection, id: &str) -> R<Option<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

// --- checks (STAND-IN, checks.ts latestCheckStatus)

/// Status of the task's newest check of `kind`.
pub async fn latest_check_status(
    conn: &mut SqliteConnection,
    task_id: &str,
    kind: &str,
) -> R<Option<String>> {
    // -- dialect: sqlite (rowid breaks ties of equal created_at)
    sqlx::query_scalar(
        "SELECT status FROM task_checks WHERE task_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(task_id)
    .bind(kind)
    .fetch_optional(conn)
    .await
}

// --- questions (STAND-IN, questions.ts cancelOpenForTask)

/// `(id, subtask_id)` of the task's open questions, newest first (`questionsOf(db, id, 'open')`).
pub async fn open_questions(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, Option<String>)>> {
    // -- dialect: sqlite (rowid breaks ties of equal created_at)
    sqlx::query_as(
        "SELECT id, subtask_id FROM questions WHERE task_id = ? AND status = 'open' ORDER BY created_at DESC, rowid DESC",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

pub async fn cancel_question(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query(
        "UPDATE questions SET status = 'cancelled', answered_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(ts)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- counters (STAND-IN, counters.ts releaseForTask)

pub async fn active_reservations(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<NumberReservationsRow>> {
    sqlx::query_as("SELECT * FROM number_reservations WHERE task_id = ? AND status = 'active'")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

pub async fn release_reservation(
    conn: &mut SqliteConnection,
    id: &str,
    reason: &str,
    ts: &str,
) -> R<()> {
    sqlx::query("UPDATE number_reservations SET status = 'released', release_reason = ?, released_at = ? WHERE id = ?")
        .bind(reason)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn counter_row(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> R<Option<ProjectCountersRow>> {
    sqlx::query_as("SELECT * FROM project_counters WHERE project_id = ? AND name = ?")
        .bind(project_id)
        .bind(name)
        .fetch_optional(conn)
        .await
}

pub async fn set_counter_floor(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
    floor: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_counters SET floor = ?, updated_at = ? WHERE project_id = ? AND name = ?",
    )
    .bind(floor)
    .bind(ts)
    .bind(project_id)
    .bind(name)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- path reservations (STAND-IN, path-reservations.ts clearForTask)

/// Deletes the task's path reservations; returns their patterns.
pub async fn delete_path_reservations(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<String>> {
    sqlx::query_scalar("DELETE FROM task_path_reservations WHERE task_id = ? RETURNING pattern")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

// --- comments (STAND-IN, comments.ts add)

pub async fn insert_comment(conn: &mut SqliteConnection, r: &TaskCommentsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO task_comments (id, task_id, body, agent_id, agent_name, user_id, user_name, created_at, edited_at, \
         deleted_at, parent_comment_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    .execute(conn)
    .await
    .map(|_| ())
}

// --- messages (STAND-IN, messages.ts post)

#[allow(clippy::too_many_arguments)] // one column each
pub async fn insert_message(
    conn: &mut SqliteConnection,
    id: &str,
    project_id: &str,
    from_user_id: Option<&str>,
    from_name: Option<&str>,
    to_agent_id: Option<&str>,
    to_name: Option<&str>,
    text: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO messages (id, project_id, from_agent_id, from_user_id, from_name, to_agent_id, to_name, text, \
         created_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(project_id)
    .bind(from_user_id)
    .bind(from_name)
    .bind(to_agent_id)
    .bind(to_name)
    .bind(text)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- documents (STAND-IN, documents.ts attach)

/// The task-level document named `name`.
pub async fn task_document(
    conn: &mut SqliteConnection,
    task_id: &str,
    name: &str,
) -> R<Option<TaskDocumentsRow>> {
    sqlx::query_as(
        "SELECT * FROM task_documents WHERE task_id = ? AND subtask_id IS NULL AND name = ?",
    )
    .bind(task_id)
    .bind(name)
    .fetch_optional(conn)
    .await
}

/// Keeps the current content of a document as a version row, then writes the new content (`attach` on an existing
/// name).
pub async fn replace_document(
    conn: &mut SqliteConnection,
    cur: &TaskDocumentsRow,
    version_id: &str,
    next: &TaskDocumentsRow,
) -> R<()> {
    sqlx::query(
        "INSERT INTO document_versions (id, document_id, version, content, size, agent_id, agent_name, created_at, \
         user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(version_id)
    .bind(&cur.id)
    .bind(cur.version)
    .bind(&cur.content)
    .bind(cur.size)
    .bind(&cur.agent_id)
    .bind(&cur.agent_name)
    .bind(&cur.updated_at)
    .bind(&cur.user_id)
    .bind(&cur.user_name)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE task_documents SET content = ?, size = ?, version = ?, agent_id = ?, agent_name = ?, user_id = ?, \
         user_name = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&next.content)
    .bind(next.size)
    .bind(next.version)
    .bind(&next.agent_id)
    .bind(&next.agent_name)
    .bind(&next.user_id)
    .bind(&next.user_name)
    .bind(&next.updated_at)
    .bind(&next.id)
    .execute(conn)
    .await
    .map(|_| ())
}
