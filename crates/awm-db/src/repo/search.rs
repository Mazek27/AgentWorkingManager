//! Queries of the `search` service, keyword path only (docs/plans/postgres-schema.md, section 10): `search_docs.tsv`
//! and `ts_rank`. No embeddings (ADR-8).

use super::search_marks::{overlay, snippet};
use crate::Conn;
use crate::cols::Cols;
use sqlx::FromRow;

type R<T> = Result<T, sqlx::Error>;

/// ts_rank weights {D, C, B, A}: title (A) over text (B). 2.5 to 1 came closest to a bm25 order in the quality test.
const WEIGHTS: &str = "{0,0,0.4,1}";
/// ts_rank normalisation: divide by 1 + log(length), so that a long document does not win by its size.
const NORMALISATION: u32 = 1;
const SNIPPET_WORDS: usize = 16;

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

impl<'r, C: Cols> FromRow<'r, C> for HitRow {
    fn from_row(r: &'r C) -> R<Self> {
        Ok(Self {
            kind: r.col("kind")?,
            id: r.col("id")?,
            project_id: r.col("projectId")?,
            project_name: r.col("projectName")?,
            task_id: r.col("taskId")?,
            task_title: r.col("taskTitle")?,
            task_key: r.col("taskKey")?,
            task_status: r.col("taskStatus")?,
            archived_at: r.col("archivedAt")?,
            title: r.col("title")?,
            snippet: r.col("snippet")?,
            from_name: r.col("fromName")?,
            date: r.col("date")?,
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

impl<'r, C: Cols> FromRow<'r, C> for AlertRow {
    fn from_row(r: &'r C) -> R<Self> {
        Ok(Self {
            id: r.col("id")?,
            status: r.col("status")?,
            due_date: r.col("dueDate")?,
            agent_id: r.col("agentId")?,
            agent_name: r.col("agentName")?,
            last_seen_at: r.col("lastSeenAt")?,
            stale_at: r.col("staleAt")?,
            open_questions: r.col("openQuestions")?,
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
const DATE_EXPR: &str = "CASE d.kind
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

/// The user's words as `to_tsquery` texts, every word a prefix, punctuation inside a word a
/// phrase. Empty when no word is left.
pub fn ts_terms(q: &str) -> Vec<String> {
    q.split(|c: char| c.is_whitespace() || c == '\u{feff}')
        .filter_map(|word| {
            // Quotes and backslashes are ASCII punctuation, so no part can leave its quotes.
            let parts: Vec<String> = word
                .split(|c: char| c.is_ascii_punctuation() || c.is_control())
                .filter(|p| p.chars().any(char::is_alphanumeric))
                .map(|p| format!("'{p}'"))
                .collect();
            (!parts.is_empty()).then(|| format!("({}:*)", parts.join(" <-> ")))
        })
        .collect()
}

/// The hits of `terms` (from [`ts_terms`]; all of them, or any with `any_word`), best first. Deleted tasks,
/// subtasks and documents of deleted subtasks are left out; archived tasks are kept (flagged). ts_rank knows nothing
/// about how rare a word is, so each term's rank is weighted by the bm25 idf: without it, "the" counts as much as the
/// one word that matters in a long `related` query.
pub async fn fts(
    conn: &mut Conn,
    start: char,
    end: char,
    terms: &[String],
    any_word: bool,
    f: &Filters,
    limit: i64,
) -> Result<Vec<HitRow>, sqlx::Error> {
    // Headlines are built for the hits that are returned only.
    let sql = format!(
        "WITH q AS (SELECT to_tsquery('awm_search', ?1) AS q),
    n AS (SELECT count(*)::float8 AS docs FROM search_docs),
    terms AS MATERIALIZED (
      SELECT x.q, ln(1 + (n.docs - df.df + 0.5) / (df.df + 0.5)) AS idf
      FROM n, jsonb_array_elements_text(?7::jsonb) AS w(word)
      CROSS JOIN LATERAL (SELECT to_tsquery('awm_search', w.word) AS q) x
      CROSS JOIN LATERAL (SELECT count(*)::float8 AS df FROM search_docs s WHERE s.tsv @@ x.q) df),
    top AS (
      SELECT d.id, (SELECT sum(ts_rank('{WEIGHTS}'::real[], d.tsv, terms.q, {NORMALISATION}) * terms.idf)
        FROM terms WHERE d.tsv @@ terms.q) AS rank
      FROM q, search_docs d
      JOIN projects p ON p.id = d.project_id
      LEFT JOIN tasks t ON t.id = d.task_id
      LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
      WHERE d.tsv @@ q.q
        AND (d.task_id IS NULL OR t.deleted_at IS NULL)
        AND (s.id IS NULL OR s.deleted_at IS NULL)
        AND NOT (d.kind = 'document' AND EXISTS (
          SELECT 1 FROM task_documents td JOIN subtasks ds ON ds.id = td.subtask_id
          WHERE td.id = d.ref_id AND ds.deleted_at IS NOT NULL))
        AND (?3::text IS NULL OR d.project_id = ?3)
        AND (?4::jsonb IS NULL OR d.project_id IN (SELECT jsonb_array_elements_text(?4::jsonb)))
        AND (?5::jsonb IS NULL OR d.kind IN (SELECT jsonb_array_elements_text(?5::jsonb)))
      ORDER BY rank DESC, d.id
      LIMIT ?6)
    SELECT d.kind AS kind, d.ref_id AS id, d.project_id AS \"projectId\", p.name AS \"projectName\",
      d.task_id AS \"taskId\", t.title AS \"taskTitle\", tp.key || '-' || t.number AS \"taskKey\",
      t.status AS \"taskStatus\", t.archived_at AS \"archivedAt\",
      CASE WHEN d.kind = 'message' THEN m.from_name WHEN d.kind = 'comment' THEN COALESCE(c.agent_name, c.user_name) END AS \"fromName\",
      {DATE_EXPR} AS date, d.title AS title, d.body AS body,
      ts_headline('awm_search', awm_search_text(d.title), q.q, ?2) AS title_marked,
      ts_headline('awm_search', awm_search_text(left(d.body, 300000)), q.q, ?2) AS body_marked
    FROM top CROSS JOIN q
    JOIN search_docs d ON d.id = top.id
    JOIN projects p ON p.id = d.project_id
    LEFT JOIN tasks t ON t.id = d.task_id
    LEFT JOIN projects tp ON tp.id = t.project_id
    LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
    LEFT JOIN messages m ON d.kind = 'message' AND m.id = d.ref_id
    LEFT JOIN task_comments c ON d.kind = 'comment' AND c.id = d.ref_id
    ORDER BY top.rank DESC, d.id"
    );
    // Only constants are formatted into the statement; every value is bound.
    let rows = crate::query(sqlx::AssertSqlSafe(sql))
        .bind(terms.join(if any_word { " | " } else { " & " }))
        .bind(format!(
            "HighlightAll=true, StartSel=\"{start}\", StopSel=\"{end}\""
        ))
        .bind(&f.project_id)
        .bind(json_list(&f.visible))
        .bind(json_list(&f.kinds))
        .bind(limit)
        .bind(json_list(&Some(terms.to_vec())))
        .fetch_all(conn)
        .await?;
    rows.iter()
        .map(|r| {
            let title: String = r.try_get("title")?;
            let body: String = r.try_get("body")?;
            let body = overlay(&body, &r.try_get::<String>("body_marked")?, start, end);
            Ok(HitRow {
                kind: r.try_get("kind")?,
                id: r.try_get("id")?,
                project_id: r.try_get("projectId")?,
                project_name: r.try_get("projectName")?,
                task_id: r.try_get("taskId")?,
                task_title: r.try_get("taskTitle")?,
                task_key: r.try_get("taskKey")?,
                task_status: r.try_get("taskStatus")?,
                archived_at: r.try_get("archivedAt")?,
                title: overlay(&title, &r.try_get::<String>("title_marked")?, start, end),
                snippet: snippet(&body, start, end, SNIPPET_WORDS),
                from_name: r.try_get("fromName")?,
                date: r.try_get("date")?,
            })
        })
        .collect()
}

const EXACT_TASK: &str = "SELECT 'task' AS kind, t.id AS id, t.project_id AS \"projectId\", p.name AS \"projectName\", t.id AS \"taskId\",
      t.title AS \"taskTitle\", p.key || '-' || t.number AS \"taskKey\", t.status AS \"taskStatus\", t.archived_at AS \"archivedAt\",
      t.title AS title, '' AS snippet, NULL AS \"fromName\", t.updated_at AS date
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.deleted_at IS NULL AND (?1 IS NULL OR t.project_id = ?1)
      AND (?2 IS NULL OR t.project_id IN ";

fn exact_task(rest: &str) -> sqlx::AssertSqlSafe<String> {
    sqlx::AssertSqlSafe(format!(
        "{EXACT_TASK}(SELECT jsonb_array_elements_text(?2::jsonb))) AND {rest}"
    ))
}

/// The live task named by its id.
pub async fn task_by_id(conn: &mut Conn, id: &str, f: &Filters) -> R<Vec<HitRow>> {
    crate::query_as(exact_task("t.id = ?3"))
        .bind(&f.project_id)
        .bind(json_list(&f.visible))
        .bind(id)
        .fetch_all(conn)
        .await
}

/// The live task named by its key (`AWM-12`; the project key matches in any case).
pub async fn task_by_key(conn: &mut Conn, key: &str, number: i64, f: &Filters) -> R<Vec<HitRow>> {
    // `lower` under "C" folds ASCII only.
    let rest = "lower(p.key) = lower(?3 COLLATE \"C\") AND t.number = ?4";
    crate::query_as(exact_task(rest))
        .bind(&f.project_id)
        .bind(json_list(&f.visible))
        .bind(key)
        .bind(number)
        .fetch_all(conn)
        .await
}

/// Alert data of the tasks `ids`.
pub async fn alerts(conn: &mut Conn, ids: &[String]) -> R<Vec<AlertRow>> {
    crate::query_as(
        "SELECT t.id AS id, t.status AS status, t.due_date AS \"dueDate\",
      a.id AS \"agentId\", a.name AS \"agentName\", a.last_seen_at AS \"lastSeenAt\", a.stale_at AS \"staleAt\",
      (SELECT count(*) FROM questions q WHERE q.task_id = t.id AND q.status = 'open') AS \"openQuestions\"
    FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id
    WHERE t.id IN (SELECT jsonb_array_elements_text(?::jsonb))",
    )
        .bind(serde_json::to_string(ids).unwrap_or_else(|_| "[]".into()))
        .fetch_all(conn)
        .await
}

#[cfg(test)]
mod tests;
