//! Queries of the `task-queries` service (`services/task-queries.ts`): the read helpers behind `TaskDetail`. Tables
//! that other services own (note entries, comments, documents, questions, checks, reactions) are read here with the
//! same SQL Node's task-queries / forDetail functions use, so a later port of those services does not change rows.

use crate::rows::{
    ActivityRow, CommitMetaRow, NoteEntriesRow, PrStatusesRow, QuestionsRow, ReactionsRow,
    TaskChecksRow, TaskCommentsRow, TaskPrSourcesRow,
};
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// The task key of the outer `tasks t` row (`taskKeySql`).
macro_rules! key_sql {
    () => {
        "(SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number"
    };
}

/// `(id, key, title, status)` of a task (`TaskRef`).
pub type RefRow = (String, Option<String>, String, String);

// --- refs and small lists

/// `(project_id, deleted_at)` of the task (`mustGetLiveTaskRef`); `None` for an unknown id.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `(task_id, deleted_at)` of the subtask (`assertLiveSubtaskOf`); `None` for an unknown id.
pub async fn subtask_ref(
    conn: &mut SqliteConnection,
    subtask_id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT task_id, deleted_at FROM subtasks WHERE id = ?")
        .bind(subtask_id)
        .fetch_optional(conn)
        .await
}

/// Milestone names, sorted (`milestoneNamesOf`).
pub async fn milestone_names_of(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM milestones WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Label names, sorted (`labelNamesOf`).
pub async fn label_names_of(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM labels WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// App type names, sorted (`appTypeNamesOf`).
pub async fn app_type_names_of(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM app_types WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Task template names, sorted (`templateNamesOf`).
pub async fn template_names_of(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM task_templates WHERE project_id = ? ORDER BY name")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// Names of the active users, sorted case-insensitively (`activeUserNames`).
pub async fn active_user_names(conn: &mut SqliteConnection) -> R<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM users WHERE deactivated_at IS NULL ORDER BY lower(name)")
        .fetch_all(conn)
        .await
}

// --- summary

/// The task's stored summary column (raw JSON text); outer `None` for an unknown task (`rawSummaryOf`).
pub async fn raw_summary(conn: &mut SqliteConnection, task_id: &str) -> R<Option<Option<String>>> {
    sqlx::query_scalar("SELECT summary FROM tasks WHERE id = ?")
        .bind(task_id)
        .fetch_optional(conn)
        .await
}

/// `(id, title, status, summary)` of a task with a handoff.
pub type BriefRow = (String, String, String, String);

/// Live tasks of the project with a valid stored summary, newest handoff first (`recentHandoffs`).
pub async fn recent_handoff_rows(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> R<Vec<BriefRow>> {
    // -- dialect: sqlite (json_valid / json_extract, rowid breaks ties)
    sqlx::query_as(
        "SELECT id, title, status, summary FROM tasks WHERE project_id = ? AND deleted_at IS NULL \
         AND summary IS NOT NULL AND json_valid(summary) \
         ORDER BY json_extract(summary, '$.createdAt') DESC, rowid DESC LIMIT ?",
    )
    .bind(project_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Live prerequisites of the task that have a summary, insertion order (`dependencyHandoffs`).
pub async fn dependency_handoff_rows(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<BriefRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT t.id, t.title, t.status, t.summary FROM task_dependencies d \
         JOIN tasks t ON t.id = d.depends_on_task_id \
         WHERE d.task_id = ? AND t.deleted_at IS NULL AND t.summary IS NOT NULL ORDER BY d.created_at, d.rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

// --- PRs and commits

/// The cached status of one PR URL (`prStatusesOf`).
pub async fn pr_status(conn: &mut SqliteConnection, url: &str) -> R<Option<PrStatusesRow>> {
    sqlx::query_as("SELECT * FROM pr_statuses WHERE url = ?")
        .bind(url)
        .fetch_optional(conn)
        .await
}

/// Link sources of the task's still linked PRs (rows without `removed_at`; `prSourcesOf`).
pub async fn pr_sources(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<TaskPrSourcesRow>> {
    sqlx::query_as("SELECT * FROM task_pr_sources WHERE task_id = ? AND removed_at IS NULL")
        .bind(task_id)
        .fetch_all(conn)
        .await
}

/// `(state, checks)` rollup of the task's linked PRs (CONTRACT "PR status"; the SQL of `queryTasks`).
pub async fn pr_rollup(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<(Option<String>, Option<String>)> {
    // -- dialect: sqlite (json_valid / json_each over the stored `prs` array)
    let state: Option<String> = sqlx::query_scalar(
        "SELECT CASE WHEN json_valid(t.prs) AND t.prs <> '[]' THEN (SELECT CASE \
         WHEN SUM(ps.state = 'open') > 0 THEN 'open' \
         WHEN SUM(ps.state = 'draft') > 0 THEN 'draft' \
         WHEN SUM(ps.state = 'merged') > 0 THEN 'merged' \
         WHEN COUNT(*) > 0 THEN 'closed' END \
         FROM json_each(t.prs) AS j JOIN pr_statuses AS ps ON ps.url = j.value WHERE ps.checked_at IS NOT NULL) END \
         FROM tasks t WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(&mut *conn)
    .await?
    .flatten();
    // -- dialect: sqlite (json_valid / json_each over the stored `prs` array)
    let checks: Option<String> = sqlx::query_scalar(
        "SELECT CASE WHEN json_valid(t.prs) AND t.prs <> '[]' THEN (SELECT CASE \
         MAX(CASE ps.checks WHEN 'failure' THEN 3 WHEN 'pending' THEN 2 WHEN 'success' THEN 1 ELSE 0 END) \
         WHEN 3 THEN 'failure' WHEN 2 THEN 'pending' WHEN 1 THEN 'success' WHEN 0 THEN 'none' END \
         FROM json_each(t.prs) AS j JOIN pr_statuses AS ps ON ps.url = j.value \
         WHERE ps.checked_at IS NOT NULL AND ps.state IN ('open', 'draft')) END \
         FROM tasks t WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await?
    .flatten();
    Ok((state, checks))
}

/// Commit metadata rows of the project whose SHA starts with `head` (7 chars; `commitMetaOf`).
pub async fn commit_meta_by_head(
    conn: &mut SqliteConnection,
    project_id: &str,
    head: &str,
) -> R<Vec<CommitMetaRow>> {
    sqlx::query_as(
        "SELECT * FROM commit_meta WHERE project_id = ? AND substr(sha, 1, 7) = ? ORDER BY sha",
    )
    .bind(project_id)
    .bind(head)
    .fetch_all(conn)
    .await
}

pub async fn commit_meta(
    conn: &mut SqliteConnection,
    project_id: &str,
    sha: &str,
) -> R<Option<CommitMetaRow>> {
    sqlx::query_as("SELECT * FROM commit_meta WHERE project_id = ? AND sha = ?")
        .bind(project_id)
        .bind(sha)
        .fetch_optional(conn)
        .await
}

pub async fn insert_commit_meta(conn: &mut SqliteConnection, r: &CommitMetaRow) -> R<()> {
    sqlx::query(
        "INSERT INTO commit_meta (project_id, sha, subject, author, author_login, committed_at, source, fetched_at, \
         error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.project_id)
    .bind(&r.sha)
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update_commit_meta(conn: &mut SqliteConnection, r: &CommitMetaRow) -> R<()> {
    sqlx::query(
        "UPDATE commit_meta SET subject = ?, author = ?, author_login = ?, committed_at = ?, source = ?, \
         fetched_at = ?, error = ? WHERE project_id = ? AND sha = ?",
    )
    .bind(&r.subject)
    .bind(&r.author)
    .bind(&r.author_login)
    .bind(&r.committed_at)
    .bind(&r.source)
    .bind(&r.fetched_at)
    .bind(&r.error)
    .bind(&r.project_id)
    .bind(&r.sha)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- checks, relations, questions

/// The task's checks, newest first, at most `limit` (`checksOf`).
pub async fn checks_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: i64,
) -> R<Vec<TaskChecksRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM task_checks WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// A relation seen from the task: `(id, key, title, status, kind, created_at, rowid)` of the other task.
pub type RelationRow = (String, Option<String>, String, String, String, String, i64);

/// Relations the task owns, the other task live (`relationRefs`, outgoing half).
pub async fn relations_outgoing(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RelationRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        ", t.title, t.status, r.kind, r.created_at, r.rowid FROM task_relations r \
         JOIN tasks t ON t.id = r.related_task_id WHERE r.task_id = ? AND t.deleted_at IS NULL"
    ))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Relations pointing at the task, the other task live (`relationRefs`, incoming half).
pub async fn relations_incoming(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<RelationRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        ", t.title, t.status, r.kind, r.created_at, r.rowid FROM task_relations r \
         JOIN tasks t ON t.id = r.task_id WHERE r.related_task_id = ? AND t.deleted_at IS NULL"
    ))
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// A question with the names `queryQuestions` joins in.
pub struct QuestionJoined {
    pub question: QuestionsRow,
    pub asked_by_name: Option<String>,
    pub to_user_name: Option<String>,
    pub answered_by_user_name: Option<String>,
}

/// The task's questions, newest first (`questionsOf`).
pub async fn questions_of(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<QuestionJoined>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    let rows = sqlx::query(
        "SELECT questions.*, a.name AS asked_by_name, tu.name AS to_user_name, au.name AS answered_by_user_name \
         FROM questions LEFT JOIN agents a ON a.id = questions.asked_by_agent_id \
         LEFT JOIN users tu ON tu.id = questions.to_user_id \
         LEFT JOIN users au ON au.id = questions.answered_by_user_id \
         WHERE questions.task_id = ? ORDER BY questions.created_at DESC, questions.rowid DESC",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|r| {
            Ok(QuestionJoined {
                question: QuestionsRow::from_row(r)?,
                asked_by_name: r.try_get("asked_by_name")?,
                to_user_name: r.try_get("to_user_name")?,
                answered_by_user_name: r.try_get("answered_by_user_name")?,
            })
        })
        .collect()
}

// --- note entries, comments, documents (TaskDetail `forDetail` reads)

/// The newest `limit` visible note entries of the task (those of trashed subtasks are hidden), newest first.
pub async fn note_entries_page(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: i64,
) -> R<Vec<NoteEntriesRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT note_entries.* FROM note_entries LEFT JOIN subtasks ON subtasks.id = note_entries.subtask_id \
         WHERE note_entries.task_id = ? AND subtasks.deleted_at IS NULL \
         ORDER BY note_entries.created_at DESC, note_entries.rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Number of visible note entries of the task.
pub async fn note_entries_total(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM note_entries LEFT JOIN subtasks ON subtasks.id = note_entries.subtask_id \
         WHERE note_entries.task_id = ? AND subtasks.deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// The newest `limit` not-deleted comments of the task, newest first.
pub async fn comments_page(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: i64,
) -> R<Vec<TaskCommentsRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM task_comments WHERE task_id = ? AND deleted_at IS NULL \
         ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(task_id)
    .bind(limit)
    .fetch_all(conn)
    .await
}

/// Number of not-deleted comments of the task.
pub async fn comments_total(conn: &mut SqliteConnection, task_id: &str) -> R<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM task_comments WHERE task_id = ? AND deleted_at IS NULL",
    )
    .bind(task_id)
    .fetch_one(conn)
    .await
}

/// `(target_kind, target_id, target_name)` mentions of a comment, in insertion order.
pub async fn comment_mentions(
    conn: &mut SqliteConnection,
    comment_id: &str,
) -> R<Vec<(String, String, String)>> {
    // -- dialect: sqlite (rowid = insertion order)
    sqlx::query_as(
        "SELECT target_kind, target_id, target_name FROM comment_mentions WHERE comment_id = ? ORDER BY rowid",
    )
    .bind(comment_id)
    .fetch_all(conn)
    .await
}

/// The reactions on a comment, oldest first.
pub async fn comment_reactions(
    conn: &mut SqliteConnection,
    comment_id: &str,
) -> R<Vec<ReactionsRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM reactions WHERE target_kind = 'comment' AND target_id = ? ORDER BY created_at, rowid",
    )
    .bind(comment_id)
    .fetch_all(conn)
    .await
}

/// A document without its content.
pub struct DocumentMetaRow {
    pub id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub name: String,
    pub size: i64,
    pub version: i64,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Visible documents of the task: its own and those of its live subtasks (task-level first, then by subtask id and name).
pub async fn document_metas(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<DocumentMetaRow>> {
    let rows = sqlx::query(
        "SELECT d.id, d.task_id, d.subtask_id, d.name, d.size, d.version, d.agent_id, d.agent_name, d.user_id, \
         d.user_name, d.created_at, d.updated_at FROM task_documents d LEFT JOIN subtasks s ON s.id = d.subtask_id \
         WHERE d.task_id = ? AND s.deleted_at IS NULL ORDER BY d.subtask_id, d.name",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|r| {
            Ok(DocumentMetaRow {
                id: r.try_get("id")?,
                task_id: r.try_get("task_id")?,
                subtask_id: r.try_get("subtask_id")?,
                name: r.try_get("name")?,
                size: r.try_get("size")?,
                version: r.try_get("version")?,
                agent_id: r.try_get("agent_id")?,
                agent_name: r.try_get("agent_name")?,
                user_id: r.try_get("user_id")?,
                user_name: r.try_get("user_name")?,
                created_at: r.try_get("created_at")?,
                updated_at: r.try_get("updated_at")?,
            })
        })
        .collect()
}

// --- actual time

/// The task-level activity rows the status replay of the actual time reads (oldest first).
pub async fn task_time_rows(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM activity WHERE task_id = ? AND subtask_id IS NULL AND type IN ('task.created', \
         'task.status_changed', 'task.claimed', 'task.released', 'task.deleted', 'task.restored') \
         ORDER BY created_at, rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// The subtask-level activity rows the replay of the subtasks' actual time reads (oldest first).
pub async fn subtask_time_rows(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<ActivityRow>> {
    // -- dialect: sqlite (rowid breaks created_at ties)
    sqlx::query_as(
        "SELECT * FROM activity WHERE task_id = ? AND subtask_id IS NOT NULL AND type IN ('subtask.created', \
         'subtask.status_changed', 'subtask.deleted', 'subtask.restored') ORDER BY created_at, rowid",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await
}

/// Summed measured effort seconds of the task's live subtasks; `None` when none has effort.
pub async fn effort_seconds(conn: &mut SqliteConnection, task_id: &str) -> R<Option<f64>> {
    // -- dialect: sqlite (json_extract)
    sqlx::query_scalar(
        "SELECT CAST(sum(json_extract(effort, '$.seconds')) AS REAL) FROM subtasks \
         WHERE task_id = ? AND deleted_at IS NULL AND effort IS NOT NULL GROUP BY task_id",
    )
    .bind(task_id)
    .fetch_optional(conn)
    .await
    .map(Option::flatten)
}

// --- app type inheritance

/// The app type id the task inherits from its nearest live typed ancestor (an epic); `None` when none, or the chain
/// hits a trashed task. Only meaningful for a task without an own type.
pub async fn epic_app_type_id(
    conn: &mut SqliteConnection,
    task_id: &str,
    max_depth: i64,
) -> R<Option<String>> {
    sqlx::query_scalar(
        "WITH RECURSIVE anc(id, d) AS (SELECT parent_id, 1 FROM tasks WHERE id = ? \
         UNION ALL SELECT p.parent_id, anc.d + 1 FROM tasks p JOIN anc ON p.id = anc.id \
         WHERE p.deleted_at IS NULL AND p.app_type_id IS NULL AND anc.d < ?) \
         SELECT p.app_type_id FROM anc JOIN tasks p ON p.id = anc.id \
         WHERE p.deleted_at IS NULL AND p.app_type_id IS NOT NULL ORDER BY anc.d LIMIT 1",
    )
    .bind(task_id)
    .bind(max_depth)
    .fetch_optional(conn)
    .await
}

/// App type of a milestone; `None` when none.
pub async fn milestone_app_type_id(
    conn: &mut SqliteConnection,
    milestone_id: &str,
) -> R<Option<String>> {
    sqlx::query_scalar("SELECT app_type_id FROM milestones WHERE id = ?")
        .bind(milestone_id)
        .fetch_optional(conn)
        .await
        .map(Option::flatten)
}

/// `(name, color)` of an app type.
pub async fn app_type_ref(conn: &mut SqliteConnection, id: &str) -> R<Option<(String, String)>> {
    sqlx::query_as("SELECT name, color FROM app_types WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

mod list;
pub use list::*;
