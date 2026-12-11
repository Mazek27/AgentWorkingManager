//! Queries of the `relations` service (`services/relations.ts`) and the relation reads of `task-queries.ts`
//! (`relationRefs`, `projectRelations`).

use crate::rows::TaskRelationsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// The columns of a task the relations service needs (trashed rows included).
#[derive(Debug, Clone, PartialEq)]
pub struct TaskLite {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: String,
    pub deleted_at: Option<String>,
}

/// A related task seen from one end, before the side is named; `rowid` is the insertion order.
#[derive(Debug, Clone, PartialEq)]
pub struct RefRow {
    pub id: String,
    pub key: Option<String>,
    pub title: String,
    pub status: String,
    pub kind: String,
    pub created_at: String,
    pub rowid: i64,
    /// true: the row points at the task (`related_task_id` is the task), false: the task owns it.
    pub incoming: bool,
}

type RefTuple = (String, Option<String>, String, String, String, String, i64);

fn to_ref(t: RefTuple, incoming: bool) -> RefRow {
    RefRow {
        id: t.0,
        key: t.1,
        title: t.2,
        status: t.3,
        kind: t.4,
        created_at: t.5,
        rowid: t.6,
        incoming,
    }
}

/// `?, ?, ..` for `n` binds (constants only, so the statement text never holds input).
fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// The tasks with these ids (any state); missing ids are absent.
pub async fn tasks_by_ids(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<TaskLite>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT id, project_id, title, status, deleted_at FROM tasks WHERE id IN ({})",
        marks(ids.len())
    );
    let mut q = sqlx::query_as::<_, (String, String, String, String, Option<String>)>(
        sqlx::AssertSqlSafe(sql),
    );
    for id in ids {
        q = q.bind(id);
    }
    Ok(q.fetch_all(conn)
        .await?
        .into_iter()
        .map(|t| TaskLite {
            id: t.0,
            project_id: t.1,
            title: t.2,
            status: t.3,
            deleted_at: t.4,
        })
        .collect())
}

/// The stored relation between `a` and `b` in either direction (hidden ones included).
pub async fn pair_row(
    conn: &mut SqliteConnection,
    a: &str,
    b: &str,
) -> R<Option<TaskRelationsRow>> {
    let row = sqlx::query_as::<_, (String, String, String, String)>(
        "SELECT task_id, related_task_id, kind, created_at FROM task_relations \
         WHERE (task_id = ? AND related_task_id = ?) OR (task_id = ? AND related_task_id = ?) LIMIT 1",
    )
    .bind(a)
    .bind(b)
    .bind(b)
    .bind(a)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(
        |(task_id, related_task_id, kind, created_at)| TaskRelationsRow {
            task_id,
            related_task_id,
            kind,
            created_at,
        },
    ))
}

/// The task's original (the `duplicates` row it owns), hidden ones included.
pub async fn original_of(conn: &mut SqliteConnection, task_id: &str) -> R<Option<String>> {
    sqlx::query_scalar(
        "SELECT related_task_id FROM task_relations WHERE task_id = ? AND kind = 'duplicates' LIMIT 1",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert(
    conn: &mut SqliteConnection,
    task_id: &str,
    related_task_id: &str,
    kind: &str,
    created_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_relations (task_id, related_task_id, kind, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(task_id)
    .bind(related_task_id)
    .bind(kind)
    .bind(created_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete(conn: &mut SqliteConnection, task_id: &str, related_task_id: &str) -> R<()> {
    sqlx::query("DELETE FROM task_relations WHERE task_id = ? AND related_task_id = ?")
        .bind(task_id)
        .bind(related_task_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// `updated_at = ts` on each task.
pub async fn touch_tasks(conn: &mut SqliteConnection, ids: &[String], ts: &str) -> R<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "UPDATE tasks SET updated_at = ? WHERE id IN ({})",
        marks(ids.len())
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(ts);
    for id in ids {
        q = q.bind(id);
    }
    q.execute(conn).await.map(|_| ())
}

/// Both directions of a task's relations whose other end is live (unsorted: the service orders by side).
pub async fn relation_rows(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RefRow>> {
    // -- dialect: sqlite (rowid is the insertion order within one created_at)
    let outgoing = sqlx::query_as::<_, RefTuple>(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, t.title, t.status, \
                r.kind, r.created_at, r.rowid \
         FROM task_relations r JOIN tasks t ON t.id = r.related_task_id \
         WHERE r.task_id = ? AND t.deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_all(&mut *conn)
    .await?;
    // -- dialect: sqlite (rowid is the insertion order within one created_at)
    let incoming = sqlx::query_as::<_, RefTuple>(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, t.title, t.status, \
                r.kind, r.created_at, r.rowid \
         FROM task_relations r JOIN tasks t ON t.id = r.task_id \
         WHERE r.related_task_id = ? AND t.deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?;
    Ok(outgoing
        .into_iter()
        .map(|t| to_ref(t, false))
        .chain(incoming.into_iter().map(|t| to_ref(t, true)))
        .collect())
}

/// Every relation between two live tasks of the project, oldest first.
pub async fn project_edges(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<TaskRelationsRow>> {
    // -- dialect: sqlite (rowid breaks ties of one created_at)
    let rows = sqlx::query_as::<_, (String, String, String, String)>(
        "SELECT r.task_id, r.related_task_id, r.kind, r.created_at FROM task_relations r \
         JOIN tasks t ON t.id = r.task_id JOIN tasks o ON o.id = r.related_task_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND o.project_id = ? AND o.deleted_at IS NULL \
         ORDER BY r.created_at ASC, r.rowid ASC",
    )
    .bind(project_id)
    .bind(project_id)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(task_id, related_task_id, kind, created_at)| TaskRelationsRow {
                task_id,
                related_task_id,
                kind,
                created_at,
            },
        )
        .collect())
}
