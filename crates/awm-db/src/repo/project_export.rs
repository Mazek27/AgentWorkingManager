//! Queries of the project export (`services/project-export.ts`): read-only, one connection, no activity rows.
//! The task page is keyset-paged on `(position, id)`; every list of a page is loaded for all its task ids at once.

use crate::rows::{CustomFieldsRow, SprintsRow};
use sqlx::{Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// Which tasks an export covers (`ExportScope`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    All,
    Open,
    Done,
}

/// `WHERE` of the tasks in scope (alias `t`, `?1`-style positional binds follow: project id first). Constants only.
fn scope_where(scope: Scope, include_archived: bool) -> String {
    let mut w = String::from("t.project_id = ? AND t.deleted_at IS NULL");
    match scope {
        Scope::All => {}
        Scope::Open => w.push_str(" AND t.status <> 'done'"),
        Scope::Done => w.push_str(" AND t.status = 'done'"),
    }
    if !include_archived {
        w.push_str(" AND t.archived_at IS NULL");
    }
    w
}

/// `?,?,?` for an `IN (...)` list of `n` binds.
fn marks(n: usize) -> String {
    vec!["?"; n].join(",")
}

/// Ids of the tasks in scope in export order.
pub async fn scope_ids(
    conn: &mut SqliteConnection,
    project_id: &str,
    scope: Scope,
    include_archived: bool,
) -> R<Vec<String>> {
    let sql = format!(
        "SELECT t.id FROM tasks t WHERE {} ORDER BY t.position, t.id",
        scope_where(scope, include_archived)
    );
    let rows = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(project_id)
        .fetch_all(conn)
        .await?;
    Ok(rows)
}

/// Live subtasks of the tasks in scope.
pub async fn subtask_count(
    conn: &mut SqliteConnection,
    project_id: &str,
    scope: Scope,
    include_archived: bool,
) -> R<i64> {
    let sql = format!(
        "SELECT count(*) FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE {} AND s.deleted_at IS NULL",
        scope_where(scope, include_archived)
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(project_id)
        .fetch_one(conn)
        .await
}

/// A task of an export page: its own columns plus the names of its milestone, assignee and app type.
#[derive(Debug, Clone)]
pub struct TaskPageRow {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    /// JSON text (`"M"` or a number of minutes).
    pub estimate: Option<String>,
    pub archived_at: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub notes: Option<String>,
    pub summary: Option<String>,
    pub files: String,
    pub commits: String,
    pub prs: String,
    pub external_ref: Option<String>,
    pub parent_id: Option<String>,
    pub due_date: Option<String>,
    /// `<project key>-<number>`; None without a key or a number.
    pub key: Option<String>,
    pub milestone: Option<String>,
    pub sprint_id: Option<String>,
    pub assignee: Option<String>,
    pub app_type: Option<String>,
}

/// One keyset page `(position, id) > cursor` of the tasks in scope, at most `limit`.
pub async fn task_page(
    conn: &mut SqliteConnection,
    project_id: &str,
    scope: Scope,
    include_archived: bool,
    cursor: Option<(i64, &str)>,
    limit: i64,
) -> R<Vec<TaskPageRow>> {
    let mut w = scope_where(scope, include_archived);
    if cursor.is_some() {
        w.push_str(" AND (t.position > ? OR (t.position = ? AND t.id > ?))");
    }
    let sql = format!(
        "SELECT t.id, t.title, t.description, t.status, t.priority, t.estimate, t.archived_at, t.position, \
         t.created_at, t.updated_at, t.notes, t.summary, t.files, t.commits, t.prs, t.external_ref, t.parent_id, \
         t.due_date, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number AS task_key, \
         m.name AS milestone, t.sprint_id, a.name AS assignee, apt.name AS app_type \
         FROM tasks t \
         LEFT JOIN milestones m ON m.id = t.milestone_id \
         LEFT JOIN app_types apt ON apt.id = t.app_type_id \
         LEFT JOIN agents a ON a.id = t.assigned_agent_id \
         WHERE {w} ORDER BY t.position, t.id LIMIT ?"
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(project_id);
    if let Some((pos, id)) = cursor {
        q = q.bind(pos).bind(pos).bind(id.to_string());
    }
    let rows = q.bind(limit).fetch_all(conn).await?;
    rows.iter()
        .map(|r| {
            Ok(TaskPageRow {
                id: r.try_get("id")?,
                title: r.try_get("title")?,
                description: r.try_get("description")?,
                status: r.try_get("status")?,
                priority: r.try_get("priority")?,
                estimate: r.try_get("estimate")?,
                archived_at: r.try_get("archived_at")?,
                position: r.try_get("position")?,
                created_at: r.try_get("created_at")?,
                updated_at: r.try_get("updated_at")?,
                notes: r.try_get("notes")?,
                summary: r.try_get("summary")?,
                files: r.try_get("files")?,
                commits: r.try_get("commits")?,
                prs: r.try_get("prs")?,
                external_ref: r.try_get("external_ref")?,
                parent_id: r.try_get("parent_id")?,
                due_date: r.try_get("due_date")?,
                key: r.try_get("task_key")?,
                milestone: r.try_get("milestone")?,
                sprint_id: r.try_get("sprint_id")?,
                assignee: r.try_get("assignee")?,
                app_type: r.try_get("app_type")?,
            })
        })
        .collect()
}

/// `(task id, label name)` of the tasks, by label name.
pub async fn labels_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<(String, String)>> {
    let sql = format!(
        "SELECT tl.task_id, l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id \
         WHERE tl.task_id IN ({}) ORDER BY l.name, l.id",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(task id, depends-on task id)` in creation order.
pub async fn dependencies_of(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> R<Vec<(String, String)>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    let sql = format!(
        "SELECT task_id, depends_on_task_id FROM task_dependencies WHERE task_id IN ({}) ORDER BY created_at, rowid",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// A live subtask as the export reads it.
#[derive(Debug, Clone)]
pub struct SubtaskRow {
    pub id: String,
    pub task_id: String,
    pub title: String,
    pub status: String,
    /// JSON text.
    pub estimate: Option<String>,
    pub model: Option<String>,
    pub notes: Option<String>,
    pub files: String,
    pub commits: String,
}

/// Live subtasks of the tasks in board order.
pub async fn subtasks_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<SubtaskRow>> {
    let sql = format!(
        "SELECT id, task_id, title, status, estimate, model, notes, files, commits FROM subtasks \
         WHERE task_id IN ({}) AND deleted_at IS NULL ORDER BY position, created_at, id",
        marks(ids.len())
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    let rows = q.fetch_all(conn).await?;
    rows.iter()
        .map(|r| {
            Ok(SubtaskRow {
                id: r.try_get("id")?,
                task_id: r.try_get("task_id")?,
                title: r.try_get("title")?,
                status: r.try_get("status")?,
                estimate: r.try_get("estimate")?,
                model: r.try_get("model")?,
                notes: r.try_get("notes")?,
                files: r.try_get("files")?,
                commits: r.try_get("commits")?,
            })
        })
        .collect()
}

/// `(task id, body, agent name, user name, created_at)` of the live comments, oldest first.
pub type CommentRow = (String, String, Option<String>, Option<String>, String);

pub async fn comments_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<CommentRow>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    let sql = format!(
        "SELECT task_id, body, agent_name, user_name, created_at FROM task_comments \
         WHERE task_id IN ({}) AND deleted_at IS NULL ORDER BY created_at, rowid",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(task id, text, done)` in position order.
pub async fn criteria_of(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> R<Vec<(String, String, bool)>> {
    let sql = format!(
        "SELECT task_id, text, done FROM task_criteria WHERE task_id IN ({}) ORDER BY position, created_at, id",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(task id, subtask id, body, agent name, user name, created_at)` of the note entries, oldest first.
pub type NoteEntryRow = (
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    String,
);

pub async fn note_entries_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<NoteEntryRow>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    let sql = format!(
        "SELECT task_id, subtask_id, body, agent_name, user_name, created_at FROM note_entries \
         WHERE task_id IN ({}) ORDER BY created_at, rowid",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(task id, name, content)` of the task-level documents by name.
pub async fn documents_of(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> R<Vec<(String, String, String)>> {
    let sql = format!(
        "SELECT task_id, name, content FROM task_documents \
         WHERE task_id IN ({}) AND subtask_id IS NULL ORDER BY name, id",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(task id, field id, value_text, value_num, value_json)` of every stored custom field value of the tasks.
pub type FieldValueRow = (String, String, Option<String>, Option<f64>, Option<String>);

pub async fn field_values_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<FieldValueRow>> {
    let sql = format!(
        "SELECT task_id, field_id, value_text, value_num, value_json FROM task_field_values WHERE task_id IN ({})",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(type, task id, payload JSON, created_at)` of the task-level status activity the completion replay reads.
pub type ReplayRow = (String, String, String, String);

pub async fn replay_activity_of(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<ReplayRow>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    let sql = format!(
        "SELECT type, task_id, payload, created_at FROM activity WHERE task_id IN ({}) AND subtask_id IS NULL \
         AND type IN ('task.created', 'task.status_changed', 'task.claimed', 'task.released', 'task.deleted') \
         ORDER BY created_at, rowid",
        marks(ids.len())
    );
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// The project's custom field definitions (archived included), in position order.
pub async fn field_defs(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<CustomFieldsRow>> {
    sqlx::query_as("SELECT * FROM custom_fields WHERE project_id = ? ORDER BY position, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// The project's sprints (all states), by start date then name.
pub async fn sprints(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<SprintsRow>> {
    sqlx::query_as("SELECT * FROM sprints WHERE project_id = ? ORDER BY start_date, name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(name, color)` of the project's labels.
pub async fn project_labels(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT name, color FROM labels WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(name, description, due date, app type name)` of the project's milestones.
pub type MilestoneRow = (String, Option<String>, Option<String>, Option<String>);

pub async fn project_milestones(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<MilestoneRow>> {
    sqlx::query_as(
        "SELECT m.name, m.description, m.due_date, a.name FROM milestones m \
         LEFT JOIN app_types a ON a.id = m.app_type_id WHERE m.project_id = ? ORDER BY m.name, m.id",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(name, color)` of the project's app types.
pub async fn project_app_types(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as("SELECT name, color FROM app_types WHERE project_id = ? ORDER BY name, id")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(task id, related task id, kind)` of the relations between live tasks of the project, oldest first
/// (`projectRelations`).
pub async fn project_relations(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, String)>> {
    // -- dialect: sqlite (rowid breaks ties of one millisecond)
    sqlx::query_as(
        "SELECT r.task_id, r.related_task_id, r.kind FROM task_relations r \
         JOIN tasks t ON t.id = r.task_id JOIN tasks o ON o.id = r.related_task_id \
         WHERE t.project_id = ? AND t.deleted_at IS NULL AND o.project_id = ? AND o.deleted_at IS NULL \
         ORDER BY r.created_at, r.rowid",
    )
    .bind(project_id)
    .bind(project_id)
    .fetch_all(conn)
    .await
}
