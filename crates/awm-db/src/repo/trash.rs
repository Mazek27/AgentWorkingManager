//! Queries of the `trash` service (`services/trash.ts`): the hard delete of soft-deleted rows.

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// Soft-deleted tasks as `(id, project_id)`, optionally of one project and deleted at or before `cutoff`.
pub async fn trashed_tasks(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    cutoff: Option<&str>,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT id, project_id FROM tasks WHERE deleted_at IS NOT NULL \
         AND (? IS NULL OR project_id = ?) AND (? IS NULL OR deleted_at <= ?)",
    )
    .bind(project_id)
    .bind(project_id)
    .bind(cutoff)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// Soft-deleted subtasks of live tasks as `(id, project_id)`, filtered like [`trashed_tasks`].
pub async fn trashed_subtasks(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    cutoff: Option<&str>,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT s.id, t.project_id FROM subtasks s JOIN tasks t ON t.id = s.task_id \
         WHERE t.deleted_at IS NULL AND s.deleted_at IS NOT NULL \
         AND (? IS NULL OR t.project_id = ?) AND (? IS NULL OR s.deleted_at <= ?)",
    )
    .bind(project_id)
    .bind(project_id)
    .bind(cutoff)
    .bind(cutoff)
    .fetch_all(conn)
    .await
}

/// Subtasks (any state) of these tasks, counted per project: `(project_id, n)`.
pub async fn subtask_counts(
    conn: &mut SqliteConnection,
    task_ids: &[String],
) -> R<Vec<(String, i64)>> {
    if task_ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT t.project_id, COUNT(*) FROM subtasks s JOIN tasks t ON t.id = s.task_id \
         WHERE s.task_id IN ({}) GROUP BY t.project_id",
        marks(task_ids.len())
    );
    let mut q = sqlx::query_as::<_, (String, i64)>(sqlx::AssertSqlSafe(sql));
    for id in task_ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// Runs `sql_head (?, ..)` with `ids` bound (`sql_head` is a constant).
async fn by_ids(conn: &mut SqliteConnection, sql_head: &str, ids: &[String]) -> R<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let sql = format!("{sql_head} ({})", marks(ids.len()));
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.execute(conn).await.map(|_| ())
}

/// Detaches the activity rows of these tasks (`task_id` and `subtask_id` set to NULL).
pub async fn detach_activity_of_tasks(conn: &mut SqliteConnection, ids: &[String]) -> R<()> {
    by_ids(
        conn,
        "UPDATE activity SET task_id = NULL, subtask_id = NULL WHERE task_id IN",
        ids,
    )
    .await
}

pub async fn detach_activity_of_subtasks(conn: &mut SqliteConnection, ids: &[String]) -> R<()> {
    by_ids(
        conn,
        "UPDATE activity SET subtask_id = NULL WHERE subtask_id IN",
        ids,
    )
    .await
}

pub async fn delete_subtasks(conn: &mut SqliteConnection, ids: &[String]) -> R<()> {
    by_ids(conn, "DELETE FROM subtasks WHERE id IN", ids).await
}

/// Cascades (FK) to the task's subtasks, questions, note versions and dependency edges.
pub async fn delete_tasks(conn: &mut SqliteConnection, ids: &[String]) -> R<()> {
    by_ids(conn, "DELETE FROM tasks WHERE id IN", ids).await
}

/// `(id, name)` of every project.
pub async fn project_names(conn: &mut SqliteConnection) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT id, name FROM projects")
        .fetch_all(conn)
        .await
}
