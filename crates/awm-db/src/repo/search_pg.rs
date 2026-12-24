//! The keyword query on PostgreSQL (docs/plans/postgres-schema.md, section 10): `search_docs.tsv` and `ts_rank` where
//! SQLite has `search_index` and bm25. Same matching rule (every word a prefix), same hit shape; the order differs.

use super::search::{DATE_EXPR, Filters, HitRow, json_list};
use super::search_marks::{overlay, snippet};
use crate::Conn;

/// ts_rank weights {D, C, B, A}: title (A) over text (B). 2.5 to 1 came closest to the bm25 order in the quality test.
const WEIGHTS: &str = "{0,0,0.4,1}";
/// ts_rank normalisation: divide by 1 + log(length), so that a long document does not win by its size.
const NORMALISATION: u32 = 1;
const SNIPPET_WORDS: usize = 16;

/// The user's words as `to_tsquery` texts, the twin of `fts_query`: every word a prefix, punctuation inside a word a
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

/// The hits of `terms` (from [`ts_terms`]; all of them, or any with `any_word`), best first, with the same left-out rows
/// as the SQLite query. ts_rank knows nothing about how rare a word is, so each term's rank is weighted by the bm25
/// idf: without it, "the" counts as much as the one word that matters in a long `related` query.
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

#[cfg(test)]
mod tests;
