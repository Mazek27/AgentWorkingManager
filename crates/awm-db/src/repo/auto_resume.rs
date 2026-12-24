//! Queries of the `auto-resume` service (`services/auto-resume.ts`).

use crate::Conn;

type R<T> = Result<T, sqlx::Error>;

/// `(id, auto_resume JSON)` of every project.
pub async fn projects(conn: &mut Conn) -> R<Vec<(String, String)>> {
    crate::query_as("SELECT id, auto_resume::text FROM projects")
        .fetch_all(conn)
        .await
}

/// `(task_id, stale_agent_id, stale_at)` of the live `in_progress` tasks of the project whose assignee is stale since
/// `<= cutoff`, oldest staleness first. A task is left out while the assignee, its child or its grandchild agent is
/// parked on it with a deadline after `now` (the wait may still be running); other agents' parks do not count.
pub async fn due_tasks(
    conn: &mut Conn,
    project_id: &str,
    cutoff: &str,
    now: &str,
) -> R<Vec<(String, String, String)>> {
    // julianday(), not text order: a client's deadline may omit the milliseconds `now` has.
    let deadline_ahead = if conn.is_pg() {
        "p.deadline::timestamptz > ?::timestamptz"
    } else {
        "julianday(p.deadline) > julianday(?)"
    };
    let sql = format!(
        "SELECT t.id, a.id, a.stale_at FROM tasks t INNER JOIN agents a ON a.id = t.assigned_agent_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status = 'in_progress' \
         AND a.stale_at IS NOT NULL AND a.stale_at <= ? \
         AND NOT EXISTS (SELECT 1 FROM agent_parks p INNER JOIN agents pa ON pa.id = p.agent_id \
         LEFT JOIN agents pp ON pp.id = pa.parent_agent_id \
         WHERE p.task_id = t.id AND {deadline_ahead} \
         AND a.id IN (pa.id, pa.parent_agent_id, pp.parent_agent_id)) ORDER BY a.stale_at ASC, t.id ASC"
    );
    crate::query_as(sqlx::AssertSqlSafe(sql))
        .bind(project_id)
        .bind(cutoff)
        .bind(now)
        .fetch_all(conn)
        .await
}

/// The marker label of the project's first live worker (by host, slot), `None` when none runs.
pub async fn worker_label(conn: &mut Conn, project_id: &str) -> R<Option<String>> {
    let row: Option<(String,)> = crate::query_as(
        "SELECT w.label_id FROM workers w INNER JOIN agents a ON a.id = w.agent_id \
         INNER JOIN labels l ON l.id = w.label_id \
         WHERE w.project_id = ? AND w.stopped_at IS NULL AND w.label_id IS NOT NULL \
         AND a.stale_at IS NULL AND a.removed_at IS NULL ORDER BY w.host ASC, w.slot ASC LIMIT 1",
    )
    .bind(project_id)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(|r| r.0))
}

pub async fn has_activity_after(
    conn: &mut Conn,
    task_id: &str,
    kind: &str,
    after: &str,
) -> R<bool> {
    let row: Option<(String,)> = crate::query_as(
        "SELECT id FROM activity WHERE task_id = ? AND type = ? AND created_at > ? LIMIT 1",
    )
    .bind(task_id)
    .bind(kind)
    .bind(after)
    .fetch_optional(conn)
    .await?;
    Ok(row.is_some())
}

/// Payload JSON of the task's `task.auto_resumed` rows, newest first.
pub async fn resumed_payloads(conn: &mut Conn, task_id: &str) -> R<Vec<String>> {
    let rows: Vec<(String,)> = crate::query_as(
        "SELECT payload::text FROM activity WHERE task_id = ? AND type = 'task.auto_resumed' ORDER BY created_at DESC",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Attempts so far: the task's `task.auto_resumed` rows.
pub async fn attempts(conn: &mut Conn, task_id: &str) -> R<i64> {
    let (n,): (i64,) = crate::query_as(
        "SELECT COUNT(*) FROM activity WHERE task_id = ? AND type = 'task.auto_resumed'",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await?;
    Ok(n)
}

/// `(id, name)` of the task's labels.
pub async fn task_labels(conn: &mut Conn, task_id: &str) -> R<Vec<(String, String)>> {
    crate::query_as(
        "SELECT l.id, l.name FROM task_labels tl INNER JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

pub async fn label_names(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, String)>> {
    let mut out = Vec::new();
    for id in ids {
        let row: Option<(String, String)> =
            crate::query_as("SELECT id, name FROM labels WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?;
        out.extend(row);
    }
    Ok(out)
}

/// Stand-in for the label write of `tasks.update` until the tasks service is ported: bumps `updated_at`, then
/// removes `remove` and adds `add` (label ids).
pub async fn change_labels(
    conn: &mut Conn,
    task_id: &str,
    add: &[String],
    remove: &[String],
    ts: &str,
) -> R<()> {
    crate::query("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(task_id)
        .execute(&mut *conn)
        .await?;
    for id in remove {
        crate::query("DELETE FROM task_labels WHERE task_id = ? AND label_id = ?")
            .bind(task_id)
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    for id in add {
        crate::query("INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, ?, ?)")
            .bind(task_id)
            .bind(id)
            .bind(ts)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}
