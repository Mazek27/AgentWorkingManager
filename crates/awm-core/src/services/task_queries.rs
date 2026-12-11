//! Port of `packages/server/src/services/task-queries.ts` (AWM-728), the part behind `TaskDetail`: PR sources and
//! statuses, commit metadata, checks, relations, questions, the note entry / comment / document reads of the detail,
//! effort totals (with cost), actual time, handoff summaries and briefs, plus the small shared helpers
//! (`mustGetLiveTaskRef`, `assertLiveSubtaskOf`, `authorOf`, the name lists). The list / page queries follow in a
//! later step. Every function is a read over `&mut SqliteConnection` (or, `upsert_commit_meta`, runs in the caller's
//! transaction).
//!
//! STAND-INs: the status replay of the actual time (`replay_in_progress`) stands in for `metrics.ts` `inProgressTimes`;
//! note entries, comments (with their mentions and reactions), documents, questions and checks are read here, as
//! Node's `forDetail` / `questionsOf` / `checksOf` do, until their services are ported.

use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::services::request_user::{current_user, human_user_columns};
use crate::services::tasks::clip_utf16;
use crate::util::iso;
use awm_db::repo::task_queries as repo;
use awm_db::rows::{ActivityRow, CommitMetaRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::commit_meta::sha_matches;
use awm_shared::helpers::model_prices::{
    EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::model_a::{
    ActualSource, CommitMeta, CommitMetaSource, Effort, EffortTotals, MAX_TASK_DEPTH, PrStatus,
    Question, REACTION_EMOJIS, REACTION_NAMES_MAX, ReactionSummary, Subtask, TaskAppTypeRef,
    TaskRelationRef,
};
use awm_shared::model_b::{
    Comment, DocumentMeta, HANDOFF_BRIEF_TEXT_MAX, HandoffBrief, MentionRef, NoteEntry, PrSource,
    TaskCheck, TaskSummary,
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

#[cfg(test)]
mod tests;

/// How many checks the task detail carries (newest first).
pub const TASK_DETAIL_CHECKS_LIMIT: i64 = 20;
/// Note entries the detail carries (`NOTE_ENTRIES_IN_DETAIL`).
pub const NOTE_ENTRIES_IN_DETAIL: i64 = awm_shared::model_b::NOTE_ENTRIES_IN_DETAIL as i64;
/// Comments the detail carries (`COMMENTS_IN_DETAIL`).
pub const COMMENTS_IN_DETAIL: i64 = awm_shared::model_b::COMMENTS_IN_DETAIL as i64;

macro_rules! parse_json {
    ($s:expr) => {
        serde_json::from_str($s)
            .map_err(|e| crate::errors::AwmError::Internal(format!("bad stored JSON: {e}")))
    };
}
macro_rules! parse_enum {
    ($s:expr) => {
        serde_json::from_value(serde_json::Value::String(($s).to_string()))
            .map_err(|e| crate::errors::AwmError::Internal(format!("bad stored value: {e}")))
    };
}

// ---------------------------------------------------------------------------
// Liveness checks and authorship
// ---------------------------------------------------------------------------

/// The live task's `(id, project_id)`; NotFound (with the restore hint when it is in the trash) otherwise
/// (`mustGetLiveTaskRef`).
pub async fn must_get_live_task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<(String, String), AwmError> {
    match repo::task_ref(conn, task_id).await? {
        None => Err(AwmError::not_found("Task", task_id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        )),
        Some((project_id, None)) => Ok((task_id.to_string(), project_id)),
    }
}

/// NotFound unless `subtask_id` is a live subtask of `task_id` (with the restore hint when it is in the trash;
/// `assertLiveSubtaskOf`).
pub async fn assert_live_subtask_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: &str,
) -> Result<(), AwmError> {
    match repo::subtask_ref(conn, subtask_id).await? {
        Some((owner, deleted)) if owner == task_id => {
            if deleted.is_some() {
                Err(AwmError::not_found(
                    "Subtask",
                    subtask_id,
                    Some(DELETED_SUBTASK_HINT),
                ))
            } else {
                Ok(())
            }
        }
        _ => Err(AwmError::not_found("Subtask", subtask_id, None)),
    }
}

/// Author columns `(agent_id, agent_name, user_id, user_name)` of a row written by the agent `agent_id` (names
/// denormalised like activity); a human row carries the request's user (`authorOf`).
pub async fn author_of(
    conn: &mut SqliteConnection,
    agent_id: Option<&str>,
) -> Result<
    (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ),
    AwmError,
> {
    let name = match agent_id {
        Some(id) => awm_db::repo::activity::agent_name(conn, id).await?,
        None => None,
    };
    let (user_id, user_name) = human_user_columns(agent_id);
    Ok((agent_id.map(str::to_string), name, user_id, user_name))
}

/// Names of the project's milestones, sorted (`milestoneNamesOf`).
pub async fn milestone_names_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    Ok(repo::milestone_names_of(conn, project_id).await?)
}

/// Names of the project's labels, sorted (`labelNamesOf`).
pub async fn label_names_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    Ok(repo::label_names_of(conn, project_id).await?)
}

/// Names of the project's app types, sorted (`appTypeNamesOf`).
pub async fn app_type_names_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    Ok(repo::app_type_names_of(conn, project_id).await?)
}

/// Names of the project's task templates, sorted (`templateNamesOf`).
pub async fn template_names_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    Ok(repo::template_names_of(conn, project_id).await?)
}

/// Names of the active users, sorted case-insensitively (`activeUserNames`).
pub async fn active_user_names(conn: &mut SqliteConnection) -> Result<Vec<String>, AwmError> {
    Ok(repo::active_user_names(conn).await?)
}

// ---------------------------------------------------------------------------
// PRs and commits
// ---------------------------------------------------------------------------

/// Cached status of each URL in `prs` that has a `pr_statuses` row, in `prs` order (`prStatusesOf`).
pub async fn pr_statuses_of(
    conn: &mut SqliteConnection,
    prs: &[String],
) -> Result<Vec<PrStatus>, AwmError> {
    let mut out = Vec::new();
    for url in prs {
        let Some(r) = repo::pr_status(conn, url).await? else {
            continue;
        };
        out.push(PrStatus {
            url: r.url,
            repo: r.repo,
            number: r.number,
            title: r.title,
            state: parse_enum!(&r.state)?,
            checks: parse_enum!(&r.checks)?,
            merged_at: r.merged_at,
            fetched_at: r.fetched_at,
            checked_at: r.checked_at,
            error: r.error,
        });
    }
    Ok(out)
}

/// Link sources of the PRs still linked to the task: rows without `removed_at` whose URL is in `prs`, in `prs` order.
/// A PR without a row is `manual` and has no entry (`prSourcesOf`).
pub async fn pr_sources_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    prs: &[String],
) -> Result<Vec<PrSource>, AwmError> {
    if prs.is_empty() {
        return Ok(Vec::new());
    }
    let rows = repo::pr_sources(conn, task_id).await?;
    let mut out = Vec::new();
    for url in prs {
        let Some(r) = rows.iter().find(|r| &r.url == url) else {
            continue;
        };
        out.push(PrSource {
            url: r.url.clone(),
            source: parse_enum!(&r.source)?,
            matched_key: r.matched_key.clone(),
            matched_in: match r.matched_in.as_deref() {
                Some(m) => Some(parse_enum!(m)?),
                None => None,
            },
            linked_at: r.linked_at.clone(),
        });
    }
    Ok(out)
}

/// Stored metadata of the given linked SHAs: rows of the project whose SHA equals a linked one or is a prefix of it /
/// has it as prefix, in the order of `shas` (`commitMetaOf`).
pub async fn commit_meta_of(
    conn: &mut SqliteConnection,
    project_id: &str,
    shas: &[String],
) -> Result<Vec<CommitMeta>, AwmError> {
    if shas.is_empty() {
        return Ok(Vec::new());
    }
    let mut heads: Vec<String> = Vec::new();
    for s in shas {
        let head: String = s.chars().take(7).collect::<String>().to_lowercase();
        if !heads.contains(&head) {
            heads.push(head);
        }
    }
    let mut rows: Vec<CommitMetaRow> = Vec::new();
    for h in &heads {
        rows.extend(repo::commit_meta_by_head(conn, project_id, h).await?);
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for linked in shas {
        for r in &rows {
            if seen.contains(&r.sha) || !sha_matches(&r.sha, linked) {
                continue;
            }
            seen.insert(r.sha.clone());
            out.push(CommitMeta {
                sha: r.sha.clone(),
                subject: r.subject.clone(),
                author: r.author.clone(),
                author_login: r.author_login.clone(),
                committed_at: r.committed_at.clone(),
                source: parse_enum!(&r.source)?,
                fetched_at: r.fetched_at.clone(),
                error: r.error.clone(),
            });
        }
    }
    Ok(out)
}

/// A commit-metadata row to store: `sha` is trimmed and lower-cased, missing fields become null.
#[derive(Debug, Clone, Default)]
pub struct CommitMetaUpsert {
    pub sha: String,
    pub subject: Option<String>,
    pub author: Option<String>,
    pub author_login: Option<String>,
    pub committed_at: Option<String>,
    pub error: Option<String>,
}

fn commit_meta_rank(source: &str) -> u8 {
    match source {
        "manual" => 1,
        "github" => 2,
        _ => 3,
    }
}

/// Upserts `commit_meta` rows; run inside a write transaction. Precedence plugin > github > manual: a row is written
/// when none exists, or when `source` is not `manual` and ranks at least as high as the stored one. A row identical to
/// the stored one is left alone. Returns the SHAs whose row was inserted or changed (`upsertCommitMeta`).
pub async fn upsert_commit_meta(
    conn: &mut SqliteConnection,
    project_id: &str,
    rows: &[CommitMetaUpsert],
    source: CommitMetaSource,
    ts: &str,
) -> Result<Vec<String>, AwmError> {
    let source = serde_json::to_value(source)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let mut changed = Vec::new();
    for r in rows {
        let sha = r.sha.trim().to_lowercase();
        let next = CommitMetaRow {
            project_id: project_id.to_string(),
            sha: sha.clone(),
            subject: r.subject.clone(),
            author: r.author.clone(),
            author_login: r.author_login.clone(),
            // `new Date(x).toISOString()`; an unparseable value is kept as it came.
            committed_at: r.committed_at.as_ref().map(|c| {
                DateTime::parse_from_rfc3339(c)
                    .map(|d| iso(d.with_timezone(&Utc)))
                    .unwrap_or_else(|_| c.clone())
            }),
            source: source.clone(),
            fetched_at: ts.to_string(),
            error: r.error.clone(),
        };
        match repo::commit_meta(conn, project_id, &sha).await? {
            Some(old) => {
                if source == "manual" || commit_meta_rank(&source) < commit_meta_rank(&old.source) {
                    continue;
                }
                let same = CommitMetaRow {
                    fetched_at: old.fetched_at.clone(),
                    ..next.clone()
                };
                if old == same {
                    continue;
                }
                repo::update_commit_meta(conn, &next).await?;
            }
            None => repo::insert_commit_meta(conn, &next).await?,
        }
        changed.push(sha);
    }
    Ok(changed)
}

/// `(state, checks)` rollup of the task's linked PRs for list items; both `None` without a fetched PR (CONTRACT
/// "PR status").
pub async fn pr_rollup(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<
    (
        Option<awm_shared::model_a::PrState>,
        Option<awm_shared::model_a::PrChecks>,
    ),
    AwmError,
> {
    let (state, checks) = repo::pr_rollup(conn, task_id).await?;
    Ok((
        match state {
            Some(s) => Some(parse_enum!(&s)?),
            None => None,
        },
        match checks {
            Some(s) => Some(parse_enum!(&s)?),
            None => None,
        },
    ))
}

// ---------------------------------------------------------------------------
// Checks, relations, questions
// ---------------------------------------------------------------------------

/// The task's checks, newest first, at most `limit` (`checksOf`).
pub async fn checks_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: i64,
) -> Result<Vec<TaskCheck>, AwmError> {
    repo::checks_of(conn, task_id, limit)
        .await?
        .into_iter()
        .map(|r| {
            Ok(TaskCheck {
                id: r.id,
                task_id: r.task_id,
                subtask_id: r.subtask_id,
                agent_id: r.agent_id,
                kind: parse_enum!(&r.kind)?,
                status: parse_enum!(&r.status)?,
                command: r.command,
                duration_ms: r.duration_ms,
                total: r.total,
                failures: parse_json!(&r.failures)?,
                retried_pass: parse_json!(&r.retried_pass)?,
                created_at: r.created_at,
            })
        })
        .collect()
}

/// The task's relations, each seen from `task_id`: rows it owns give their kind (`relates` / `duplicates`), rows
/// pointing at it give `relates` or `duplicatedBy`. Relations whose other task is in the trash are left out. Order:
/// relates, duplicates, duplicatedBy; within each by createdAt, then insertion order (`relationRefs`).
pub async fn relation_refs(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Vec<TaskRelationRef>, AwmError> {
    // (side order, row, relation name)
    let mut all: Vec<(u8, repo::RelationRow, &'static str)> = Vec::new();
    for r in repo::relations_outgoing(conn, task_id).await? {
        let (order, name) = match r.4.as_str() {
            "duplicates" => (1, "duplicates"),
            _ => (0, "relates"),
        };
        all.push((order, r, name));
    }
    for r in repo::relations_incoming(conn, task_id).await? {
        let (order, name) = match r.4.as_str() {
            "duplicates" => (2, "duplicatedBy"),
            _ => (0, "relates"),
        };
        all.push((order, r, name));
    }
    all.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.5.cmp(&b.1.5))
            .then_with(|| a.1.6.cmp(&b.1.6))
    });
    all.into_iter()
        .map(
            |(_, (id, key, title, status, _, created_at, _), relation)| {
                Ok(TaskRelationRef {
                    id,
                    key,
                    title,
                    status: parse_enum!(&status)?,
                    relation: parse_enum!(relation)?,
                    created_at,
                })
            },
        )
        .collect()
}

/// The task's questions, newest first, with the asker's, addressee's and answerer's names (`questionsOf`).
pub async fn questions_of(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Vec<Question>, AwmError> {
    repo::questions_of(conn, task_id)
        .await?
        .into_iter()
        .map(|j| {
            let q = j.question;
            Ok(Question {
                id: q.id,
                project_id: q.project_id,
                task_id: q.task_id,
                subtask_id: q.subtask_id,
                asked_by_agent_id: q.asked_by_agent_id,
                asked_by_name: j.asked_by_name,
                question: q.question,
                options: match q.options.as_deref() {
                    Some(o) => parse_json!(o)?,
                    None => None,
                },
                kind: match q.kind.as_deref() {
                    Some(k) => Some(parse_enum!(k)?),
                    None => None,
                },
                status: parse_enum!(&q.status)?,
                answer: q.answer,
                to_user_id: q.to_user_id,
                to_user_name: j.to_user_name,
                answered_by_agent_id: q.answered_by_agent_id,
                answered_by_user_id: q.answered_by_user_id,
                answered_by_user_name: j.answered_by_user_name,
                answered_at: q.answered_at,
                cancel_reason: q.cancel_reason,
                created_at: q.created_at,
                updated_at: q.updated_at,
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Note entries, comments, documents (TaskDetail)
// ---------------------------------------------------------------------------

/// `TaskDetail.noteEntries` / `noteEntriesTotal`: the newest `NOTE_ENTRIES_IN_DETAIL` visible entries (oldest first)
/// and the count of all. No liveness check: the trash view shows a deleted task's entries.
pub async fn note_entries_for_detail(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<(Vec<NoteEntry>, i64), AwmError> {
    let mut entries: Vec<NoteEntry> =
        repo::note_entries_page(conn, task_id, NOTE_ENTRIES_IN_DETAIL)
            .await?
            .into_iter()
            .map(|r| NoteEntry {
                id: r.id,
                task_id: r.task_id,
                subtask_id: r.subtask_id,
                body: r.body,
                agent_id: r.agent_id,
                agent_name: r.agent_name,
                user_id: r.user_id,
                user_name: r.user_name,
                created_at: r.created_at,
            })
            .collect();
    entries.reverse();
    let total = repo::note_entries_total(conn, task_id).await?;
    Ok((entries, total))
}

/// Per-emoji summaries of a comment's reactions (oldest first), in `REACTION_EMOJIS` order; `mine` is the request's
/// user (`summarize` of the reactions service, viewer = `viewerOf()` without an actor).
fn summarize_reactions(
    rows: &[awm_db::rows::ReactionsRow],
    viewer_user_id: Option<&str>,
) -> Result<Vec<ReactionSummary>, AwmError> {
    let mut out = Vec::new();
    for emoji in REACTION_EMOJIS {
        let of: Vec<_> = rows.iter().filter(|r| r.emoji == *emoji).collect();
        if of.is_empty() {
            continue;
        }
        out.push(ReactionSummary {
            emoji: parse_enum!(emoji)?,
            count: of.len() as i64,
            mine: of
                .iter()
                .any(|r| r.agent_id.is_none() && r.user_id.as_deref() == viewer_user_id),
            by: of
                .iter()
                .take(REACTION_NAMES_MAX)
                .map(|r| r.name.clone().unwrap_or_else(|| "You".to_string()))
                .collect(),
        });
    }
    Ok(out)
}

/// `TaskDetail.comments` / `commentsTotal`: the newest `COMMENTS_IN_DETAIL` not-deleted comments (oldest first) with
/// their mentions and reactions, and their count. No liveness check.
pub async fn comments_for_detail(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<(Vec<Comment>, i64), AwmError> {
    let viewer = current_user().map(|u| u.id);
    let mut comments = Vec::new();
    for r in repo::comments_page(conn, task_id, COMMENTS_IN_DETAIL).await? {
        let mentions = repo::comment_mentions(conn, &r.id)
            .await?
            .into_iter()
            .map(|(kind, id, name)| {
                Ok(MentionRef {
                    kind: parse_enum!(&kind)?,
                    id,
                    name,
                })
            })
            .collect::<Result<Vec<_>, AwmError>>()?;
        let reactions = summarize_reactions(
            &repo::comment_reactions(conn, &r.id).await?,
            viewer.as_deref(),
        )?;
        comments.push(Comment {
            id: r.id,
            task_id: r.task_id,
            parent_comment_id: r.parent_comment_id,
            body: r.body,
            agent_id: r.agent_id,
            agent_name: r.agent_name,
            user_id: r.user_id,
            user_name: r.user_name,
            created_at: r.created_at,
            edited_at: r.edited_at,
            deleted_at: r.deleted_at,
            mentions,
            reactions,
        });
    }
    comments.reverse();
    let total = repo::comments_total(conn, task_id).await?;
    Ok((comments, total))
}

/// `TaskDetail.documents`: the visible documents' metas (task-level first, then by subtask id and name).
pub async fn documents_for_detail(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Vec<DocumentMeta>, AwmError> {
    Ok(repo::document_metas(conn, task_id)
        .await?
        .into_iter()
        .map(|d| DocumentMeta {
            id: d.id,
            task_id: d.task_id,
            subtask_id: d.subtask_id,
            name: d.name,
            size: d.size,
            version: d.version,
            agent_id: d.agent_id,
            agent_name: d.agent_name,
            user_id: d.user_id,
            user_name: d.user_name,
            created_at: d.created_at,
            updated_at: d.updated_at,
        })
        .collect())
}

// ---------------------------------------------------------------------------
// App type
// ---------------------------------------------------------------------------

/// The effective app type of a task: its own, else its nearest typed epic's, else its milestone's; `None` when none
/// (CONTRACT "App types"). A type id whose row is gone falls through to the next source.
pub async fn app_type_of(
    conn: &mut SqliteConnection,
    t: &TasksRow,
) -> Result<Option<TaskAppTypeRef>, AwmError> {
    let epic = if t.app_type_id.is_none() {
        repo::epic_app_type_id(conn, &t.id, MAX_TASK_DEPTH).await?
    } else {
        None
    };
    let milestone = match &t.milestone_id {
        Some(m) => repo::milestone_app_type_id(conn, m).await?,
        None => None,
    };
    let sources = [
        (t.app_type_id.as_deref(), None),
        (epic.as_deref(), Some("epic")),
        (milestone.as_deref(), Some("milestone")),
    ];
    for (id, from) in sources {
        let Some(id) = id else { continue };
        if let Some((name, color)) = repo::app_type_ref(conn, id).await? {
            return Ok(Some(TaskAppTypeRef {
                id: id.to_string(),
                name,
                color: parse_enum!(&color)?,
                inherited_from: match from {
                    Some(f) => Some(parse_enum!(f)?),
                    None => None,
                },
            }));
        }
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Effort, actual time
// ---------------------------------------------------------------------------

/// `TaskDetail.effort` over the given efforts (CONTRACT "Subtask effort"): sums; `None` when none is measured. The
/// cost sums the entries whose model has a price (`costUsd` rounded to 4 decimals, null when none is priced).
pub fn effort_totals_of<'a>(
    efforts: impl IntoIterator<Item = &'a Effort>,
    prices: &ModelPrices,
) -> Option<EffortTotals> {
    let mut t = EffortTotals {
        seconds: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        measured: 0,
        with_tokens: 0,
        cost_usd: None,
    };
    let (mut cost, mut priced) = (0.0, 0);
    for e in efforts {
        let i = &e.input;
        t.measured += 1;
        t.seconds += i.seconds;
        if i.input_tokens.is_none() && i.output_tokens.is_none() && i.cache_read_tokens.is_none() {
            continue;
        }
        t.with_tokens += 1;
        t.input_tokens += i.input_tokens.unwrap_or(0);
        t.output_tokens += i.output_tokens.unwrap_or(0);
        t.cache_read_tokens += i.cache_read_tokens.unwrap_or(0);
        if let Some((_, price)) = price_for_model(prices, i.model.as_deref()) {
            let tokens = |n: Option<i64>| n.map(|n| n.max(0) as u64);
            cost += effort_cost_usd(
                EffortTokens {
                    input_tokens: tokens(i.input_tokens),
                    output_tokens: tokens(i.output_tokens),
                    cache_read_tokens: tokens(i.cache_read_tokens),
                },
                &price,
            );
            priced += 1;
        }
    }
    t.cost_usd = Some((priced > 0).then(|| (cost * 10_000.0).round() / 10_000.0));
    (t.measured > 0).then_some(t)
}

/// `TaskDetail.effort` over the given live subtasks (`effortTotals`).
pub fn effort_totals(subs: &[Subtask], prices: &ModelPrices) -> Option<EffortTotals> {
    effort_totals_of(subs.iter().filter_map(|s| s.effort.as_ref()), prices)
}

/// JS `Math.round`: halves go up.
fn js_round(n: f64) -> i64 {
    (n + 0.5).floor() as i64
}

fn parse_ms(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

/// One task or subtask in the status replay: only what the `in_progress` time needs.
struct Track {
    task_id: String,
    status: String,
    since: i64,
    in_progress_ms: i64,
    closed: bool,
    deleted: bool,
    closed_with_task: bool,
}

impl Track {
    fn new(task_id: &str, status: &str, since: i64) -> Self {
        Track {
            task_id: task_id.to_string(),
            status: status.to_string(),
            since,
            in_progress_ms: 0,
            closed: false,
            deleted: false,
            closed_with_task: false,
        }
    }

    fn add_interval(&mut self, until: i64, end_ms: i64) {
        let hi = until.min(end_ms);
        if hi > self.since && self.status == "in_progress" {
            self.in_progress_ms += hi - self.since;
        }
    }

    fn transition(&mut self, to: &str, t: i64, end_ms: i64) {
        if self.closed || to == self.status {
            return;
        }
        self.add_interval(t, end_ms);
        self.status = to.to_string();
        self.since = self.since.max(t);
    }

    fn close(&mut self, t: i64, deleted: bool, end_ms: i64) {
        if self.closed {
            return;
        }
        self.add_interval(t, end_ms);
        self.closed = true;
        self.deleted = deleted;
    }

    fn reopen(&mut self, t: i64) {
        if !self.closed || !self.deleted {
            return;
        }
        self.closed = false;
        self.deleted = false;
        self.closed_with_task = false;
        self.since = self.since.max(t);
    }
}

const STATUSES: [&str; 5] = ["todo", "in_progress", "in_review", "done", "blocked"];

fn status_of(v: Option<&Value>) -> Option<&'static str> {
    let s = v?.as_str()?;
    STATUSES.iter().copied().find(|x| *x == s)
}

/// A task or subtask as it is now: `(id, task_id, status, created_at)`.
struct Current<'a> {
    id: &'a str,
    task_id: &'a str,
    status: &'a str,
    created_at: &'a str,
}

/// STAND-IN (metrics, `inProgressTimes`): time spent `in_progress` (ms, open intervals up to `now_ms`) per task and
/// subtask from an unwindowed status replay of the activity rows (CONTRACT "Estimates and actual time"). Entities
/// with no such time are absent.
fn replay_in_progress(
    rows: &[ActivityRow],
    tasks: &[Current],
    subtasks: &[Current],
    now_ms: i64,
) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let mut task_tracks: HashMap<String, Track> = HashMap::new();
    let mut sub_tracks: HashMap<String, Track> = HashMap::new();
    let created_of = |cur: &[Current], id: &str, t: i64| {
        cur.iter()
            .find(|c| c.id == id)
            .map_or(t, |c| parse_ms(c.created_at))
    };
    for row in rows {
        let t = parse_ms(&row.created_at);
        let payload: Value = serde_json::from_str(&row.payload).unwrap_or(Value::Null);
        match (row.task_id.as_deref(), row.subtask_id.as_deref()) {
            (Some(task_id), None) => match row.r#type.as_str() {
                "task.created" => {
                    task_tracks.entry(task_id.to_string()).or_insert_with(|| {
                        Track::new(
                            task_id,
                            status_of(payload.get("status")).unwrap_or("todo"),
                            t,
                        )
                    });
                }
                "task.status_changed" | "task.claimed" | "task.released" => {
                    let to = match row.r#type.as_str() {
                        "task.claimed" => Some("in_progress"),
                        "task.released" => status_of(payload.get("statusTo")),
                        _ => status_of(payload.get("to")),
                    };
                    if let Some(to) = to {
                        let created = created_of(tasks, task_id, t);
                        let tr = task_tracks.entry(task_id.to_string()).or_insert_with(|| {
                            Track::new(
                                task_id,
                                status_of(payload.get("from")).unwrap_or("todo"),
                                created.min(t),
                            )
                        });
                        tr.transition(to, t, now_ms);
                    }
                }
                "task.deleted" => {
                    let created = created_of(tasks, task_id, t);
                    let tr = task_tracks.entry(task_id.to_string()).or_insert_with(|| {
                        Track::new(
                            task_id,
                            status_of(payload.get("from")).unwrap_or("todo"),
                            created.min(t),
                        )
                    });
                    tr.close(t, true, now_ms);
                    for sub in sub_tracks.values_mut() {
                        if sub.task_id == task_id && !sub.closed {
                            sub.close(t, true, now_ms);
                            sub.closed_with_task = true;
                        }
                    }
                }
                "task.restored" => {
                    if let Some(tr) = task_tracks.get_mut(task_id) {
                        tr.reopen(t);
                    }
                    for sub in sub_tracks.values_mut() {
                        if sub.task_id == task_id && sub.closed_with_task {
                            sub.reopen(t);
                        }
                    }
                }
                _ => {}
            },
            (Some(task_id), Some(id)) => match row.r#type.as_str() {
                "subtask.created" => {
                    sub_tracks.entry(id.to_string()).or_insert_with(|| {
                        Track::new(
                            task_id,
                            status_of(payload.get("status")).unwrap_or("todo"),
                            t,
                        )
                    });
                }
                "subtask.status_changed" | "subtask.deleted" => {
                    let created = created_of(subtasks, id, t);
                    let tr = sub_tracks.entry(id.to_string()).or_insert_with(|| {
                        Track::new(
                            task_id,
                            status_of(payload.get("from")).unwrap_or("todo"),
                            created.min(t),
                        )
                    });
                    if row.r#type == "subtask.deleted" {
                        tr.close(t, true, now_ms);
                    } else if let Some(to) = status_of(payload.get("to")) {
                        tr.transition(to, t, now_ms);
                    }
                }
                "subtask.restored" => {
                    if let Some(tr) = sub_tracks.get_mut(id) {
                        tr.reopen(t);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    // Open intervals run to `now` in the row's current status (authoritative: heals missing / legacy rows).
    let finish = |tracks: &mut HashMap<String, Track>, current: &[Current]| {
        for cur in current {
            let tr = tracks
                .entry(cur.id.to_string())
                .or_insert_with(|| Track::new(cur.task_id, cur.status, parse_ms(cur.created_at)));
            if tr.closed {
                continue;
            }
            tr.status = cur.status.to_string();
            tr.add_interval(now_ms, now_ms);
            tr.closed = true;
        }
        // Seen in activity but gone without a delete row: closed at their last state change.
        for tr in tracks.values_mut() {
            if !tr.closed {
                let at = tr.since;
                tr.close(at, true, now_ms);
            }
        }
    };
    finish(&mut task_tracks, tasks);
    finish(&mut sub_tracks, subtasks);
    let collect = |m: HashMap<String, Track>| {
        m.into_iter()
            .filter(|(_, t)| t.in_progress_ms > 0)
            .map(|(id, t)| (id, t.in_progress_ms))
            .collect()
    };
    (collect(task_tracks), collect(sub_tracks))
}

/// A task's actual time: its time `in_progress` (ms), else its subtasks' summed effort (seconds); `None` when neither
/// (`taskActual`).
pub fn task_actual(
    in_progress_ms: Option<i64>,
    effort_seconds: Option<f64>,
) -> Option<(i64, ActualSource)> {
    match (in_progress_ms, effort_seconds) {
        (Some(ms), _) if ms > 0 => Some((js_round(ms as f64 / 60_000.0), ActualSource::Activity)),
        (_, Some(s)) => Some((js_round(s / 60.0), ActualSource::Effort)),
        _ => None,
    }
}

/// A task's actual time and where it comes from (`TaskDetail.actualMinutes` / `actualSource`); `None` when it has none
/// (`actualOfTask`).
pub async fn actual_of_task(
    conn: &mut SqliteConnection,
    t: &TasksRow,
) -> Result<Option<(i64, ActualSource)>, AwmError> {
    actual_of_task_at(conn, t, Utc::now().timestamp_millis()).await
}

/// `actual_of_task` with open intervals running to `now_ms`.
async fn actual_of_task_at(
    conn: &mut SqliteConnection,
    t: &TasksRow,
    now_ms: i64,
) -> Result<Option<(i64, ActualSource)>, AwmError> {
    let rows = repo::task_time_rows(conn, &t.id).await?;
    let effort = repo::effort_seconds(conn, &t.id).await?;
    let current = [Current {
        id: &t.id,
        task_id: &t.id,
        status: &t.status,
        created_at: &t.created_at,
    }];
    let (tasks, _) = replay_in_progress(&rows, &current, &[], now_ms);
    Ok(task_actual(tasks.get(&t.id).copied(), effort))
}

/// Actual minutes of a task's live subtasks (`TaskDetail.subtaskActualMinutes`): measured effort, else time spent
/// `in_progress` replayed from the subtask's status rows. Subtasks with neither are absent (`subtaskActuals`).
pub async fn subtask_actuals(
    conn: &mut SqliteConnection,
    task_id: &str,
    subs: &[Subtask],
) -> Result<BTreeMap<String, i64>, AwmError> {
    subtask_actuals_at(conn, task_id, subs, Utc::now().timestamp_millis()).await
}

/// `subtask_actuals` with open intervals running to `now_ms`.
async fn subtask_actuals_at(
    conn: &mut SqliteConnection,
    task_id: &str,
    subs: &[Subtask],
    now_ms: i64,
) -> Result<BTreeMap<String, i64>, AwmError> {
    let unmeasured: Vec<&Subtask> = subs.iter().filter(|s| s.effort.is_none()).collect();
    let in_progress = if unmeasured.is_empty() {
        HashMap::new()
    } else {
        let ids: HashSet<&str> = unmeasured.iter().map(|s| s.id.as_str()).collect();
        let rows: Vec<ActivityRow> = repo::subtask_time_rows(conn, task_id)
            .await?
            .into_iter()
            .filter(|r| r.subtask_id.as_deref().is_some_and(|i| ids.contains(i)))
            .collect();
        let current: Vec<Current> = unmeasured
            .iter()
            .map(|s| Current {
                id: &s.id,
                task_id: &s.task_id,
                status: status_str(&s.status),
                created_at: &s.created_at,
            })
            .collect();
        replay_in_progress(&rows, &[], &current, now_ms).1
    };
    let mut out = BTreeMap::new();
    for s in subs {
        let minutes = match (&s.effort, in_progress.get(&s.id)) {
            (Some(e), _) => Some(js_round(e.input.seconds as f64 / 60.0)),
            (None, Some(ms)) if *ms > 0 => Some(js_round(*ms as f64 / 60_000.0)),
            _ => None,
        };
        if let Some(m) = minutes {
            out.insert(s.id.clone(), m);
        }
    }
    Ok(out)
}

fn status_str(s: &awm_shared::model_a::SubtaskStatus) -> &'static str {
    // Subtask statuses are the task statuses.
    match serde_json::to_value(s)
        .ok()
        .as_ref()
        .and_then(Value::as_str)
    {
        Some(v) => STATUSES.iter().copied().find(|x| *x == v).unwrap_or("todo"),
        None => "todo",
    }
}

// ---------------------------------------------------------------------------
// Handoff summaries
// ---------------------------------------------------------------------------

/// Parses a stored summary (JSON text); `None` for none or a corrupt value (never an error; `parseSummary`).
pub fn parse_summary(raw: Option<&str>) -> Option<TaskSummary> {
    raw.filter(|r| !r.is_empty())
        .and_then(|r| serde_json::from_str(r).ok())
}

/// The task's stored summary column (raw JSON text); outer `None` for an unknown task (`rawSummaryOf`).
pub async fn raw_summary_of(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Option<Option<String>>, AwmError> {
    Ok(repo::raw_summary(conn, task_id).await?)
}

/// The task's handoff summary (`TaskDetail.summary`; `summaryOf`).
pub async fn summary_of(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Option<TaskSummary>, AwmError> {
    let raw = raw_summary_of(conn, task_id).await?.flatten();
    Ok(parse_summary(raw.as_deref()))
}

fn to_brief(
    (id, title, status, _): (String, String, String, String),
    s: TaskSummary,
) -> Result<HandoffBrief, AwmError> {
    Ok(HandoffBrief {
        task_id: id,
        title,
        status: parse_enum!(&status)?,
        agent_name: s.agent_name,
        user_name: s.user_name,
        created_at: s.created_at,
        changed: clip_utf16(&s.changed, HANDOFF_BRIEF_TEXT_MAX),
        remaining: clip_utf16(&s.remaining, HANDOFF_BRIEF_TEXT_MAX),
    })
}

/// Latest handoffs of a project's tasks, newest first (by summary createdAt, then rowid), texts truncated. Invalid
/// stored values are skipped (`recentHandoffs`).
pub async fn recent_handoffs(
    conn: &mut SqliteConnection,
    project_id: &str,
    limit: i64,
) -> Result<Vec<HandoffBrief>, AwmError> {
    let mut out = Vec::new();
    for r in repo::recent_handoff_rows(conn, project_id, limit).await? {
        if let Some(s) = parse_summary(Some(&r.3)) {
            out.push(to_brief(r, s)?);
        }
    }
    Ok(out)
}

/// Handoffs of the task's prerequisites (blockedBy order) that have one, at most `limit`, texts truncated
/// (`dependencyHandoffs`).
pub async fn dependency_handoffs(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: usize,
) -> Result<Vec<HandoffBrief>, AwmError> {
    let mut out = Vec::new();
    for r in repo::dependency_handoff_rows(conn, task_id).await? {
        if let Some(s) = parse_summary(Some(&r.3)) {
            out.push(to_brief(r, s)?);
        }
    }
    out.truncate(limit);
    Ok(out)
}

mod list;
pub use list::*;

#[cfg(test)]
mod list_tests;
