//! Queries of the `search` service (`services/search.ts`), keyword path only: the FTS5 table `search_index` and its
//! `search_docs` mirror. No embeddings (ADR-8): `search_vec` is never read or written here.

use sqlx::sqlite::SqliteRow;
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// bm25 column weights of `search_index` (title, body): a hit in a title ranks well above one in the text.
const TITLE_WEIGHT: u32 = 10;
const BODY_WEIGHT: u32 = 1;
/// Tokens around a match in `snippet`.
const SNIPPET_TOKENS: u32 = 16;

/// One hit before the alert data and the `archived` flag are added (Node `HitRow`).
#[derive(Debug, Clone, PartialEq)]
pub struct HitRow {
    pub kind: String,
    pub id: String,
    pub project_id: String,
    pub project_name: String,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    pub task_key: Option<String>,
    pub task_status: Option<String>,
    pub archived_at: Option<String>,
    pub title: String,
    pub snippet: String,
    pub from_name: Option<String>,
    pub date: Option<String>,
}

impl<'r> FromRow<'r, SqliteRow> for HitRow {
    fn from_row(r: &'r SqliteRow) -> R<Self> {
        Ok(Self {
            kind: r.try_get("kind")?,
            id: r.try_get("id")?,
            project_id: r.try_get("projectId")?,
            project_name: r.try_get("projectName")?,
            task_id: r.try_get("taskId")?,
            task_title: r.try_get("taskTitle")?,
            task_key: r.try_get("taskKey")?,
            task_status: r.try_get("taskStatus")?,
            archived_at: r.try_get("archivedAt")?,
            title: r.try_get("title")?,
            snippet: r.try_get("snippet")?,
            from_name: r.try_get("fromName")?,
            date: r.try_get("date")?,
        })
    }
}

/// Task data added to every hit that has a task (Node `AlertRow`).
#[derive(Debug, Clone, PartialEq)]
pub struct AlertRow {
    pub id: String,
    pub status: String,
    pub due_date: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub last_seen_at: Option<String>,
    pub stale_at: Option<String>,
    pub open_questions: i64,
}

impl<'r> FromRow<'r, SqliteRow> for AlertRow {
    fn from_row(r: &'r SqliteRow) -> R<Self> {
        Ok(Self {
            id: r.try_get("id")?,
            status: r.try_get("status")?,
            due_date: r.try_get("dueDate")?,
            agent_id: r.try_get("agentId")?,
            agent_name: r.try_get("agentName")?,
            last_seen_at: r.try_get("lastSeenAt")?,
            stale_at: r.try_get("staleAt")?,
            open_questions: r.try_get("openQuestions")?,
        })
    }
}

/// The filters shared by every query: the project, the visible project ids (None = all), the kinds (None = all).
#[derive(Debug, Clone, Default)]
pub struct Filters {
    pub project_id: Option<String>,
    pub visible: Option<Vec<String>>,
    pub kinds: Option<Vec<String>>,
}

fn json_list(v: &Option<Vec<String>>) -> Option<String> {
    v.as_ref()
        .map(|l| serde_json::to_string(l).unwrap_or_else(|_| "[]".into()))
}

/// Own write time of a doc's source row (`SearchHit.date`).
pub(super) const DATE_EXPR: &str = "CASE d.kind
      WHEN 'task' THEN t.updated_at
      WHEN 'handoff' THEN t.updated_at
      WHEN 'subtask' THEN s.updated_at
      WHEN 'message' THEN m.created_at
      WHEN 'comment' THEN COALESCE(c.edited_at, c.created_at)
      WHEN 'note' THEN (SELECT created_at FROM note_entries WHERE id = d.ref_id)
      WHEN 'project_notes' THEN (SELECT updated_at FROM project_notes WHERE project_id = d.ref_id)
      WHEN 'decision' THEN (SELECT updated_at FROM decisions WHERE id = d.ref_id)
      WHEN 'document' THEN (SELECT updated_at FROM task_documents WHERE id = d.ref_id)
      WHEN 'field' THEN (SELECT updated_at FROM task_field_values WHERE task_id = d.task_id AND field_id || ':' || task_id = d.ref_id)
    END";

/// FTS match: `?1` mark start, `?2` mark end, `?3` match, `?4` project, `?5` visible (JSON), `?6` kinds (JSON), `?7` limit.
/// Deleted tasks, subtasks and documents of deleted subtasks are left out; archived tasks are kept (flagged).
pub async fn fts(
    conn: &mut SqliteConnection,
    start: &str,
    end: &str,
    match_: &str,
    f: &Filters,
    limit: i64,
) -> R<Vec<HitRow>> {
    // -- dialect: sqlite (FTS5 MATCH / highlight / snippet / bm25, json_each)
    let sql = format!(
        "SELECT d.kind AS kind, d.ref_id AS id, d.project_id AS projectId, p.name AS projectName, d.task_id AS taskId,
      t.title AS taskTitle, tp.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      CASE WHEN d.kind = 'message' THEN m.from_name WHEN d.kind = 'comment' THEN COALESCE(c.agent_name, c.user_name) END AS fromName, {DATE_EXPR} AS date,
      highlight(search_index, 0, ?1, ?2) AS title,
      snippet(search_index, 1, ?1, ?2, '…', {SNIPPET_TOKENS}) AS snippet
    FROM search_index
    JOIN search_docs d ON d.id = search_index.rowid
    JOIN projects p ON p.id = d.project_id
    LEFT JOIN tasks t ON t.id = d.task_id
    LEFT JOIN projects tp ON tp.id = t.project_id
    LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
    LEFT JOIN messages m ON d.kind = 'message' AND m.id = d.ref_id
    LEFT JOIN task_comments c ON d.kind = 'comment' AND c.id = d.ref_id
    WHERE search_index MATCH ?3
      AND (d.task_id IS NULL OR t.deleted_at IS NULL)
      AND (s.id IS NULL OR s.deleted_at IS NULL)
      AND NOT (d.kind = 'document' AND EXISTS (
        SELECT 1 FROM task_documents td JOIN subtasks ds ON ds.id = td.subtask_id
        WHERE td.id = d.ref_id AND ds.deleted_at IS NOT NULL))
      AND (?4 IS NULL OR d.project_id = ?4)
      AND (?5 IS NULL OR d.project_id IN (SELECT value FROM json_each(?5)))
      AND (?6 IS NULL OR d.kind IN (SELECT value FROM json_each(?6)))
    ORDER BY bm25(search_index, {TITLE_WEIGHT}, {BODY_WEIGHT})
    LIMIT ?7"
    );
    // Only constants are formatted into the statement; every value is bound.
    sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(start)
        .bind(end)
        .bind(match_)
        .bind(&f.project_id)
        .bind(json_list(&f.visible))
        .bind(json_list(&f.kinds))
        .bind(limit)
        .fetch_all(conn)
        .await
}

const EXACT_TASK: &str = "SELECT 'task' AS kind, t.id AS id, t.project_id AS projectId, p.name AS projectName, t.id AS taskId,
      t.title AS taskTitle, p.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      t.title AS title, '' AS snippet, NULL AS fromName, t.updated_at AS date
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.deleted_at IS NULL AND (?1 IS NULL OR t.project_id = ?1)
      AND (?2 IS NULL OR t.project_id IN (SELECT value FROM json_each(?2)))";

/// The live task named by its id.
pub async fn task_by_id(conn: &mut SqliteConnection, id: &str, f: &Filters) -> R<Vec<HitRow>> {
    // -- dialect: sqlite (json_each)
    sqlx::query_as(sqlx::AssertSqlSafe(format!("{EXACT_TASK} AND t.id = ?3")))
        .bind(&f.project_id)
        .bind(json_list(&f.visible))
        .bind(id)
        .fetch_all(conn)
        .await
}

/// The live task named by its key (`AWM-12`; the project key matches in any case).
pub async fn task_by_key(
    conn: &mut SqliteConnection,
    key: &str,
    number: i64,
    f: &Filters,
) -> R<Vec<HitRow>> {
    // -- dialect: sqlite (COLLATE NOCASE, json_each)
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{EXACT_TASK} AND p.key = ?3 COLLATE NOCASE AND t.number = ?4"
    )))
    .bind(&f.project_id)
    .bind(json_list(&f.visible))
    .bind(key)
    .bind(number)
    .fetch_all(conn)
    .await
}

/// Alert data of the tasks `ids`.
pub async fn alerts(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<AlertRow>> {
    // -- dialect: sqlite (json_each)
    sqlx::query_as(
        "SELECT t.id AS id, t.status AS status, t.due_date AS dueDate,
      a.id AS agentId, a.name AS agentName, a.last_seen_at AS lastSeenAt, a.stale_at AS staleAt,
      (SELECT count(*) FROM questions q WHERE q.task_id = t.id AND q.status = 'open') AS openQuestions
    FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id
    WHERE t.id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(ids).unwrap_or_else(|_| "[]".into()))
    .fetch_all(conn)
    .await
}
