//! Global search (`services/search.ts`, CONTRACT "Search"), keyword path only: an FTS5 query over `search_index` (PostgreSQL:
//! `search_docs.tsv`), which triggers keep in sync with tasks, handoffs, subtasks, notes, comments, messages, project notes, decisions,
//! documents and text field values. Pure read: no activity, no events. SQL lives in `awm_db::repo::search`.
//!
//! No embeddings (ADR-8): the Rust server answers as Node started with `AWM_EMBED=off`. `search_hybrid` is the
//! keyword search (`mode: "fts"`), never a vector query, and `search_vec` is never touched.

use super::access::VisibleProjects;
use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use awm_db::repo::search::{self as repo, AlertRow, Filters, HitRow};
use awm_db::repo::search_pg;
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::Status;
use awm_shared::model_d::{
    NOT_ORPHANABLE_STATUSES, SEARCH_MARK_END, SEARCH_MARK_START, SEARCH_QUERY_MAX, SearchHit,
    SearchHitAgent, SearchKind, SearchMode, SearchQuery, SearchResult,
};
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// `related` (claim_task / create_task): hits kept, and the search limit before the exclusion.
pub const RELATED_LIMIT: usize = 5;
const RELATED_SEARCH_LIMIT: u32 = 10;

/// JS `/[\p{L}\p{N}]/u` exactly (`char::is_alphanumeric` also accepts combining marks).
fn has_letter_or_digit() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"[\p{L}\p{N}]").expect("static pattern"))
}

/// The user's words as an FTS5 query: every word must match (AND), each as a quoted prefix (`"word"*`), so FTS5 syntax
/// in the input is plain text. Words without a letter or digit are dropped. `None` when no word is left. `any_word`
/// matches any word instead (bm25 still ranks docs with more of them first).
pub fn fts_query(q: &str, any_word: bool) -> Option<String> {
    let words: Vec<String> = q
        .split(|c: char| c.is_whitespace() || c == '\u{feff}') // JS \s also has the BOM
        .filter(|w| !w.is_empty())
        .map(|w| w.replace('"', ""))
        .filter(|w| has_letter_or_digit().is_match(w))
        .map(|w| format!("\"{w}\"*"))
        .collect();
    (!words.is_empty()).then(|| words.join(if any_word { " OR " } else { " " }))
}

/// `^#?([A-Za-z0-9_-]{8,32})$`: looks like an AWM id, matched exactly against task ids.
fn id_of(q: &str) -> Option<&str> {
    let id = q.strip_prefix('#').unwrap_or(q);
    let ok = (8..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(id)
}

fn bad_row(e: serde_json::Error) -> AwmError {
    AwmError::Internal(format!("search row: {e}"))
}

/// FTS5 `snippet` falls back to the start of the text when only the title matched: such a snippet is dropped.
fn to_hit(r: HitRow) -> Result<SearchHit, AwmError> {
    let snippet = if r.snippet.contains(SEARCH_MARK_START) {
        r.snippet
    } else {
        String::new()
    };
    Ok(SearchHit {
        kind: serde_json::from_value(json!(r.kind)).map_err(bad_row)?,
        id: r.id,
        project_id: r.project_id,
        project_name: r.project_name,
        task_id: r.task_id,
        task_title: r.task_title,
        task_key: r.task_key,
        task_status: match r.task_status {
            Some(s) => Some(serde_json::from_value::<Status>(json!(s)).map_err(bad_row)?),
            None => None,
        },
        archived: r.archived_at.is_some(),
        title: r.title,
        snippet,
        from_name: r.from_name,
        date: r.date,
        score: None,
        cosine: None,
        open_questions: None,
        orphaned: None,
        due_date: None,
        assigned_agent: None,
    })
}

fn filters(q: &SearchQuery, visible: &VisibleProjects) -> Filters {
    Filters {
        project_id: q.project_id.clone(),
        visible: match visible {
            VisibleProjects::All => None,
            VisibleProjects::Some(ids) => Some(ids.iter().cloned().collect()),
        },
        kinds: q
            .kinds
            .as_ref()
            .filter(|k| !k.is_empty())
            .map(|k| k.iter().map(kind_str).collect()),
    }
}

fn kind_str(k: &SearchKind) -> String {
    serde_json::to_value(k)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// A cheap-clone handle; stateless besides the context.
#[derive(Clone)]
pub struct SearchService {
    ctx: ServiceContext,
}

impl Service for SearchService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

impl SearchService {
    /// Full-text search (`mode` is ignored: always `fts`). `visible` is filtered in SQL so `limit` counts visible
    /// hits. Every word must match, unless `any_word` (used by `related`, never by the REST `fts` mode).
    pub async fn search(
        &self,
        query: &SearchQuery,
        visible: &VisibleProjects,
        any_word: bool,
    ) -> Result<SearchResult, AwmError> {
        let f = filters(query, visible);
        let limit = query.limit as usize;
        let mut c = self.ctx.db.pool().acquire().await?;
        let exact = self.exact_hits(&mut c, query, &f).await?;
        let found = if c.is_pg() {
            let terms = search_pg::ts_terms(&query.q);
            if terms.is_empty() {
                vec![]
            } else {
                search_pg::fts(
                    &mut c,
                    SEARCH_MARK_START,
                    SEARCH_MARK_END,
                    &terms,
                    any_word,
                    &f,
                    limit as i64,
                )
                .await?
            }
        } else {
            match fts_query(&query.q, any_word) {
                Some(m) => {
                    repo::fts(
                        &mut c,
                        &SEARCH_MARK_START.to_string(),
                        &SEARCH_MARK_END.to_string(),
                        &m,
                        &f,
                        limit as i64,
                    )
                    .await?
                }
                None => vec![],
            }
        };
        let exact_ids: HashSet<String> = exact.iter().map(|e| e.id.clone()).collect();
        let hits = exact
            .into_iter()
            .map(to_hit)
            .chain(
                found
                    .into_iter()
                    .filter(|h| !(h.kind == "task" && exact_ids.contains(&h.id)))
                    .map(to_hit),
            )
            .take(limit)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(SearchResult {
            query: query.q.clone(),
            results: self.with_alerts(&mut c, hits).await?,
            mode: Some(SearchMode::Fts),
        })
    }

    /// Hybrid search without embeddings (ADR-8): always the keyword search, as Node with `AWM_EMBED=off` (no query
    /// vector, so `hybrid` falls back to `fts`). `any_word_fallback`: OR the words, for long free text (`related`).
    pub async fn search_hybrid(
        &self,
        query: &SearchQuery,
        visible: &VisibleProjects,
        any_word_fallback: bool,
    ) -> Result<SearchResult, AwmError> {
        self.search(query, visible, any_word_fallback).await
    }

    /// Earlier work similar to a task, for the `related` hints of claim_task / create_task: handoffs, decisions, tasks
    /// and project notes of the project matching any word of title + description, without `exclude_task_ids`, at most
    /// [`RELATED_LIMIT`]. The caller adds the handoff / decision context. Never fails: any error yields no hits.
    pub async fn related(
        &self,
        project_id: &str,
        title: &str,
        description: Option<&str>,
        exclude_task_ids: &[String],
        visible: &VisibleProjects,
    ) -> Vec<SearchHit> {
        let joined = format!("{title} {}", description.unwrap_or_default());
        let text = joined.split_whitespace().collect::<Vec<_>>().join(" ");
        // JS `.slice(0, SEARCH_QUERY_MAX)` counts UTF-16 units; characters are close enough (queries are short).
        let text: String = text.chars().take(SEARCH_QUERY_MAX).collect();
        let text = text.trim();
        if text.is_empty() {
            return vec![];
        }
        let q = SearchQuery {
            q: text.to_owned(),
            limit: RELATED_SEARCH_LIMIT,
            project_id: Some(project_id.to_owned()),
            mode: SearchMode::Hybrid,
            kinds: Some(vec![
                SearchKind::Handoff,
                SearchKind::Decision,
                SearchKind::Task,
                SearchKind::ProjectNotes,
            ]),
        };
        let Ok(res) = self.search_hybrid(&q, visible, true).await else {
            return vec![];
        };
        res.results
            .into_iter()
            .filter(|h| {
                !h.task_id
                    .as_ref()
                    .is_some_and(|t| exclude_task_ids.contains(t))
            })
            .take(RELATED_LIMIT)
            .collect()
    }

    /// The task named by its key (`AWM-12`) or id; none when `kinds` leaves tasks out.
    async fn exact_hits(
        &self,
        c: &mut awm_db::Conn,
        query: &SearchQuery,
        f: &Filters,
    ) -> Result<Vec<HitRow>, AwmError> {
        if f.kinds
            .as_ref()
            .is_some_and(|k| !k.iter().any(|k| k == "task"))
        {
            return Ok(vec![]);
        }
        let mut out = vec![];
        if let Some(k) = parse_task_key(query.q.trim().trim_start_matches('#')) {
            out.extend(repo::task_by_key(c, &k.project_key, k.number as i64, f).await?);
        }
        if let Some(id) = id_of(&query.q) {
            out.extend(repo::task_by_id(c, id, f).await?);
        }
        Ok(out)
    }

    /// Adds the task alert data (open questions, orphaned, due date, assignee) to every hit that has a task.
    async fn with_alerts(
        &self,
        c: &mut awm_db::Conn,
        mut hits: Vec<SearchHit>,
    ) -> Result<Vec<SearchHit>, AwmError> {
        let mut ids: Vec<String> = vec![];
        for t in hits.iter().filter_map(|h| h.task_id.as_ref()) {
            if !ids.contains(t) {
                ids.push(t.clone());
            }
        }
        if ids.is_empty() {
            return Ok(hits);
        }
        let rows: HashMap<String, AlertRow> = repo::alerts(c, &ids)
            .await?
            .into_iter()
            .map(|r| (r.id.clone(), r))
            .collect();
        for h in &mut hits {
            let Some(r) = h.task_id.as_ref().and_then(|t| rows.get(t)) else {
                continue;
            };
            let agent = r.agent_id.as_ref().map(|id| SearchHitAgent {
                id: id.clone(),
                name: r.agent_name.clone().unwrap_or_default(),
                last_seen_at: r.last_seen_at.clone().unwrap_or_default(),
                stale_at: r.stale_at.clone(),
            });
            let orphaned = !NOT_ORPHANABLE_STATUSES.contains(&r.status.as_str())
                && agent.as_ref().is_some_and(|a| a.stale_at.is_some());
            h.open_questions = Some(r.open_questions as u32);
            h.orphaned = Some(orphaned);
            h.due_date = Some(r.due_date.clone());
            h.assigned_agent = Some(agent);
        }
        Ok(hits)
    }
}

#[cfg(test)]
mod tests;
