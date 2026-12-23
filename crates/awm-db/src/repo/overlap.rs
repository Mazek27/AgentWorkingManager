//! Queries of the file-overlap service (`services/overlap.ts`). Task and subtask `files` are JSON arrays of strings
//! (returned as stored; the service decodes them).

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// An open (`in_progress` / `in_review`, live, not archived) task of a project:
/// `(id, number, title, status, files, source)`. `source` = it may be named in another task's warning: it has no
/// child tasks, and when `in_progress` its assignee is neither stale nor removed.
pub type OpenTask = (String, Option<i64>, String, String, String, bool);

/// SQL condition on the task row `$t`: `in_review`, or its assignee is neither stale nor removed (a warning may
/// name it; file overlaps and path reservations share this).
macro_rules! live_assignee_sql {
    ($t:literal) => {
        concat!(
            "(",
            $t,
            ".status = 'in_review' OR EXISTS (SELECT 1 FROM agents a WHERE a.id = ",
            $t,
            ".assigned_agent_id AND a.stale_at IS NULL AND a.removed_at IS NULL))"
        )
    };
}
pub(crate) use live_assignee_sql;

macro_rules! open_tasks_sql {
    ($filter:literal) => {
        concat!(
            "SELECT id, number, title, status, files, ",
            live_assignee_sql!("tasks"),
            " AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = tasks.id AND c.deleted_at IS NULL) \
             FROM tasks WHERE project_id = ? ",
            $filter,
            "AND status IN ('in_progress', 'in_review') \
             AND deleted_at IS NULL AND archived_at IS NULL ORDER BY number, id"
        )
    };
}

/// Whether the task has child tasks (trashed ones do not count).
pub async fn has_children(conn: &mut SqliteConnection, task_id: &str) -> R<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM tasks WHERE parent_id = ? AND deleted_at IS NULL)",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// The `files` column of a task; `None` for an unknown task.
pub async fn task_files(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    sqlx::query_scalar("SELECT files FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `files` of the task's live subtasks.
pub async fn live_subtask_files(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT files FROM subtasks WHERE task_id = ? AND deleted_at IS NULL")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

/// Open tasks of the project except `except` (when given), by number then id.
pub async fn open_tasks(
    conn: &mut SqliteConnection,
    project_id: &str,
    except: Option<&str>,
) -> R<Vec<OpenTask>> {
    match except {
        Some(id) => {
            sqlx::query_as(open_tasks_sql!("AND id <> ? "))
                .bind(project_id)
                .bind(id)
                .fetch_all(conn)
                .await
        }
        None => {
            sqlx::query_as(open_tasks_sql!(""))
                .bind(project_id)
                .fetch_all(conn)
                .await
        }
    }
}

/// `(task_id, files)` of the live subtasks of the open tasks of the project (same filter as [`open_tasks`]).
pub async fn open_subtask_files(
    conn: &mut SqliteConnection,
    project_id: &str,
    except: Option<&str>,
) -> R<Vec<(String, String)>> {
    match except {
        Some(id) => {
            sqlx::query_as(
                "SELECT s.task_id, s.files FROM subtasks s JOIN tasks t ON t.id = s.task_id \
                 WHERE t.project_id = ? AND t.id <> ? AND t.status IN ('in_progress', 'in_review') \
                 AND t.deleted_at IS NULL AND t.archived_at IS NULL AND s.deleted_at IS NULL",
            )
            .bind(project_id)
            .bind(id)
            .fetch_all(conn)
            .await
        }
        None => {
            sqlx::query_as(
                "SELECT s.task_id, s.files FROM subtasks s JOIN tasks t ON t.id = s.task_id \
                 WHERE t.project_id = ? AND t.status IN ('in_progress', 'in_review') \
                 AND t.deleted_at IS NULL AND t.archived_at IS NULL AND s.deleted_at IS NULL",
            )
            .bind(project_id)
            .fetch_all(conn)
            .await
        }
    }
}

/// `(task_id, files)` of the given live tasks and of their live subtasks (`ids` = a JSON array).
pub async fn files_of_tasks(conn: &mut SqliteConnection, ids: &str) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT id, files FROM tasks WHERE id IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL \
         UNION ALL SELECT task_id, files FROM subtasks \
         WHERE task_id IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(conn)
    .await
}

/// The project's key; `None` without a project or a key.
pub async fn project_key(conn: &mut SqliteConnection, project_id: &str) -> R<Option<String>> {
    let key: Option<Option<String>> = sqlx::query_scalar("SELECT key FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await?;
    Ok(key.flatten())
}

/// `(archived_at, deleted_at)` of a task; `None` for an unknown task.
pub async fn live_state(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(Option<String>, Option<String>)>> {
    sqlx::query_as("SELECT archived_at, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// Payloads of the unordered pair's `task.overlap_warned` rows (each side's rows name the other task).
pub async fn overlap_warned_payloads(
    conn: &mut SqliteConnection,
    a: &str,
    b: &str,
) -> R<Vec<String>> {
    // -- dialect: sqlite (json_extract)
    sqlx::query_scalar(
        "SELECT payload FROM activity WHERE type = 'task.overlap_warned' AND \
         ((task_id = ? AND json_extract(payload, '$.otherTaskId') = ?) \
          OR (task_id = ? AND json_extract(payload, '$.otherTaskId') = ?))",
    )
    .bind(a)
    .bind(b)
    .bind(b)
    .bind(a)
    .fetch_all(conn)
    .await
}
