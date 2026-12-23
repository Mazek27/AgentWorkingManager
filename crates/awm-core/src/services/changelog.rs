//! Port of `services/changelog.ts`: the read-only changelog export (CONTRACT "Changelog export"): no activity rows, no
//! events. SQL lives in `awm_db::repo::changelog`; the Markdown renderer is `changelog_markdown`.
//!
//! STAND-INs: `taskCompletions` (metrics service, not ported yet) is [`task_completions`] below, the part of the status
//! replay a changelog needs; the live custom fields (fields service) come from `repo::changelog::live_fields`.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::task_fields::{field_values_by_task, named_field_values};
use super::task_queries::{TaskListItems, effort_totals_of, parse_summary, task_items};
use crate::errors::AwmError;
use crate::webhooks::js::clip;
use awm_db::repo::changelog as repo;
use awm_db::repo::task_fields::{Bind, SqlFrag, ValuesMode};
use awm_db::repo::task_queries::rollups;
use awm_db::rows::{ActivityRow, CustomFieldsRow};
use awm_db::sqlx::{Connection, SqliteConnection};
use awm_shared::helpers::model_prices::{DEFAULT_MODEL_PRICES, ModelPrices};
use awm_shared::model_a::{CustomField, Effort, FieldValue, Status};
use awm_shared::model_c::{
    ChangelogEntry, ChangelogProject, ChangelogSubtask, ChangelogSummarySource,
    EXPORT_SUMMARY_MAX_CHARS, ProjectChangelog,
};
use chrono::{DateTime, NaiveDate, SecondsFormat, TimeZone, Utc};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

/// `truncateSummary`: truncates to `max` chars (UTF-16 units), ending in "…".
pub fn truncate_summary(text: &str, max: usize) -> String {
    clip(text, max)
}

/// `truncateSummary` with the export cap (`EXPORT_SUMMARY_MAX_CHARS`).
pub fn truncate_summary_default(text: &str) -> String {
    truncate_summary(text, EXPORT_SUMMARY_MAX_CHARS)
}

/// Start of a paragraph appended to notes by add_note before protocol 15: `[2026-10-07T20:15:00Z] `.
static NOTE_ENTRY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\n\n)\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\](?: |$)").unwrap()
});

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `pickSummary`: fallback summary from the notes: the last timestamped paragraph without its `[ts] ` prefix; the whole
/// trimmed notes when there is no timestamped paragraph; `None` when empty. Capped.
pub fn pick_summary(notes: Option<&str>) -> Option<String> {
    let text = js_trim(notes?);
    if text.is_empty() {
        return None;
    }
    // `matchAll` finds non-overlapping matches left to right: the last one is what the loop leaves.
    let body = match NOTE_ENTRY_RE.find_iter(text).last() {
        Some(m) => js_trim(&text[m.end()..]),
        None => text,
    };
    (!body.is_empty()).then(|| truncate_summary_default(body))
}

/// `noteSummary`: the summary of a task without a handoff: its newest task-level note entry, else (boards from before
/// note entries) the last timestamped paragraph of `notes`. Capped; `None` when there is neither.
pub fn note_summary(last_entry_body: Option<&str>, notes: Option<&str>) -> Option<String> {
    match last_entry_body.map(js_trim).filter(|b| !b.is_empty()) {
        Some(body) => Some(truncate_summary_default(body)),
        None => pick_summary(notes),
    }
}

/// `resolveChangelogRange` (shared): a date-only bound is the start / end of that UTC day, anything else an ISO
/// datetime normalised to UTC with millis. A value that is not a date is an `InvalidInput` (Node: a `RangeError`).
pub fn resolve_changelog_range(
    since: Option<&str>,
    until: Option<&str>,
) -> Result<(Option<String>, Option<String>), AwmError> {
    let bound = |v: Option<&str>, end: bool| -> Result<Option<String>, AwmError> {
        let Some(v) = v.filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        if v.len() == 10 && NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok() {
            return Ok(Some(format!(
                "{v}T{}Z",
                if end { "23:59:59.999" } else { "00:00:00.000" }
            )));
        }
        let at = DateTime::parse_from_rfc3339(v)
            .map_err(|_| AwmError::InvalidInput(format!("Invalid date: {v}")))?;
        Ok(Some(
            at.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        ))
    };
    Ok((bound(since, false)?, bound(until, true)?))
}

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct ChangelogConfig {
    /// The price table (default `DEFAULT_MODEL_PRICES`).
    pub prices: Option<ModelPrices>,
}

/// `ChangelogOptions`.
#[derive(Debug, Clone, Default)]
pub struct ChangelogOptions {
    /// `YYYY-MM-DD` or ISO-8601 (see [`resolve_changelog_range`]); validated at the boundary.
    pub since: Option<String>,
    pub until: Option<String>,
    pub include_subtasks: bool,
    /// Default true (`None` = true).
    pub include_archived: Option<bool>,
}

#[derive(Clone)]
pub struct ChangelogService {
    ctx: ServiceContext,
    prices: ModelPrices,
}

impl Service for ChangelogService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            prices: svc
                .config::<ChangelogConfig>()
                .prices
                .clone()
                .unwrap_or_else(|| DEFAULT_MODEL_PRICES.clone()),
        }
    }
}

// --- the status replay (STAND-IN for `taskCompletions`, metrics service)

/// Who finished a task and when (the latest transition to `done`; creation in `done` counts).
#[derive(Debug, Clone, PartialEq)]
pub struct TaskCompletion {
    pub at: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
}

type Who = (Option<String>, Option<String>);

struct Track {
    status: Status,
    since: i64,
    closed: bool,
    deleted: bool,
    done_at: Option<i64>,
    done_by: Option<Who>,
    review_by: Option<Who>,
}

fn status_of(v: Option<&Value>) -> Option<Status> {
    serde_json::from_value(v?.clone()).ok()
}

fn parse_ms(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s).map_or(0, |d| d.timestamp_millis())
}

fn iso_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map_or_else(String::new, |d| {
            d.to_rfc3339_opts(SecondsFormat::Millis, true)
        })
}

/// What the replay needs of a task that is `done` now.
struct CurrentTask {
    id: String,
    created_at: String,
}

/// `taskCompletions` over task-level rows (oldest first, `REPLAY_TYPES`; subtask rows and `task.restored` never reach a
/// changelog) of tasks that are `done` now: tasks whose transition to `done` is not in the log are absent.
fn task_completions(
    rows: &[ActivityRow],
    tasks: &[CurrentTask],
) -> Result<HashMap<String, TaskCompletion>, AwmError> {
    let db: HashMap<&str, &CurrentTask> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut tracks: HashMap<String, Track> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let new_track = |status: Status, since: i64, actor: &Who| Track {
        status,
        since,
        closed: false,
        deleted: false,
        done_at: (status == Status::Done).then_some(since),
        done_by: (status == Status::Done).then(|| actor.clone()),
        review_by: (status == Status::InReview).then(|| actor.clone()),
    };
    for row in rows {
        let Some(task_id) = row.task_id.as_deref() else {
            continue;
        };
        let t = parse_ms(&row.created_at);
        let actor: Who = (row.agent_id.clone(), row.agent_name.clone());
        let payload: Map<String, Value> = serde_json::from_str(&row.payload)
            .map_err(|e| AwmError::Internal(format!("activity {}: bad payload: {e}", row.id)))?;
        let ty = row.r#type.as_str();
        if ty == "task.created" {
            if tracks.contains_key(task_id) {
                continue;
            }
            let status = status_of(payload.get("status")).unwrap_or(Status::Todo);
            tracks.insert(task_id.to_string(), new_track(status, t, &actor));
            order.push(task_id.to_string());
            continue;
        }
        if !matches!(
            ty,
            "task.status_changed" | "task.claimed" | "task.released" | "task.deleted"
        ) {
            continue;
        }
        // `implicit`: a track first seen in a transition row (created before activity existed).
        if !tracks.contains_key(task_id) {
            let created = db.get(task_id).map_or(t, |c| parse_ms(&c.created_at));
            let mut tr = new_track(
                status_of(payload.get("from")).unwrap_or(Status::Todo),
                created.min(t),
                &(None, None),
            );
            tr.done_at = None;
            tr.done_by = None;
            tracks.insert(task_id.to_string(), tr);
            order.push(task_id.to_string());
        }
        let tr = tracks.get_mut(task_id).expect("track just inserted");
        if ty == "task.deleted" {
            if !tr.closed {
                tr.closed = true;
                tr.deleted = true;
            }
            continue;
        }
        let to = match ty {
            "task.claimed" => Some(Status::InProgress),
            "task.released" => status_of(payload.get("statusTo")),
            _ => status_of(payload.get("to")),
        };
        let Some(to) = to else { continue };
        if tr.closed || to == tr.status {
            continue;
        }
        let from = tr.status;
        tr.status = to;
        tr.since = tr.since.max(t);
        if to == Status::InReview {
            tr.review_by = Some(actor.clone());
        }
        if to == Status::Done {
            tr.done_at = Some(t);
            // Review gate: an approval (in_review -> done) credits the work to whoever submitted it for review.
            tr.done_by = Some(match (&from, &tr.review_by) {
                (Status::InReview, Some(r)) => r.clone(),
                _ => actor.clone(),
            });
        }
    }
    // The row's current state is authoritative (heals missing / legacy rows): every task here is `done` now.
    for cur in tasks {
        let tr = tracks.entry(cur.id.clone()).or_insert_with(|| {
            order.push(cur.id.clone());
            let mut tr = new_track(Status::Done, parse_ms(&cur.created_at), &(None, None));
            tr.done_at = None;
            tr.done_by = None;
            tr
        });
        if tr.closed {
            continue;
        }
        tr.status = Status::Done;
        tr.closed = true;
    }
    let mut out = HashMap::new();
    for id in order {
        let tr = &tracks[&id];
        if tr.deleted || tr.status != Status::Done {
            continue;
        }
        let Some(at) = tr.done_at else { continue };
        let (agent_id, agent_name) = tr.done_by.clone().unwrap_or((None, None));
        out.insert(
            id,
            TaskCompletion {
                at: iso_ms(at),
                agent_id,
                agent_name,
            },
        );
    }
    Ok(out)
}

// --- the service

fn bad(what: &str, id: &str, e: impl std::fmt::Display) -> AwmError {
    AwmError::Internal(format!("task {id}: bad {what}: {e}"))
}

fn live_field(row: CustomFieldsRow) -> Result<CustomField, AwmError> {
    let json = |v: String| -> Result<CustomField, serde_json::Error> {
        let mut o = Map::new();
        o.insert("id".into(), row.id.clone().into());
        o.insert("projectId".into(), row.project_id.clone().into());
        o.insert("name".into(), row.name.clone().into());
        o.insert("onCard".into(), row.on_card.into());
        o.insert("inList".into(), row.in_list.into());
        o.insert("filterable".into(), row.filterable.into());
        o.insert("required".into(), row.required.into());
        o.insert("position".into(), row.position.into());
        o.insert("archivedAt".into(), row.archived_at.clone().into());
        o.insert("createdAt".into(), row.created_at.clone().into());
        o.insert("updatedAt".into(), row.updated_at.clone().into());
        o.insert("type".into(), row.r#type.clone().into());
        o.insert("options".into(), serde_json::from_str(&v)?);
        serde_json::from_value(Value::Object(o))
    };
    let (id, options) = (row.id.clone(), row.options.clone());
    json(options).map_err(|e| bad("custom field", &id, e))
}

fn round4(n: f64) -> f64 {
    ((n * 10_000.0) + 0.5).floor() / 10_000.0
}

impl ChangelogService {
    /// `build(projectId, opts)` (Node name `build`) at the current time.
    pub async fn build_changelog(
        &self,
        project_id: &str,
        opts: &ChangelogOptions,
    ) -> Result<ProjectChangelog, AwmError> {
        self.build_changelog_at(project_id, opts, Utc::now().timestamp_millis())
            .await
    }

    /// `build(projectId, opts, nowMs)`: the done tasks of the project that completed in the range, newest first.
    pub async fn build_changelog_at(
        &self,
        project_id: &str,
        opts: &ChangelogOptions,
        now_ms: i64,
    ) -> Result<ProjectChangelog, AwmError> {
        // One read transaction: tasks, summaries, activity and subtasks come from the same snapshot.
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut rx = c.begin().await?;
        let out = self
            .build_changelog_on(&mut rx, project_id, opts, now_ms)
            .await?;
        rx.commit().await?;
        Ok(out)
    }

    /// [`Self::build_changelog_at`] on the caller's connection (inside its transaction, as the digest does).
    pub async fn build_changelog_on(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        opts: &ChangelogOptions,
        now_ms: i64,
    ) -> Result<ProjectChangelog, AwmError> {
        let (since, until) = resolve_changelog_range(opts.since.as_deref(), opts.until.as_deref())?;
        let project = awm_db::repo::projects::get(conn, project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let ids = repo::candidate_ids(conn, project_id, since.as_deref(), until.as_deref()).await?;
        let ids_json = Value::from(ids.clone()).to_string();
        let items = task_items(conn, &ids, None).await?;
        let TaskListItems::Full(done) = items else {
            return Err(AwmError::Internal("changelog: unexpected task view".into()));
        };
        let extras: HashMap<String, _> = rollups::task_rows(conn, &ids)
            .await?
            .into_iter()
            .map(|r| (r.id.clone(), r))
            .collect();
        let rows = repo::replay_rows(conn, &ids_json).await?;
        let effort_rows = repo::effort_rows(conn, &ids_json).await?;
        let done_subtasks = if opts.include_subtasks {
            repo::done_subtasks(conn, &ids_json).await?
        } else {
            Vec::new()
        };
        let last_entries = repo::last_entries(conn, &ids_json).await?;
        let live_fields: Vec<CustomField> = repo::live_fields(conn, project_id)
            .await?
            .into_iter()
            .map(live_field)
            .collect::<Result<_, _>>()?;
        let mut field_values = HashMap::new();
        if !live_fields.is_empty() {
            let scope = SqlFrag {
                sql: "tasks.id IN (SELECT value FROM json_each(?))".to_string(),
                binds: vec![Bind::Text(ids_json.clone())],
            };
            field_values = field_values_by_task(conn, &scope, ValuesMode::All).await?;
        }
        let include_archived = opts.include_archived.unwrap_or(true);
        let done: Vec<_> = done
            .into_iter()
            .filter(|t| include_archived || t.archived_at.is_none())
            .collect();
        let current: Vec<CurrentTask> = done
            .iter()
            .map(|t| CurrentTask {
                id: t.id.clone(),
                created_at: t.created_at.clone(),
            })
            .collect();
        let completions = task_completions(&rows, &current)?;
        let mut last_entry: HashMap<&str, &str> = HashMap::new();
        for (task_id, body) in &last_entries {
            last_entry.insert(task_id, body);
        }
        let mut subs_by_task: HashMap<&str, Vec<ChangelogSubtask>> = HashMap::new();
        for (task_id, title) in &done_subtasks {
            subs_by_task
                .entry(task_id)
                .or_default()
                .push(ChangelogSubtask {
                    title: title.clone(),
                    status: awm_shared::model_a::SubtaskStatus::Done,
                });
        }
        let mut efforts: HashMap<&str, Vec<Effort>> = HashMap::new();
        for (task_id, json) in &effort_rows {
            if let Ok(e) = serde_json::from_str::<Effort>(json) {
                efforts.entry(task_id).or_default().push(e);
            }
        }

        let mut entries: Vec<ChangelogEntry> = Vec::new();
        for t in &done {
            let completion = completions.get(&t.id);
            let completed_at = completion.map_or_else(|| t.created_at.clone(), |c| c.at.clone());
            if since.as_ref().is_some_and(|s| completed_at < *s)
                || until.as_ref().is_some_and(|u| completed_at > *u)
            {
                continue;
            }
            let extra = extras.get(&t.id);
            let fields: BTreeMap<String, FieldValue> =
                named_field_values(&live_fields, field_values.get(&t.id))
                    .into_iter()
                    .filter_map(|(k, v)| Some((k, serde_json::from_value(v).ok()?)))
                    .collect();
            let handoff = parse_summary(extra.and_then(|e| e.summary.as_deref()));
            let (summary, summary_source) = match handoff
                .as_ref()
                .map(|h| js_trim(&h.changed))
                .filter(|c| !c.is_empty())
            {
                Some(changed) => (
                    Some(truncate_summary_default(changed)),
                    Some(ChangelogSummarySource::Handoff),
                ),
                None => {
                    let s = note_summary(
                        last_entry.get(t.id.as_str()).copied(),
                        extra.and_then(|e| e.notes.as_deref()),
                    );
                    let src = s.is_some().then_some(ChangelogSummarySource::Notes);
                    (s, src)
                }
            };
            let list = |raw: Option<&String>, what: &str| -> Result<Vec<String>, AwmError> {
                raw.map_or(Ok(Vec::new()), |r| {
                    serde_json::from_str(r).map_err(|e| bad(what, &t.id, e))
                })
            };
            let cost = effort_totals_of(
                efforts.get(t.id.as_str()).map_or(&[][..], Vec::as_slice),
                &self.prices,
            )
            .and_then(|e| e.cost_usd)
            .flatten();
            entries.push(ChangelogEntry {
                task_id: t.id.clone(),
                title: t.title.clone(),
                completed_at,
                completed_by: completion.and_then(|c| c.agent_name.clone()),
                summary,
                summary_source,
                remaining: handoff.map(|h| h.remaining_text()).unwrap_or_default(),
                commits: list(extra.map(|e| &e.commits), "commits")?,
                files: list(extra.map(|e| &e.files), "files")?,
                open_subtasks: (t.subtask_counts.total - t.subtask_counts.done).max(0) as u64,
                archived: t.archived_at.is_some(),
                fields: (!fields.is_empty()).then_some(fields),
                subtasks: opts
                    .include_subtasks
                    .then(|| subs_by_task.remove(t.id.as_str()).unwrap_or_default()),
                due_date: t.due_date.clone(),
                cost_usd: Some(cost),
            });
        }
        entries.sort_by(|a, b| {
            b.completed_at
                .cmp(&a.completed_at)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });

        let priced: Vec<f64> = entries
            .iter()
            .filter_map(|e| e.cost_usd.flatten())
            .collect();
        Ok(ProjectChangelog {
            project: ChangelogProject {
                id: project.id,
                name: project.name,
            },
            since,
            until,
            generated_at: iso_ms(now_ms),
            total: entries.len() as u64,
            entries,
            cost_usd: Some((!priced.is_empty()).then(|| round4(priced.iter().sum()))),
        })
    }
}

#[cfg(test)]
mod tests;
