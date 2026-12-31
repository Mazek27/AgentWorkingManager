//! Port of `packages/server/src/services/task-queries.ts` (AWM-728), the part behind `TaskDetail`: checks,
//! relations, questions, the note entry / document reads of the detail, effort totals (with cost), actual time, handoff
//! summaries and briefs, plus the small shared helpers (`mustGetLiveTaskRef`, `assertLiveSubtaskOf`, `authorOf`, the
//! name lists). Every function is a read over `&mut Conn`.
//!
//! STAND-INs: note entries, documents, questions and checks are read here, as
//! Node's `forDetail` / `questionsOf` / `checksOf` do, until their services are ported.

use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::services::metrics::{MetricsRow, MetricsSubtask, MetricsTask, in_progress_times};
use crate::services::request_user::human_user_columns;
use crate::services::tasks::clip_utf16;
use awm_db::Conn;
use awm_db::repo::task_queries as repo;
use awm_db::rows::{ActivityRow, TasksRow};
use awm_shared::helpers::model_prices::{
    EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::model_a::{
    ActualSource, Effort, EffortTotals, Question, Status, Subtask, TaskRelationRef,
};
use awm_shared::model_b::{
    DocumentMeta, HANDOFF_BRIEF_TEXT_MAX, HandoffBrief, NoteEntry, TaskCheck, TaskSummary,
};
use chrono::Utc;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

#[cfg(test)]
mod tests;

/// How many checks the task detail carries (newest first).
pub const TASK_DETAIL_CHECKS_LIMIT: i64 = 20;
/// Note entries the detail carries (`NOTE_ENTRIES_IN_DETAIL`).
pub const NOTE_ENTRIES_IN_DETAIL: i64 = awm_shared::model_b::NOTE_ENTRIES_IN_DETAIL as i64;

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
    conn: &mut Conn,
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
    conn: &mut Conn,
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
    conn: &mut Conn,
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
    conn: &mut Conn,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    Ok(repo::milestone_names_of(conn, project_id).await?)
}

/// Names of the project's labels, sorted (`labelNamesOf`).
pub async fn label_names_of(conn: &mut Conn, project_id: &str) -> Result<Vec<String>, AwmError> {
    Ok(repo::label_names_of(conn, project_id).await?)
}

/// Names of the project's app types, sorted (`appTypeNamesOf`).
pub async fn app_type_names_of(conn: &mut Conn, project_id: &str) -> Result<Vec<String>, AwmError> {
    Ok(repo::app_type_names_of(conn, project_id).await?)
}

/// Names of the project's task templates, sorted (`templateNamesOf`).
pub async fn template_names_of(conn: &mut Conn, project_id: &str) -> Result<Vec<String>, AwmError> {
    Ok(repo::template_names_of(conn, project_id).await?)
}

/// Names of the active users, sorted case-insensitively (`activeUserNames`).
pub async fn active_user_names(conn: &mut Conn) -> Result<Vec<String>, AwmError> {
    Ok(repo::active_user_names(conn).await?)
}

// ---------------------------------------------------------------------------
// PRs and commits
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Checks, relations, questions
// ---------------------------------------------------------------------------

/// The task's checks, newest first, at most `limit` (`checksOf`).
pub async fn checks_of(
    conn: &mut Conn,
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
    conn: &mut Conn,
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
pub async fn questions_of(conn: &mut Conn, task_id: &str) -> Result<Vec<Question>, AwmError> {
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
                recommended: q.recommended,
                if_no_answer: q.if_no_answer,
                provisional: match q.provisional.as_deref() {
                    Some(p) => Some(parse_enum!(p)?),
                    None => None,
                },
                topic: q.topic,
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
    conn: &mut Conn,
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

/// `TaskDetail.documents`: the visible documents' metas (task-level first, then by subtask id and name).
pub async fn documents_for_detail(
    conn: &mut Conn,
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

const STATUSES: [&str; 5] = ["todo", "in_progress", "in_review", "done", "blocked"];

/// A task or subtask as it is now: `(id, task_id, status, created_at)`.
struct Current<'a> {
    id: &'a str,
    task_id: &'a str,
    status: &'a str,
    created_at: &'a str,
}

/// Time spent `in_progress` (ms, open intervals up to `now_ms`) per task and subtask from an unwindowed status replay
/// of the activity rows (`inProgressTimes` of the metrics service; CONTRACT "Estimates and actual time"). Entities
/// with no such time are absent.
fn replay_in_progress(
    rows: &[ActivityRow],
    tasks: &[Current],
    subtasks: &[Current],
    now_ms: i64,
) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let status = |c: &Current| {
        serde_json::from_value(Value::String(c.status.to_string())).unwrap_or(Status::Todo)
    };
    let rows: Vec<MetricsRow> = rows
        .iter()
        .filter_map(|r| {
            Some(MetricsRow {
                activity_type: serde_json::from_value(Value::String(r.r#type.clone())).ok()?,
                task_id: r.task_id.clone(),
                subtask_id: r.subtask_id.clone(),
                agent_id: r.agent_id.clone(),
                agent_name: r.agent_name.clone(),
                payload: serde_json::from_str(&r.payload).unwrap_or_default(),
                created_at: r.created_at.clone(),
            })
        })
        .collect();
    let tasks: Vec<MetricsTask> = tasks
        .iter()
        .map(|c| MetricsTask::new(c.id, status(c), c.created_at))
        .collect();
    let subtasks: Vec<MetricsSubtask> = subtasks
        .iter()
        .map(|c| MetricsSubtask {
            id: c.id.to_string(),
            task_id: c.task_id.to_string(),
            title: String::new(),
            status: status(c),
            position: 0,
            created_at: c.created_at.to_string(),
            effort: None,
        })
        .collect();
    in_progress_times(&rows, &tasks, &subtasks, now_ms)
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
    conn: &mut Conn,
    t: &TasksRow,
) -> Result<Option<(i64, ActualSource)>, AwmError> {
    actual_of_task_at(conn, t, Utc::now().timestamp_millis()).await
}

/// Actual time per task of `rows` (`actualByTask`): one activity and one effort read for all; tasks without are absent.
pub(crate) async fn actual_by_task(
    conn: &mut Conn,
    rows: &[TasksRow],
    ids: &[String],
) -> Result<HashMap<String, (i64, ActualSource)>, AwmError> {
    use awm_db::repo::task_queries::rollups;
    let activity = rollups::time_rows(conn, ids).await?;
    let effort: HashMap<String, Option<f64>> =
        rollups::effort(conn, ids).await?.into_iter().collect();
    let current: Vec<Current> = rows
        .iter()
        .map(|t| Current {
            id: &t.id,
            task_id: &t.id,
            status: &t.status,
            created_at: &t.created_at,
        })
        .collect();
    let (tasks, _) = replay_in_progress(&activity, &current, &[], Utc::now().timestamp_millis());
    Ok(rows
        .iter()
        .filter_map(|t| {
            let effort = effort.get(&t.id).copied().flatten();
            task_actual(tasks.get(&t.id).copied(), effort).map(|a| (t.id.clone(), a))
        })
        .collect())
}

/// `actual_of_task` with open intervals running to `now_ms`.
pub async fn actual_of_task_at(
    conn: &mut Conn,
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
    conn: &mut Conn,
    task_id: &str,
    subs: &[Subtask],
) -> Result<BTreeMap<String, i64>, AwmError> {
    subtask_actuals_at(conn, task_id, subs, Utc::now().timestamp_millis()).await
}

/// `subtask_actuals` with open intervals running to `now_ms`.
pub async fn subtask_actuals_at(
    conn: &mut Conn,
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
    conn: &mut Conn,
    task_id: &str,
) -> Result<Option<Option<String>>, AwmError> {
    Ok(repo::raw_summary(conn, task_id).await?)
}

/// The task's handoff summary (`TaskDetail.summary`; `summaryOf`).
pub async fn summary_of(conn: &mut Conn, task_id: &str) -> Result<Option<TaskSummary>, AwmError> {
    let raw = raw_summary_of(conn, task_id).await?.flatten();
    Ok(parse_summary(raw.as_deref()))
}

fn to_brief(
    (id, title, status, _): (String, String, String, String),
    s: TaskSummary,
) -> Result<HandoffBrief, AwmError> {
    let remaining = clip_utf16(&s.remaining_text(), HANDOFF_BRIEF_TEXT_MAX);
    Ok(HandoffBrief {
        task_id: id,
        title,
        status: parse_enum!(&status)?,
        agent_name: s.agent_name,
        user_name: s.user_name,
        created_at: s.created_at,
        changed: clip_utf16(&s.changed, HANDOFF_BRIEF_TEXT_MAX),
        remaining,
    })
}

/// Latest handoffs of a project's tasks, newest first (by summary createdAt, then rowid), texts truncated. Invalid
/// stored values are skipped (`recentHandoffs`).
pub async fn recent_handoffs(
    conn: &mut Conn,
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
    conn: &mut Conn,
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
#[cfg(test)]
mod plan_tests;
