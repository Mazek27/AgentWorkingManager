//! Port of `packages/server/src/services/metrics.ts` (CONTRACT "Metrics"): the status replay of the activity log
//! (`compute_metrics`, `task_completions`, `in_progress_times`), the effort / cost block (`compute_effort`), the
//! estimate-error block and the read-only `MetricsService::for_project`. Everything but the service is pure.
//!
//! JS semantics kept: `Math.round` (halves up, also for negatives; `js_round`), insertion-ordered `Map`s (`OMap`),
//! stable sorts, `localeCompare` (`locale_compare`, an ASCII-focused ICU approximation).

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::handoff_feedback::handoff_feedback_stats;
use super::sessions::{SessionOptions, SessionRow, actor_key, build_sessions};
use super::throughput::{compute_throughput, throughput_span_start};
use crate::errors::AwmError;
use crate::util::iso;
use awm_db::repo::metrics as repo;
use awm_shared::helpers::model_prices::{
    DEFAULT_MODEL_PRICES, EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::model_a::{
    ActivityType, ESTIMATE_RATIO_BUCKETS, ESTIMATE_SIZE_MINUTES, Effort, Estimate, Status,
    SubtaskStatus,
};
use awm_shared::model_c::{
    AgentEffort, AgentMetrics, AgentOpenDone, CostPrice, CostSource, CostTask, DurationStats,
    EstimateErrorGroup, METRICS_EFFORT_STEPS_MAX, METRICS_TASKS_MAX,
    METRICS_THROUGHPUT_WEEKS_DEFAULT, METRICS_UI_AGENT_NAME, MetricsCost, MetricsEffort,
    MetricsEstimates, MetricsTotals, ModelEffort, ProjectMetrics, ProjectThroughput,
    SESSION_GAP_MS, StatusMs, StepEffort, SubtaskMetrics, TaskMetrics,
};
use chrono::{DateTime, NaiveDate};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashMap;

#[cfg(test)]
mod tests;

// ---------------------------------------------------------------------------
// JS helpers
// ---------------------------------------------------------------------------

/// `Math.round`: halves go up (also for negatives).
fn js_round(x: f64) -> f64 {
    let r = x.floor();
    if x - r >= 0.5 { r + 1.0 } else { r }
}

/// `Date.parse` of an ISO string (offset or date-only forms); 0 where JS gives NaN (rows come from the database).
fn parse_ms(s: &str) -> i64 {
    if let Ok(d) = DateTime::parse_from_rfc3339(s) {
        return d.timestamp_millis();
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map_or(0, |d| d.and_utc().timestamp_millis())
}

/// `new Date(ms).toISOString()`.
fn iso_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms).map_or_else(String::new, iso)
}

/// `String.prototype.trim` (JS white space: Unicode `White_Space` without U+0085, plus U+FEFF).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}

/// Primary weight of a character in ICU root collation, for the characters of names, titles and model ids: white
/// space < punctuation (in ICU's order) < digits < letters (case-insensitively) < anything else by code point.
fn primary(c: char) -> (u8, u32) {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if c.is_whitespace() {
        return (0, 0);
    }
    if let Some(i) = PUNCT.find(c) {
        return (1, i as u32);
    }
    match c {
        '0'..='9' => (2, c as u32),
        _ if c.is_alphabetic() => (3, c.to_lowercase().next().map_or(c as u32, |l| l as u32)),
        _ => (4, c as u32),
    }
}

/// `a.localeCompare(b)`: primary weights first, then lower case before upper case at the first difference.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    a.chars()
        .map(primary)
        .cmp(b.chars().map(primary))
        .then_with(|| {
            a.chars()
                .zip(b.chars())
                .find(|(x, y)| x != y)
                .map_or(Ordering::Equal, |(x, y)| {
                    y.is_lowercase().cmp(&x.is_lowercase())
                })
        })
}

/// A JS `Map` that iterates in insertion order.
struct OMap<V> {
    index: HashMap<String, usize>,
    items: Vec<(String, V)>,
}

impl<V> OMap<V> {
    fn new() -> Self {
        Self {
            index: HashMap::new(),
            items: Vec::new(),
        }
    }

    fn get(&self, key: &str) -> Option<&V> {
        self.index.get(key).map(|&i| &self.items[i].1)
    }

    /// The value of `key`, inserting `make()` first when absent.
    fn entry(&mut self, key: &str, make: impl FnOnce() -> V) -> &mut V {
        let i = match self.index.get(key) {
            Some(&i) => i,
            None => {
                self.items.push((key.to_string(), make()));
                self.index.insert(key.to_string(), self.items.len() - 1);
                self.items.len() - 1
            }
        };
        &mut self.items[i].1
    }

    fn keys(&self) -> impl Iterator<Item = &str> {
        self.items.iter().map(|(k, _)| k.as_str())
    }

    fn values(&self) -> impl Iterator<Item = &V> {
        self.items.iter().map(|(_, v)| v)
    }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/// One activity row as `compute_metrics` needs it (rows ordered by `created_at`, then insertion).
#[derive(Debug, Clone)]
pub struct MetricsRow {
    pub activity_type: ActivityType,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub payload: Map<String, Value>,
    pub created_at: String,
}

/// A current task row.
#[derive(Debug, Clone)]
pub struct MetricsTask {
    pub id: String,
    pub title: String,
    /// `AWM-12`, for the cost block's task list.
    pub task_key: Option<String>,
    pub status: Status,
    pub created_at: String,
    pub archived_at: Option<String>,
    pub estimate: Option<Estimate>,
    /// Assignee, for `byAgent.open`.
    pub assigned_agent_id: Option<String>,
    /// Effective budget in USD (the task's own, else the project default), for the cost block.
    pub budget_usd: Option<f64>,
}

impl MetricsTask {
    /// A task with no key, estimate, assignee or budget.
    pub fn new(id: &str, status: Status, created_at: &str) -> Self {
        Self {
            id: id.to_string(),
            title: id.to_string(),
            task_key: None,
            status,
            created_at: created_at.to_string(),
            archived_at: None,
            estimate: None,
            assigned_agent_id: None,
            budget_usd: None,
        }
    }
}

/// A current (live) subtask row.
#[derive(Debug, Clone)]
pub struct MetricsSubtask {
    pub id: String,
    pub task_id: String,
    pub title: String,
    pub status: Status,
    pub position: i64,
    pub created_at: String,
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone)]
pub struct MetricsAgent {
    pub id: String,
    pub name: String,
    pub last_seen_at: String,
}

#[derive(Debug, Clone)]
pub struct MetricsInput {
    pub project_id: String,
    pub rows: Vec<MetricsRow>,
    pub tasks: Vec<MetricsTask>,
    pub subtasks: Vec<MetricsSubtask>,
    pub agents: Vec<MetricsAgent>,
    /// Window (ISO); `now` (ms) caps open intervals and is reported as `generatedAt`.
    pub from: String,
    pub to: String,
    pub now: i64,
    pub include_subtasks: bool,
    pub include_archived: bool,
    /// Weekly throughput buckets ending with the week of `now` (default METRICS_THROUGHPUT_WEEKS_DEFAULT).
    pub weeks: Option<i64>,
}

/// The model price table and where it comes from (`EffectiveModelPrices`).
#[derive(Debug, Clone)]
pub struct EffectivePrices {
    pub prices: ModelPrices,
    pub source: CostSource,
}

impl Default for EffectivePrices {
    fn default() -> Self {
        Self {
            prices: DEFAULT_MODEL_PRICES.clone(),
            source: CostSource::Default,
        }
    }
}

impl EffectivePrices {
    /// From the `(prices, from_env)` pair of `agent_cost::effective_model_prices`.
    pub fn new(prices: ModelPrices, from_env: bool) -> Self {
        Self {
            prices,
            source: if from_env {
                CostSource::Env
            } else {
                CostSource::Default
            },
        }
    }
}

// ---------------------------------------------------------------------------
// Status replay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct Actor {
    agent_id: Option<String>,
    agent_name: Option<String>,
}

fn status_idx(s: Status) -> usize {
    match s {
        Status::Todo => 0,
        Status::InProgress => 1,
        Status::InReview => 2,
        Status::Done => 3,
        Status::Blocked => 4,
    }
}

fn status_ms(ms: &[i64; 5]) -> StatusMs {
    StatusMs {
        todo: ms[0].max(0) as u64,
        in_progress: ms[1].max(0) as u64,
        in_review: ms[2].max(0) as u64,
        done: ms[3].max(0) as u64,
        blocked: ms[4].max(0) as u64,
    }
}

fn status_of(v: Option<&Value>) -> Option<Status> {
    serde_json::from_value(v?.clone()).ok()
}

/// Status replay of one task or subtask.
#[derive(Debug, Clone)]
struct Track {
    id: String,
    /// The task itself, or the subtask's parent.
    task_id: String,
    title: String,
    status: Status,
    since: i64,
    ms: [i64; 5],
    closed: bool,
    deleted: bool,
    /// A subtask closed because its task was deleted (reopened when the task is restored).
    closed_with_task: bool,
    /// A real transition happened inside the window.
    touched: bool,
    /// Latest transition to done (creation in `done` counts) and who made it.
    done_at: Option<i64>,
    done_by: Option<Actor>,
    /// Who made the latest transition to `in_review` (review gate).
    review_by: Option<Actor>,
    first_in_progress_at: Option<i64>,
}

impl Track {
    fn new(
        id: &str,
        task_id: &str,
        title: &str,
        status: Status,
        since: i64,
        actor: &Actor,
    ) -> Self {
        Self {
            id: id.to_string(),
            task_id: task_id.to_string(),
            title: title.to_string(),
            status,
            since,
            ms: [0; 5],
            closed: false,
            deleted: false,
            closed_with_task: false,
            touched: false,
            done_at: (status == Status::Done).then_some(since),
            done_by: (status == Status::Done).then(|| actor.clone()),
            review_by: (status == Status::InReview).then(|| actor.clone()),
            first_in_progress_at: (status == Status::InProgress).then_some(since),
        }
    }

    fn total_ms(&self) -> i64 {
        self.ms.iter().sum()
    }
}

/// Replay window: intervals are clipped to `[from, end]`; `touched` / last activity use `[from, to]`.
#[derive(Debug, Clone, Copy)]
struct Window {
    from: i64,
    to: i64,
    end: i64,
}

impl Window {
    fn contains(&self, t: i64) -> bool {
        t >= self.from && t <= self.to
    }

    fn add_interval(&self, tr: &mut Track, until: i64) {
        let lo = tr.since.max(self.from);
        let hi = until.min(self.end);
        if hi > lo {
            tr.ms[status_idx(tr.status)] += hi - lo;
        }
    }

    fn transition(&self, tr: &mut Track, to: Status, t: i64, actor: &Actor) {
        if tr.closed || to == tr.status {
            return;
        }
        self.add_interval(tr, t);
        let from = tr.status;
        tr.status = to;
        tr.since = tr.since.max(t);
        if self.contains(t) {
            tr.touched = true;
        }
        if to == Status::InReview {
            tr.review_by = Some(actor.clone());
        }
        if to == Status::Done {
            tr.done_at = Some(t);
            // Review gate: an approval (in_review -> done) credits the work to whoever submitted it for review.
            tr.done_by = match (&tr.review_by, from) {
                (Some(r), Status::InReview) => Some(r.clone()),
                _ => Some(actor.clone()),
            };
        }
        if to == Status::InProgress && tr.first_in_progress_at.is_none() {
            tr.first_in_progress_at = Some(t);
        }
    }

    fn close(&self, tr: &mut Track, t: i64, deleted: bool) {
        if tr.closed {
            return;
        }
        self.add_interval(tr, t);
        tr.closed = true;
        tr.deleted = deleted;
        if deleted && self.contains(t) {
            tr.touched = true;
        }
    }

    /// Reopens a track closed by a delete (soft delete: `task.restored` / `subtask.restored`).
    fn reopen(&self, tr: &mut Track, t: i64) {
        if !tr.closed || !tr.deleted {
            return;
        }
        tr.closed = false;
        tr.deleted = false;
        tr.closed_with_task = false;
        tr.since = tr.since.max(t);
        if self.contains(t) {
            tr.touched = true;
        }
    }
}

/// An insertion-ordered set of tracks by id.
struct Tracks(OMap<Track>);

impl Tracks {
    fn get_mut(&mut self, id: &str) -> Option<&mut Track> {
        self.0
            .index
            .get(id)
            .copied()
            .map(move |i| &mut self.0.items[i].1)
    }

    fn has(&self, id: &str) -> bool {
        self.0.index.contains_key(id)
    }

    fn insert(&mut self, tr: Track) {
        let id = tr.id.clone();
        self.0.entry(&id, || tr);
    }

    fn iter(&self) -> impl Iterator<Item = &Track> {
        self.0.values()
    }

    fn iter_mut(&mut self) -> impl Iterator<Item = &mut Track> {
        self.0.items.iter_mut().map(|(_, v)| v)
    }
}

/// What the replay needs of a current task or subtask.
struct Current<'a> {
    id: &'a str,
    /// The parent task (subtasks); `None` = the id itself.
    task_id: Option<&'a str>,
    title: &'a str,
    status: Status,
    created_at: &'a str,
}

struct Replay {
    task_tracks: Tracks,
    sub_tracks: Tracks,
    /// Newest row per task up to `to`, for ordering the task list.
    last_activity: HashMap<String, i64>,
}

fn sorted_rows(rows: &[MetricsRow]) -> Vec<&MetricsRow> {
    let mut v: Vec<&MetricsRow> = rows.iter().collect();
    v.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    v
}

/// Track of an entity first seen in a transition row (created before activity existed).
fn implicit<'a>(
    tracks: &'a mut Tracks,
    row: &MetricsRow,
    id: &str,
    task_id: &str,
    t: i64,
    cur: Option<&Current>,
) -> &'a mut Track {
    if !tracks.has(id) {
        let created = cur.map_or(t, |c| parse_ms(c.created_at));
        let title = match cur {
            Some(c) => c.title.to_string(),
            None => row
                .payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        };
        let from = status_of(row.payload.get("from")).unwrap_or(Status::Todo);
        let mut tr = Track::new(id, task_id, &title, from, created.min(t), &Actor::default());
        tr.done_at = None;
        tr.done_by = None;
        tracks.insert(tr);
    }
    tracks.get_mut(id).expect("inserted above")
}

/// Status replay of a project's tasks and subtasks (CONTRACT "Metrics", Status replay): the shared basis of
/// `compute_metrics` and `task_completions`. `rows` must be sorted (`sorted_rows`).
fn replay_status(
    rows: &[&MetricsRow],
    tasks: &[Current],
    subtasks: &[Current],
    w: Window,
) -> Replay {
    let db_tasks: HashMap<&str, &Current> = tasks.iter().map(|c| (c.id, c)).collect();
    let db_subs: HashMap<&str, &Current> = subtasks.iter().map(|c| (c.id, c)).collect();
    let mut tt = Tracks(OMap::new());
    let mut st = Tracks(OMap::new());
    let mut last_activity: HashMap<String, i64> = HashMap::new();

    for row in rows {
        let t = parse_ms(&row.created_at);
        let actor = Actor {
            agent_id: row.agent_id.clone(),
            agent_name: row.agent_name.clone(),
        };
        let title_of = |fallback: Option<&&Current>| {
            row.payload
                .get("title")
                .and_then(Value::as_str)
                .map_or_else(
                    || fallback.map_or(String::new(), |c| c.title.to_string()),
                    str::to_string,
                )
        };
        if let Some(task_id) = row.task_id.as_deref().filter(|s| !s.is_empty())
            && t <= w.to
        {
            let e = last_activity.entry(task_id.to_string()).or_insert(0);
            *e = (*e).max(t);
        }
        let task_id = row.task_id.as_deref().filter(|s| !s.is_empty());
        let sub_id = row.subtask_id.as_deref().filter(|s| !s.is_empty());
        use ActivityType as A;
        match (task_id, sub_id) {
            (Some(task_id), None) => match row.activity_type {
                A::TaskCreated => {
                    if tt.has(task_id) {
                        continue;
                    }
                    let title = title_of(db_tasks.get(task_id));
                    let status = status_of(row.payload.get("status")).unwrap_or(Status::Todo);
                    tt.insert(Track::new(task_id, task_id, &title, status, t, &actor));
                }
                A::TaskStatusChanged | A::TaskClaimed | A::TaskReleased => {
                    let to = match row.activity_type {
                        A::TaskClaimed => Some(Status::InProgress),
                        A::TaskReleased => status_of(row.payload.get("statusTo")),
                        _ => status_of(row.payload.get("to")),
                    };
                    if let Some(to) = to {
                        let cur = db_tasks.get(task_id).copied();
                        let tr = implicit(&mut tt, row, task_id, task_id, t, cur);
                        w.transition(tr, to, t, &actor);
                    }
                }
                A::TaskDeleted => {
                    let cur = db_tasks.get(task_id).copied();
                    let tr = implicit(&mut tt, row, task_id, task_id, t, cur);
                    w.close(tr, t, true);
                    // Deleting a task writes no subtask.deleted rows; its subtasks disappear with it.
                    for sub in st.iter_mut() {
                        if sub.task_id != task_id || sub.closed {
                            continue;
                        }
                        w.close(sub, t, true);
                        sub.closed_with_task = true;
                    }
                }
                A::TaskRestored => {
                    if let Some(tr) = tt.get_mut(task_id) {
                        w.reopen(tr, t);
                    }
                    for sub in st.iter_mut() {
                        if sub.task_id == task_id && sub.closed_with_task {
                            w.reopen(sub, t);
                        }
                    }
                }
                _ => {}
            },
            (Some(task_id), Some(id)) => match row.activity_type {
                A::SubtaskCreated => {
                    if st.has(id) {
                        continue;
                    }
                    let title = title_of(db_subs.get(id));
                    let status = status_of(row.payload.get("status")).unwrap_or(Status::Todo);
                    st.insert(Track::new(id, task_id, &title, status, t, &actor));
                }
                A::SubtaskStatusChanged => {
                    if let Some(to) = status_of(row.payload.get("to")) {
                        let cur = db_subs.get(id).copied();
                        let tr = implicit(&mut st, row, id, task_id, t, cur);
                        w.transition(tr, to, t, &actor);
                    }
                }
                A::SubtaskDeleted => {
                    let cur = db_subs.get(id).copied();
                    let tr = implicit(&mut st, row, id, task_id, t, cur);
                    w.close(tr, t, true);
                }
                A::SubtaskRestored => {
                    if let Some(tr) = st.get_mut(id) {
                        w.reopen(tr, t);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    // Open intervals run to min(to, now) in the row's current status (authoritative: heals missing / legacy rows).
    let finish = |tracks: &mut Tracks, current: &[Current]| {
        for cur in current {
            if !tracks.has(cur.id) {
                let task_id = cur.task_id.unwrap_or(cur.id);
                let mut tr = Track::new(
                    cur.id,
                    task_id,
                    cur.title,
                    cur.status,
                    parse_ms(cur.created_at),
                    &Actor::default(),
                );
                tr.done_at = None;
                tr.done_by = None;
                tracks.insert(tr);
            }
            let tr = tracks.get_mut(cur.id).expect("inserted above");
            if tr.closed {
                continue;
            }
            tr.title = cur.title.to_string();
            if tr.status != cur.status {
                tr.status = cur.status;
                if cur.status != Status::Done {
                    tr.done_at = None;
                }
            }
            w.add_interval(tr, w.end);
            tr.closed = true;
        }
        // Seen in activity but gone without a delete row: closed at their last state change, treated as deleted.
        for tr in tracks.iter_mut() {
            if !tr.closed {
                let at = tr.since;
                w.close(tr, at, true);
            }
        }
    };
    finish(&mut tt, tasks);
    finish(&mut st, subtasks);

    Replay {
        task_tracks: tt,
        sub_tracks: st,
        last_activity,
    }
}

fn task_currents(tasks: &[MetricsTask]) -> Vec<Current<'_>> {
    tasks
        .iter()
        .map(|t| Current {
            id: &t.id,
            task_id: None,
            title: &t.title,
            status: t.status,
            created_at: &t.created_at,
        })
        .collect()
}

fn subtask_currents(subtasks: &[MetricsSubtask]) -> Vec<Current<'_>> {
    subtasks
        .iter()
        .map(|s| Current {
            id: &s.id,
            task_id: Some(&s.task_id),
            title: &s.title,
            status: s.status,
            created_at: &s.created_at,
        })
        .collect()
}

/// Who finished a task and when (the latest transition to `done`; creation in `done` counts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskCompletion {
    pub at: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
}

/// Completion of every task that is `done` now, from the same replay as the metrics completion credit (no window).
/// Tasks whose transition to `done` is not in the activity log (legacy rows) are absent: callers fall back.
pub fn task_completions(
    rows: &[MetricsRow],
    tasks: &[MetricsTask],
    subtasks: &[MetricsSubtask],
) -> HashMap<String, TaskCompletion> {
    let sorted = sorted_rows(rows);
    let w = Window {
        from: i64::MIN,
        to: i64::MAX,
        end: i64::MAX,
    };
    let r = replay_status(
        &sorted,
        &task_currents(tasks),
        &subtask_currents(subtasks),
        w,
    );
    let mut out = HashMap::new();
    for tr in r.task_tracks.iter() {
        if tr.deleted || tr.status != Status::Done {
            continue;
        }
        let Some(at) = tr.done_at else { continue };
        out.insert(
            tr.id.clone(),
            TaskCompletion {
                at: iso_ms(at),
                agent_id: tr.done_by.as_ref().and_then(|a| a.agent_id.clone()),
                agent_name: tr.done_by.as_ref().and_then(|a| a.agent_name.clone()),
            },
        );
    }
    out
}

/// Time spent `in_progress` (ms, open intervals up to `now`) per task and subtask, from an unwindowed status replay
/// (CONTRACT "Estimates and actual time"). Entities with no such time are absent. Pure.
pub fn in_progress_times(
    rows: &[MetricsRow],
    tasks: &[MetricsTask],
    subtasks: &[MetricsSubtask],
    now: i64,
) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let sorted = sorted_rows(rows);
    let w = Window {
        from: i64::MIN,
        to: i64::MAX,
        end: now,
    };
    let r = replay_status(
        &sorted,
        &task_currents(tasks),
        &subtask_currents(subtasks),
        w,
    );
    let collect = |m: &Tracks| {
        m.iter()
            .filter(|tr| tr.ms[1] > 0)
            .map(|tr| (tr.id.clone(), tr.ms[1]))
            .collect::<HashMap<_, _>>()
    };
    (collect(&r.task_tracks), collect(&r.sub_tracks))
}

/// Where a task's actual time comes from (`taskActual().source`).
pub use awm_shared::model_a::ActualSource;

/// A task's actual time: its time `in_progress` (ms), else its subtasks' summed effort (seconds, `None` = none
/// measured). `None` when it has neither (`taskActual`).
pub fn task_actual(
    in_progress_ms: Option<i64>,
    effort_seconds: Option<f64>,
) -> Option<(i64, ActualSource)> {
    if let Some(ms) = in_progress_ms.filter(|&ms| ms > 0) {
        return Some((
            js_round(ms as f64 / 60_000.0) as i64,
            ActualSource::Activity,
        ));
    }
    effort_seconds.map(|s| (js_round(s / 60.0) as i64, ActualSource::Effort))
}

/// A subtask's actual minutes: its measured effort, else its time `in_progress`; `None` when neither exists.
pub fn subtask_actual_minutes(
    effort_seconds: Option<i64>,
    in_progress_ms: Option<i64>,
) -> Option<i64> {
    if let Some(s) = effort_seconds {
        return Some(js_round(s as f64 / 60.0) as i64);
    }
    in_progress_ms
        .filter(|&ms| ms > 0)
        .map(|ms| js_round(ms as f64 / 60_000.0) as i64)
}

/// Median of a non-empty list (mean of the middle pair for even counts), rounded to an integer.
pub fn median(values: &[i64]) -> i64 {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        js_round((sorted[mid - 1] + sorted[mid]) as f64 / 2.0) as i64
    }
}

fn duration_stats(values: &[i64]) -> DurationStats {
    DurationStats {
        count: values.len() as u64,
        median_ms: (!values.is_empty()).then(|| median(values).max(0) as u64),
        avg_ms: (!values.is_empty()).then(|| {
            js_round(values.iter().sum::<i64>() as f64 / values.len() as f64).max(0.0) as u64
        }),
    }
}

// ---------------------------------------------------------------------------
// computeMetrics
// ---------------------------------------------------------------------------

struct Credit {
    actor: Actor,
    tasks: u64,
    subtasks: u64,
}

fn credit_of<'a>(credit: &'a mut OMap<Credit>, actor: &Actor) -> &'a mut Credit {
    credit.entry(actor_key(actor.agent_id.as_deref()), || Credit {
        actor: actor.clone(),
        tasks: 0,
        subtasks: 0,
    })
}

fn is_archived(t: Option<&&MetricsTask>) -> bool {
    t.is_some_and(|t| t.archived_at.as_deref().is_some_and(|s| !s.is_empty()))
}

/// Pure metrics computation (CONTRACT "Metrics"): replays status transitions from the activity rows, clips every
/// interval to `[from, min(to, now)]`, derives agent sessions and completion credit. No DB, no clock.
pub fn compute_metrics(input: &MetricsInput, prices: &EffectivePrices) -> ProjectMetrics {
    let from_ms = parse_ms(&input.from);
    let to_ms = parse_ms(&input.to);
    let w = Window {
        from: from_ms,
        to: to_ms,
        end: to_ms.min(input.now),
    };
    let sorted = sorted_rows(&input.rows);
    let tasks_cur = task_currents(&input.tasks);
    let subs_cur = subtask_currents(&input.subtasks);
    let Replay {
        task_tracks,
        sub_tracks,
        last_activity,
    } = replay_status(&sorted, &tasks_cur, &subs_cur, w);
    let db_tasks: HashMap<&str, &MetricsTask> =
        input.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let db_subs: HashMap<&str, &MetricsSubtask> =
        input.subtasks.iter().map(|s| (s.id.as_str(), s)).collect();

    let visible = |tr: &Track| tr.total_ms() > 0 || tr.touched;
    let completed_in_window = |tr: &Track| {
        tr.status == Status::Done && tr.done_at.is_some_and(|d| w.contains(d) && d <= input.now)
    };

    // ---- totals + completion credit ----
    let mut total_ms = [0i64; 5];
    let mut cycles: Vec<i64> = vec![];
    let mut leads: Vec<i64> = vec![];
    let mut credit: OMap<Credit> = OMap::new();
    let mut tasks_completed = 0u64;
    let mut subtasks_completed = 0u64;
    for tr in task_tracks.iter() {
        for (i, v) in tr.ms.iter().enumerate() {
            total_ms[i] += v;
        }
        if !completed_in_window(tr) {
            continue;
        }
        let done_at = tr.done_at.expect("completed has a done time");
        tasks_completed += 1;
        let actor = tr.done_by.clone().unwrap_or_default();
        credit_of(&mut credit, &actor).tasks += 1;
        if let Some(first) = tr.first_in_progress_at.filter(|&f| f <= done_at) {
            cycles.push(done_at - first);
        }
        if let Some(created) = db_tasks
            .get(tr.id.as_str())
            .map(|t| parse_ms(&t.created_at))
            && created <= done_at
        {
            leads.push(done_at - created);
        }
    }
    for tr in sub_tracks.iter() {
        if !completed_in_window(tr) {
            continue;
        }
        subtasks_completed += 1;
        let actor = tr.done_by.clone().unwrap_or_default();
        credit_of(&mut credit, &actor).subtasks += 1;
    }

    // ---- per-task list ----
    let mut subs_by_task: OMap<Vec<&Track>> = OMap::new();
    for tr in sub_tracks.iter() {
        if !visible(tr) {
            continue;
        }
        subs_by_task.entry(&tr.task_id, Vec::new).push(tr);
    }
    let subtask_order = |a: &&Track, b: &&Track| {
        let pa = db_subs.get(a.id.as_str()).map(|s| s.position);
        let pb = db_subs.get(b.id.as_str()).map(|s| s.position);
        match (pa, pb) {
            (Some(pa), Some(pb)) => pa.cmp(&pb),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => a.since.cmp(&b.since),
        }
    };
    // Subtask tracks only ever hold subtask statuses (never `in_review`).
    let to_subtask = |tr: &Track| SubtaskMetrics {
        id: tr.id.clone(),
        title: tr.title.clone(),
        status: match tr.status {
            Status::Todo => SubtaskStatus::Todo,
            Status::Done => SubtaskStatus::Done,
            Status::Blocked => SubtaskStatus::Blocked,
            Status::InProgress | Status::InReview => SubtaskStatus::InProgress,
        },
        deleted: tr.deleted,
        status_ms: status_ms(&tr.ms),
    };

    let visible_tasks: Vec<&Track> = task_tracks.iter().filter(|t| visible(t)).collect();
    let mut listed: Vec<(&Track, i64)> = visible_tasks
        .iter()
        .filter(|tr| input.include_archived || !is_archived(db_tasks.get(tr.id.as_str())))
        .map(|tr| {
            let last = last_activity.get(&tr.id).copied().unwrap_or_else(|| {
                db_tasks
                    .get(tr.id.as_str())
                    .map_or_else(|| tr.since, |t| parse_ms(&t.created_at))
            });
            (*tr, last)
        })
        .collect();
    listed.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.id.cmp(&b.0.id)));
    listed.truncate(METRICS_TASKS_MAX);
    let tasks: Vec<TaskMetrics> = listed
        .into_iter()
        .map(|(tr, last)| TaskMetrics {
            id: tr.id.clone(),
            title: tr.title.clone(),
            status: tr.status,
            deleted: tr.deleted,
            archived: is_archived(db_tasks.get(tr.id.as_str())),
            status_ms: status_ms(&tr.ms),
            last_activity_at: iso_ms(last),
            subtasks: input.include_subtasks.then(|| {
                let mut list = subs_by_task.get(&tr.id).cloned().unwrap_or_default();
                list.sort_by(subtask_order);
                list.into_iter().map(to_subtask).collect()
            }),
        })
        .collect();

    // ---- agents: sessions (shared rule, services/sessions.rs) ----
    let agent_rows: HashMap<&str, &MetricsAgent> =
        input.agents.iter().map(|a| (a.id.as_str(), a)).collect();
    let session_rows: Vec<SessionRow> = sorted
        .iter()
        .map(|r| SessionRow {
            activity_type: r.activity_type,
            task_id: r.task_id.clone(),
            agent_id: r.agent_id.clone(),
            agent_name: r.agent_name.clone(),
            payload: r.payload.clone(),
            created_at: r.created_at.clone(),
        })
        .collect();
    let last_seen = |id: &str| {
        agent_rows
            .get(id)
            .filter(|a| !a.last_seen_at.is_empty())
            .map(|a| parse_ms(&a.last_seen_at))
    };
    let states = build_sessions(
        &session_rows,
        &SessionOptions {
            gap_ms: SESSION_GAP_MS as i64,
            now: input.now,
            last_seen_at: Some(&last_seen),
        },
    );
    let state_of: HashMap<&str, &_> = states
        .iter()
        .map(|s| (actor_key(s.agent_id.as_deref()), s))
        .collect();
    let mut agent_keys: Vec<&str> = states
        .iter()
        .map(|s| actor_key(s.agent_id.as_deref()))
        .collect();
    for k in credit.keys() {
        if !agent_keys.contains(&k) {
            agent_keys.push(k);
        }
    }
    let mut agent_list: Vec<AgentMetrics> = vec![];
    for key in agent_keys {
        let s = state_of.get(key).copied();
        let (mut sessions, mut total, mut longest) = (0u64, 0i64, 0i64);
        for ses in s.map_or(&[][..], |s| &s.sessions[..]) {
            if ses.end < w.from || ses.start > w.end {
                continue;
            }
            let d = (ses.end.min(w.end) - ses.start.max(w.from)).max(0);
            sessions += 1;
            total += d;
            longest = longest.max(d);
        }
        let c = credit.get(key);
        if sessions == 0 && c.is_none() {
            continue;
        }
        let agent_id = (!key.is_empty()).then(|| key.to_string());
        let row = agent_id.as_deref().and_then(|id| agent_rows.get(id));
        let last_seen_ms = row.map(|r| parse_ms(&r.last_seen_at));
        let last_active = [s.and_then(|s| s.last_row_at), last_seen_ms]
            .into_iter()
            .flatten()
            .max();
        agent_list.push(AgentMetrics {
            name: match &agent_id {
                Some(id) => row
                    .map(|r| r.name.clone())
                    .or_else(|| s.and_then(|s| s.name.clone()))
                    .or_else(|| c.and_then(|c| c.actor.agent_name.clone()))
                    .unwrap_or_else(|| id.clone()),
                None => METRICS_UI_AGENT_NAME.to_string(),
            },
            agent_id,
            sessions,
            total_session_ms: total as u64,
            longest_session_ms: longest as u64,
            tasks_completed: c.map_or(0, |c| c.tasks),
            subtasks_completed: c.map_or(0, |c| c.subtasks),
            last_active_at: last_active.map(iso_ms),
        });
    }
    agent_list.sort_by(|a, b| {
        b.total_session_ms
            .cmp(&a.total_session_ms)
            .then_with(|| {
                (b.tasks_completed + b.subtasks_completed)
                    .cmp(&(a.tasks_completed + a.subtasks_completed))
            })
            .then_with(|| locale_compare(&a.name, &b.name))
    });

    let (throughput, by_agent) = compute_throughput_and_agents(input, &task_tracks);
    let completed: Vec<&Track> = task_tracks
        .iter()
        .filter(|t| completed_in_window(t))
        .collect();
    ProjectMetrics {
        project_id: input.project_id.clone(),
        from: iso_ms(from_ms),
        to: iso_ms(to_ms),
        generated_at: iso_ms(input.now),
        totals: MetricsTotals {
            status_ms: status_ms(&total_ms),
            tasks_completed,
            subtasks_completed,
            cycle_ms: duration_stats(&cycles),
            lead_ms: Some(duration_stats(&leads)),
            // Current count (not replayed to `to`): live, non-archived tasks in progress.
            wip: Some(
                input
                    .tasks
                    .iter()
                    .filter(|t| {
                        t.status == Status::InProgress
                            && !t.archived_at.as_deref().is_some_and(|s| !s.is_empty())
                    })
                    .count() as u64,
            ),
            task_count: visible_tasks.len() as u64,
        },
        tasks,
        agents: agent_list,
        effort: compute_effort(
            &input.subtasks,
            &input.agents,
            from_ms,
            to_ms,
            &input.tasks,
            prices,
        ),
        estimates: compute_estimates(input, &completed),
        throughput,
        by_agent,
        handoff_feedback: None,
    }
}

/// `ProjectMetrics.throughput` and `.byAgent` (CONTRACT "Metrics"), independent of the window: created = live tasks'
/// `createdAt` (archived included); completed = the latest transition to `done` of tasks that are `done` now and not
/// deleted (the `task_completions` rule, read from the already computed replay), credited like the tiles.
fn compute_throughput_and_agents(
    input: &MetricsInput,
    task_tracks: &Tracks,
) -> (ProjectThroughput, Vec<AgentOpenDone>) {
    let weeks = input.weeks.unwrap_or(METRICS_THROUGHPUT_WEEKS_DEFAULT);
    let span_start = throughput_span_start(weeks, input.now);
    let completions: Vec<&Track> = task_tracks
        .iter()
        .filter(|tr| !tr.deleted && tr.status == Status::Done && tr.done_at.is_some())
        .collect();
    let created: Vec<String> = input.tasks.iter().map(|t| t.created_at.clone()).collect();
    let done: Vec<String> = completions
        .iter()
        .map(|tr| iso_ms(tr.done_at.expect("filtered")))
        .collect();
    let buckets = compute_throughput(&created, &done, weeks.max(0) as usize, input.now);

    let names: HashMap<&str, &str> = input
        .agents
        .iter()
        .map(|a| (a.id.as_str(), a.name.as_str()))
        .collect();
    let mut rows: OMap<AgentOpenDone> = OMap::new();
    fn row_for<'a>(
        rows: &'a mut OMap<AgentOpenDone>,
        names: &HashMap<&str, &str>,
        agent_id: Option<&str>,
        fallback: Option<&str>,
    ) -> &'a mut AgentOpenDone {
        rows.entry(actor_key(agent_id), || AgentOpenDone {
            agent_id: agent_id.map(str::to_string),
            name: match agent_id {
                Some(id) => names
                    .get(id)
                    .copied()
                    .or(fallback)
                    .unwrap_or(id)
                    .to_string(),
                None => METRICS_UI_AGENT_NAME.to_string(),
            },
            open: 0,
            done: 0,
        })
    }
    for tr in &completions {
        let at = tr.done_at.expect("filtered");
        if at < span_start || at > input.now {
            continue;
        }
        let by = tr.done_by.as_ref();
        row_for(
            &mut rows,
            &names,
            by.and_then(|a| a.agent_id.as_deref()),
            by.and_then(|a| a.agent_name.as_deref()),
        )
        .done += 1;
    }
    // Unassigned open tasks have no row.
    for t in &input.tasks {
        if t.status == Status::Done || t.archived_at.as_deref().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        let Some(agent) = t.assigned_agent_id.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        row_for(&mut rows, &names, Some(agent), None).open += 1;
    }
    let mut by_agent: Vec<AgentOpenDone> = rows
        .values()
        .filter(|r| r.open > 0 || r.done > 0)
        .cloned()
        .collect();
    by_agent.sort_by(|a, b| {
        b.done
            .cmp(&a.done)
            .then_with(|| b.open.cmp(&a.open))
            .then_with(|| locale_compare(&a.name, &b.name))
    });
    (ProjectThroughput { weeks, buckets }, by_agent)
}

// ---------------------------------------------------------------------------
// Estimates
// ---------------------------------------------------------------------------

fn estimate_minutes(e: Estimate) -> i64 {
    match e {
        Estimate::Minutes(m) => m,
        Estimate::Size(s) => ESTIMATE_SIZE_MINUTES
            .iter()
            .find(|(size, _)| *size == s)
            .map_or(0, |(_, m)| *m),
    }
}

/// Index into ESTIMATE_RATIO_BUCKETS of an actual / estimate ratio.
fn estimate_ratio_bucket(ratio: f64) -> usize {
    ESTIMATE_RATIO_BUCKETS
        .iter()
        .position(|b| b.max.is_some_and(|m| ratio < m))
        .unwrap_or(ESTIMATE_RATIO_BUCKETS.len() - 1)
}

struct EstAcc {
    key: Option<String>,
    name: String,
    estimate: i64,
    actual: i64,
    ratios: Vec<f64>,
}

impl EstAcc {
    fn new(key: Option<String>, name: String) -> Self {
        Self {
            key,
            name,
            estimate: 0,
            actual: 0,
            ratios: vec![],
        }
    }

    fn out(&self) -> EstimateErrorGroup {
        let mut buckets = vec![0u64; ESTIMATE_RATIO_BUCKETS.len()];
        for r in &self.ratios {
            buckets[estimate_ratio_bucket(*r)] += 1;
        }
        let mut sorted = self.ratios.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let mid = sorted.len() / 2;
        let median_ratio = if sorted.is_empty() {
            0.0
        } else if sorted.len() % 2 == 1 {
            sorted[mid]
        } else {
            (sorted[mid - 1] + sorted[mid]) / 2.0
        };
        EstimateErrorGroup {
            key: self.key.clone(),
            name: self.name.clone(),
            count: self.ratios.len() as u64,
            median_ratio: js_round(median_ratio * 100.0) / 100.0,
            estimate_minutes: self.estimate.max(0) as u64,
            actual_minutes: self.actual.max(0) as u64,
            buckets,
        }
    }
}

/// `ProjectMetrics.estimates` (CONTRACT "Estimates and actual time"): the given completed tasks that have an estimate
/// and an actual time, as a whole, per template (from their `task.created` row) and per completing agent.
fn compute_estimates(input: &MetricsInput, completed: &[&Track]) -> MetricsEstimates {
    let mut template_of: HashMap<&str, &str> = HashMap::new();
    for r in &input.rows {
        if r.activity_type == ActivityType::TaskCreated
            && r.subtask_id.as_deref().is_none_or(str::is_empty)
            && let (Some(t), Some(tpl)) = (
                r.task_id.as_deref().filter(|s| !s.is_empty()),
                r.payload.get("template").and_then(Value::as_str),
            )
        {
            template_of.insert(t, tpl);
        }
    }
    let estimate_of: HashMap<&str, Option<Estimate>> = input
        .tasks
        .iter()
        .map(|t| (t.id.as_str(), t.estimate))
        .collect();
    let mut effort_of: HashMap<&str, f64> = HashMap::new();
    for sub in &input.subtasks {
        if let Some(e) = &sub.effort {
            *effort_of.entry(&sub.task_id).or_insert(0.0) += e.input.seconds as f64;
        }
    }
    let (in_progress, _) = in_progress_times(&input.rows, &input.tasks, &input.subtasks, input.now);

    let mut total = EstAcc::new(None, "All".to_string());
    let mut templates: OMap<EstAcc> = OMap::new();
    let mut agent_groups: OMap<EstAcc> = OMap::new();
    let names: HashMap<&str, &str> = input
        .agents
        .iter()
        .map(|a| (a.id.as_str(), a.name.as_str()))
        .collect();
    for tr in completed {
        let Some(estimate) = estimate_of
            .get(tr.id.as_str())
            .copied()
            .flatten()
            .filter(|e| *e != Estimate::Minutes(0))
        else {
            continue;
        };
        let Some((actual, _)) = task_actual(
            in_progress.get(&tr.id).copied(),
            effort_of.get(tr.id.as_str()).copied(),
        ) else {
            continue;
        };
        let est = estimate_minutes(estimate);
        let template = template_of.get(tr.id.as_str()).map(|s| s.to_string());
        let agent_id = tr.done_by.as_ref().and_then(|a| a.agent_id.clone());
        let agent_name = match &agent_id {
            Some(id) => names
                .get(id.as_str())
                .map(|s| s.to_string())
                .or_else(|| tr.done_by.as_ref().and_then(|a| a.agent_name.clone()))
                .unwrap_or_else(|| id.clone()),
            None => METRICS_UI_AGENT_NAME.to_string(),
        };
        let ratio = actual as f64 / est as f64;
        let tpl_key = template.clone().unwrap_or_default();
        let tpl = templates.entry(&tpl_key, || {
            EstAcc::new(
                template.clone(),
                template
                    .clone()
                    .unwrap_or_else(|| "No template".to_string()),
            )
        });
        tpl.estimate += est;
        tpl.actual += actual;
        tpl.ratios.push(ratio);
        let ag = agent_groups.entry(actor_key(agent_id.as_deref()), || {
            EstAcc::new(agent_id.clone(), agent_name.clone())
        });
        ag.estimate += est;
        ag.actual += actual;
        ag.ratios.push(ratio);
        total.estimate += est;
        total.actual += actual;
        total.ratios.push(ratio);
    }
    let by_count = |a: &EstimateErrorGroup, b: &EstimateErrorGroup| {
        b.count
            .cmp(&a.count)
            .then_with(|| locale_compare(&a.name, &b.name))
    };
    let mut templates: Vec<_> = templates.values().map(EstAcc::out).collect();
    templates.sort_by(by_count);
    let mut agents: Vec<_> = agent_groups.values().map(EstAcc::out).collect();
    agents.sort_by(by_count);
    MetricsEstimates {
        total: total.out(),
        templates,
        agents,
    }
}

// ---------------------------------------------------------------------------
// Effort
// ---------------------------------------------------------------------------

struct EffortGroup {
    title: String,
    latest_at: String,
    agent_id: Option<String>,
    count: i64,
    total_seconds: i64,
    input_tokens: Vec<i64>,
    output_tokens: Vec<i64>,
    /// `(model, uses, latest measuredAt)` in first-seen order.
    models: Vec<(String, i64, String)>,
}

impl EffortGroup {
    fn new(title: &str, latest_at: &str, agent_id: Option<String>) -> Self {
        Self {
            title: title.to_string(),
            latest_at: latest_at.to_string(),
            agent_id,
            count: 0,
            total_seconds: 0,
            input_tokens: vec![],
            output_tokens: vec![],
            models: vec![],
        }
    }

    fn add(&mut self, e: &Effort) {
        self.count += 1;
        self.total_seconds += e.input.seconds;
        if let Some(n) = e.input.input_tokens {
            self.input_tokens.push(n);
        }
        if let Some(n) = e.input.output_tokens {
            self.output_tokens.push(n);
        }
        if let Some(model) = e.input.model.as_deref().filter(|m| !m.is_empty()) {
            match self.models.iter_mut().find(|(m, _, _)| m == model) {
                Some(m) => {
                    m.1 += 1;
                    if e.measured_at > m.2 {
                        m.2 = e.measured_at.clone();
                    }
                }
                None => self
                    .models
                    .push((model.to_string(), 1, e.measured_at.clone())),
            }
        }
    }

    /// Most used model of the group; ties go to the most recently measured; `None` when no entry has a model.
    fn top_model(&self) -> Option<String> {
        let mut best: Option<&(String, i64, String)> = None;
        for m in &self.models {
            if best.is_none_or(|b| m.1 > b.1 || (m.1 == b.1 && m.2 > b.2)) {
                best = Some(m);
            }
        }
        best.map(|b| b.0.clone())
    }

    fn avg_seconds(&self) -> f64 {
        js_round(self.total_seconds as f64 / self.count as f64)
    }
}

fn avg(values: &[i64]) -> Option<f64> {
    (!values.is_empty()).then(|| js_round(values.iter().sum::<i64>() as f64 / values.len() as f64))
}

fn round4(n: f64) -> f64 {
    js_round(n * 10_000.0) / 10_000.0
}

struct ModelAcc {
    model: Option<String>,
    count: i64,
    total_seconds: i64,
    with_tokens: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
}

/// `ProjectMetrics.effort` (CONTRACT "Subtask effort"): the given (live) subtasks whose `effort.measuredAt` lies in
/// `[from_ms, to_ms]`, grouped per step (title trimmed + lower-cased; shown with the most recently measured original
/// title; most total seconds first, at most METRICS_EFFORT_STEPS_MAX), per measuring agent (null =
/// METRICS_UI_AGENT_NAME) and per model (`effort.model`, null = unknown, last; most output tokens first; token sums).
pub fn compute_effort(
    subs: &[MetricsSubtask],
    agent_rows: &[MetricsAgent],
    from_ms: i64,
    to_ms: i64,
    task_rows: &[MetricsTask],
    prices: &EffectivePrices,
) -> MetricsEffort {
    let mut sums: HashMap<String, f64> = HashMap::new();
    let mut total_usd = 0.0;
    let mut priced = 0u64;
    let mut unpriced = 0u64;
    let mut task_usd: OMap<(String, f64)> = OMap::new();
    let task_by_id: HashMap<&str, &MetricsTask> =
        task_rows.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut steps: OMap<EffortGroup> = OMap::new();
    let mut by_model: OMap<ModelAcc> = OMap::new();
    let mut by_agent: OMap<EffortGroup> = OMap::new();

    for sub in subs {
        let Some(e) = &sub.effort else { continue };
        let at = parse_ms(&e.measured_at);
        if !(at >= from_ms && at <= to_ms) {
            continue;
        }
        let title = js_trim(&sub.title);
        let key = title.to_lowercase();
        let step = steps.entry(&key, || EffortGroup::new(title, &e.measured_at, None));
        if e.measured_at > step.latest_at {
            step.title = title.to_string();
            step.latest_at = e.measured_at.clone();
        }
        step.add(e);
        let agent_key = actor_key(e.agent_id.as_deref()).to_string();
        by_agent
            .entry(&agent_key, || {
                EffortGroup::new("", &e.measured_at, e.agent_id.clone())
            })
            .add(e);
        let model_key = e.input.model.clone();
        let has_tokens = e.input.input_tokens.is_some()
            || e.input.output_tokens.is_some()
            || e.input.cache_read_tokens.is_some();
        if has_tokens {
            let p = price_for_model(&prices.prices, e.input.model.as_deref());
            if let Some((_, price)) = p {
                let tokens = |n: Option<i64>| n.map(|n| n.max(0) as u64);
                let usd = effort_cost_usd(
                    EffortTokens {
                        input_tokens: tokens(e.input.input_tokens),
                        output_tokens: tokens(e.input.output_tokens),
                        cache_read_tokens: tokens(e.input.cache_read_tokens),
                    },
                    &price,
                );
                total_usd += usd;
                priced += 1;
                *sums.entry(format!("a:{agent_key}")).or_insert(0.0) += usd;
                *sums
                    .entry(format!("m:{}", model_key.as_deref().unwrap_or("")))
                    .or_insert(0.0) += usd;
                task_usd
                    .entry(&sub.task_id, || (sub.task_id.clone(), 0.0))
                    .1 += usd;
            } else {
                unpriced += 1;
            }
        }
        let mk = model_key.clone().unwrap_or_default();
        // a `None` model and an empty-string model are different keys in Node; the schema forbids empty
        let model_slot = match &model_key {
            Some(m) => format!("s:{m}"),
            None => "null".to_string(),
        };
        let _ = mk;
        let m = by_model.entry(&model_slot, || ModelAcc {
            model: model_key.clone(),
            count: 0,
            total_seconds: 0,
            with_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
        });
        m.count += 1;
        m.total_seconds += e.input.seconds;
        if has_tokens {
            m.with_tokens += 1;
            m.input_tokens += e.input.input_tokens.unwrap_or(0);
            m.output_tokens += e.input.output_tokens.unwrap_or(0);
            m.cache_read_tokens += e.input.cache_read_tokens.unwrap_or(0);
        }
    }
    let cost_of = |key: String| sums.get(&key).map(|usd| round4(*usd));
    let names: HashMap<&str, &str> = agent_rows
        .iter()
        .map(|a| (a.id.as_str(), a.name.as_str()))
        .collect();

    let mut step_list: Vec<&EffortGroup> = steps.values().collect();
    step_list.sort_by(|a, b| {
        b.total_seconds
            .cmp(&a.total_seconds)
            .then_with(|| locale_compare(&a.title, &b.title))
    });
    let steps_out: Vec<StepEffort> = step_list
        .into_iter()
        .take(METRICS_EFFORT_STEPS_MAX)
        .map(|g| StepEffort {
            title: g.title.clone(),
            count: g.count as u64,
            total_seconds: g.total_seconds.max(0) as u64,
            avg_seconds: g.avg_seconds(),
            avg_input_tokens: avg(&g.input_tokens),
            avg_output_tokens: avg(&g.output_tokens),
            model: Some(g.top_model()),
        })
        .collect();

    let mut agents_out: Vec<AgentEffort> = by_agent
        .values()
        .map(|g| AgentEffort {
            agent_id: g.agent_id.clone(),
            name: match &g.agent_id {
                Some(id) => names.get(id.as_str()).copied().unwrap_or(id).to_string(),
                None => METRICS_UI_AGENT_NAME.to_string(),
            },
            count: g.count as u64,
            total_seconds: g.total_seconds.max(0) as u64,
            avg_seconds: g.avg_seconds(),
            avg_input_tokens: avg(&g.input_tokens),
            avg_output_tokens: avg(&g.output_tokens),
            cost_usd: Some(cost_of(format!("a:{}", actor_key(g.agent_id.as_deref())))),
        })
        .collect();
    agents_out.sort_by(|a, b| {
        b.total_seconds
            .cmp(&a.total_seconds)
            .then_with(|| locale_compare(&a.name, &b.name))
    });

    let mut models_out: Vec<ModelEffort> = by_model
        .values()
        .map(|g| ModelEffort {
            model: g.model.clone(),
            count: g.count as u64,
            total_seconds: g.total_seconds.max(0) as u64,
            avg_seconds: js_round(g.total_seconds as f64 / g.count as f64),
            with_tokens: g.with_tokens as u64,
            input_tokens: g.input_tokens.max(0) as u64,
            output_tokens: g.output_tokens.max(0) as u64,
            cache_read_tokens: g.cache_read_tokens.max(0) as u64,
            cost_usd: Some(cost_of(format!("m:{}", g.model.as_deref().unwrap_or("")))),
        })
        .collect();
    models_out.sort_by(|a, b| {
        a.model
            .is_none()
            .cmp(&b.model.is_none())
            .then_with(|| b.output_tokens.cmp(&a.output_tokens))
            .then_with(|| b.total_seconds.cmp(&a.total_seconds))
            .then_with(|| {
                locale_compare(
                    a.model.as_deref().unwrap_or(""),
                    b.model.as_deref().unwrap_or(""),
                )
            })
    });

    let mut task_costs: Vec<&(String, f64)> = task_usd.values().collect();
    task_costs.sort_by(|x, y| y.1.total_cmp(&x.1).then_with(|| locale_compare(&x.0, &y.0)));
    let tasks_out: Vec<CostTask> = task_costs
        .into_iter()
        .take(10)
        .map(|(task_id, usd)| {
            let row = task_by_id.get(task_id.as_str());
            CostTask {
                task_id: task_id.clone(),
                task_key: row.and_then(|r| r.task_key.clone()),
                title: row.map_or_else(|| task_id.clone(), |r| r.title.clone()),
                cost_usd: round4(*usd),
                budget_usd: Some(row.and_then(|r| r.budget_usd)),
            }
        })
        .collect();
    let mut price_list: Vec<(&String, _)> = prices.prices.iter().collect();
    price_list.sort_by(|x, y| locale_compare(x.0, y.0));
    MetricsEffort {
        steps: steps_out,
        agents: agents_out,
        models: models_out,
        cost: Some(MetricsCost {
            total_usd: round4(total_usd),
            priced_entries: priced,
            unpriced_entries: unpriced,
            tasks: tasks_out,
            prices: price_list
                .into_iter()
                .map(|(model, p)| CostPrice {
                    model: model.clone(),
                    input: p.input,
                    output: p.output,
                    cache_read: p.cache_read.unwrap_or(p.input * 0.1),
                })
                .collect(),
            source: prices.source,
        }),
    }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/// Settings of the service (`Services::with_config`): the price table (default `DEFAULT_MODEL_PRICES`).
#[derive(Clone, Default)]
pub struct MetricsConfig {
    pub prices: Option<EffectivePrices>,
}

/// Resolved window and options of `MetricsService::for_project`.
#[derive(Debug, Clone, Default)]
pub struct MetricsOptions {
    /// Resolved window (ISO; see `resolveMetricsWindow`).
    pub from: String,
    pub to: String,
    pub include_subtasks: bool,
    pub include_archived: bool,
    /// Weekly throughput buckets (default METRICS_THROUGHPUT_WEEKS_DEFAULT).
    pub weeks: Option<i64>,
}

/// Read-only metrics (CONTRACT "Metrics"): no activity rows, no events.
#[derive(Clone)]
pub struct MetricsService {
    ctx: ServiceContext,
    prices: EffectivePrices,
}

impl Service for MetricsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            prices: svc
                .config::<MetricsConfig>()
                .prices
                .clone()
                .unwrap_or_default(),
        }
    }
}

fn parse_status(s: &str) -> Status {
    serde_json::from_value(Value::String(s.to_string())).unwrap_or(Status::Todo)
}

impl MetricsService {
    pub async fn for_project(
        &self,
        project_id: &str,
        opts: &MetricsOptions,
    ) -> Result<ProjectMetrics, AwmError> {
        self.for_project_at(project_id, opts, chrono::Utc::now().timestamp_millis())
            .await
    }

    /// `for_project` with an explicit clock (`now_ms`).
    pub async fn for_project_at(
        &self,
        project_id: &str,
        opts: &MetricsOptions,
        now_ms: i64,
    ) -> Result<ProjectMetrics, AwmError> {
        // One read transaction, so activity and current rows come from the same snapshot.
        let mut tx = self.ctx.db.pool().begin().await?;
        let conn = &mut *tx;
        let project = awm_db::repo::projects::get(conn, project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        // The window never starts before the project existed (the UI's "all" asks for the maximum window).
        let from = if opts.from < project.created_at && project.created_at < opts.to {
            project.created_at.clone()
        } else {
            opts.from.clone()
        };
        let rows: Vec<MetricsRow> = repo::activity_rows(conn, project_id)
            .await?
            .into_iter()
            .filter_map(
                |(ty, task_id, subtask_id, agent_id, agent_name, payload, created_at)| {
                    Some(MetricsRow {
                        activity_type: serde_json::from_value(Value::String(ty)).ok()?,
                        task_id,
                        subtask_id,
                        agent_id,
                        agent_name,
                        payload: serde_json::from_str(&payload).unwrap_or_default(),
                        created_at,
                    })
                },
            )
            .collect();
        let tasks: Vec<MetricsTask> = repo::task_rows(conn, project_id)
            .await?
            .into_iter()
            .map(
                |(id, title, status, created_at, archived_at, estimate, assigned, budget, key)| {
                    MetricsTask {
                        id,
                        title,
                        task_key: key,
                        status: parse_status(&status),
                        created_at,
                        archived_at,
                        estimate: estimate.and_then(|e| {
                            serde_json::from_str::<Option<Estimate>>(&e).ok().flatten()
                        }),
                        assigned_agent_id: assigned,
                        budget_usd: budget,
                    }
                },
            )
            .collect();
        let subtasks: Vec<MetricsSubtask> = repo::subtask_rows(conn, project_id)
            .await?
            .into_iter()
            .map(
                |(id, task_id, title, status, position, created_at, effort)| MetricsSubtask {
                    id,
                    task_id,
                    title,
                    status: parse_status(&status),
                    position,
                    created_at,
                    effort: effort.and_then(|e| serde_json::from_str::<Effort>(&e).ok()),
                },
            )
            .collect();
        let agents: Vec<MetricsAgent> = repo::agent_rows(conn, project_id)
            .await?
            .into_iter()
            .map(|(id, name, last_seen_at)| MetricsAgent {
                id,
                name,
                last_seen_at,
            })
            .collect();

        let mut metrics = compute_metrics(
            &MetricsInput {
                project_id: project_id.to_string(),
                rows,
                tasks,
                subtasks,
                agents,
                from,
                to: opts.to.clone(),
                now: now_ms,
                include_subtasks: opts.include_subtasks,
                include_archived: opts.include_archived,
                weeks: opts.weeks,
            },
            &self.prices,
        );
        metrics.handoff_feedback =
            Some(handoff_feedback_stats(conn, project_id, &metrics.from, &metrics.to).await?);
        Ok(metrics)
    }
}
