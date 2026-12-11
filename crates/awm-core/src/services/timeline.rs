//! Port of `packages/server/src/services/timeline.ts`: the read-only session timeline (CONTRACT "Session timeline").
//! `build_timeline` is pure (no database, no clock); `TimelineService::get` loads the rows and writes nothing.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::projects::ProjectsService;
use super::sessions::{
    ActorSession, SessionOptions, SessionRow, SessionSegment, actor_key, build_sessions,
    is_actor_activity,
};
use crate::errors::AwmError;
use awm_db::repo::timeline as repo;
use awm_shared::model_a::{ActivityType, Effort, QuestionStatus};
use awm_shared::model_c::{
    METRICS_UI_AGENT_NAME, TIMELINE_MAX_ROWS, TIMELINE_SESSION_SEGMENTS_MAX, Timeline,
    TimelineLane, TimelineMarker, TimelineMarkerKind, TimelineSegment, TimelineSession,
    TimelineSessionEffort, TimelineWaiting,
};
use awm_shared::model_d::AGENT_LIVE_WINDOW_MS;
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// One activity row as `build_timeline` needs it (ordered by `created_at`, then insertion).
#[derive(Debug, Clone, PartialEq)]
pub struct TimelineRow {
    pub session: SessionRow,
    pub subtask_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TimelineAgent {
    pub id: String,
    pub name: String,
    pub last_seen_at: String,
    pub stale_at: Option<String>,
}

/// A question as `build_timeline` needs it (only those asked by an agent matter).
#[derive(Debug, Clone, PartialEq)]
pub struct TimelineQuestion {
    pub id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub asked_by_agent_id: Option<String>,
    pub status: QuestionStatus,
    pub created_at: String,
    pub answered_at: Option<String>,
    pub updated_at: String,
}

/// Inputs besides the activity rows; both default to none.
#[derive(Debug, Clone, Default)]
pub struct TimelineExtras {
    /// Measured efforts of live subtasks (of live tasks) of the project, `measured_at` in `[from - gap, to]`.
    pub efforts: Vec<Effort>,
    /// Questions of the project asked by agents: open ones plus those whose span overlaps the window.
    pub questions: Vec<TimelineQuestion>,
}

#[derive(Debug, Clone)]
pub struct TimelineOptions {
    pub project_id: String,
    /// Window (ISO).
    pub from: String,
    pub to: String,
    /// Current time (ms): reported as `now`, caps open sessions and decides liveness.
    pub now: i64,
    pub gap_ms: i64,
    pub truncated: bool,
}

/// `new Date(ms).toISOString()`.
fn iso_ms(ms: i64) -> String {
    crate::util::iso(DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default())
}

/// `Date.parse` of an ISO string in ms; None where JS gives NaN.
fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// Marker kind of a row, or None (CONTRACT "Session timeline").
fn marker_kind(row: &TimelineRow) -> Option<TimelineMarkerKind> {
    let to = row.session.payload.get("to").and_then(Value::as_str);
    match row.session.activity_type {
        ActivityType::TaskStatusChanged if row.subtask_id.as_deref().is_none_or(str::is_empty) => {
            match to {
                Some("done") => Some(TimelineMarkerKind::Done),
                Some("blocked") => Some(TimelineMarkerKind::Blocked),
                Some("in_review") => Some(TimelineMarkerKind::InReview),
                _ => None,
            }
        }
        ActivityType::SubtaskStatusChanged => {
            (to == Some("blocked")).then_some(TimelineMarkerKind::Blocked)
        }
        ActivityType::QuestionAsked => Some(TimelineMarkerKind::Question),
        _ => None,
    }
}

/// The segments of one session clipped to `[start, end]` (the clipped, possibly extended session): the segment in
/// effect at `start` starts there, each ends where the next starts, the last at `end`; over
/// `TIMELINE_SESSION_SEGMENTS_MAX` the older ones fold into one leading `task_id: None` segment.
pub fn clip_segments(segments: &[SessionSegment], start: i64, end: i64) -> Vec<TimelineSegment> {
    let mut first = 0;
    for (i, s) in segments.iter().enumerate() {
        if s.start <= start {
            first = i;
        }
    }
    let kept: Vec<&SessionSegment> = segments
        .iter()
        .skip(first)
        .filter(|s| s.start <= end)
        .collect();
    if kept.is_empty() {
        return vec![];
    }
    struct Span {
        task_id: Option<String>,
        start: i64,
        end: i64,
        event_count: i64,
    }
    let mut spans: Vec<Span> = kept
        .iter()
        .enumerate()
        .map(|(i, s)| Span {
            task_id: s.task_id.clone(),
            start: s.start.max(start),
            end: kept
                .get(i + 1)
                .map_or(end, |n| s.start.max(start).max(n.start)),
            event_count: s.event_count,
        })
        .collect();
    if spans.len() > TIMELINE_SESSION_SEGMENTS_MAX {
        let rest = spans.split_off(spans.len() - (TIMELINE_SESSION_SEGMENTS_MAX - 1));
        let lead = Span {
            task_id: None,
            start: spans[0].start,
            end: spans.last().expect("non-empty").end,
            event_count: spans.iter().map(|s| s.event_count).sum(),
        };
        spans = std::iter::once(lead).chain(rest).collect();
    }
    spans
        .into_iter()
        .map(|s| TimelineSegment {
            task_id: s.task_id,
            start: iso_ms(s.start),
            end: iso_ms(s.end),
            event_count: s.event_count.max(0) as u64,
        })
        .collect()
}

/// Sums the efforts of one session (CONTRACT "Session timeline", Effort); None for none.
pub fn sum_effort(efforts: &[&Effort]) -> Option<TimelineSessionEffort> {
    if efforts.is_empty() {
        return None;
    }
    let (mut seconds, mut input, mut output, mut cache) = (0i64, 0i64, 0i64, 0i64);
    // Insertion-ordered like the JS Map: the first model with the most output tokens wins.
    let mut by_model: Vec<(&str, i64)> = Vec::new();
    for e in efforts {
        let i = &e.input;
        seconds += i.seconds;
        input += i.input_tokens.unwrap_or(0);
        output += i.output_tokens.unwrap_or(0);
        cache += i.cache_read_tokens.unwrap_or(0);
        if let Some(m) = i.model.as_deref().filter(|m| !m.is_empty()) {
            let out = i.output_tokens.unwrap_or(0);
            match by_model.iter_mut().find(|(k, _)| *k == m) {
                Some(slot) => slot.1 += out,
                None => by_model.push((m, out)),
            }
        }
    }
    let (mut model, mut best) = (None, -1);
    for (m, tokens) in by_model {
        if tokens > best {
            best = tokens;
            model = Some(m.to_string());
        }
    }
    Some(TimelineSessionEffort {
        steps: efforts.len() as u64,
        seconds: seconds.max(0) as u64,
        input_tokens: input.max(0) as u64,
        output_tokens: output.max(0) as u64,
        cache_read_tokens: cache.max(0) as u64,
        model,
    })
}

/// Waiting span of an agent's question, clipped to the window; None when it does not overlap it.
fn waiting_span(q: &TimelineQuestion, from: i64, to: i64, now: i64) -> Option<TimelineWaiting> {
    let start = parse_ms(&q.created_at)?;
    let closed = match q.status {
        QuestionStatus::Answered => Some(q.answered_at.as_deref().unwrap_or(&q.updated_at)),
        QuestionStatus::Cancelled => Some(q.updated_at.as_str()),
        QuestionStatus::Open => None,
    };
    let end_ms = closed.and_then(parse_ms);
    if start > to || end_ms.is_some_and(|e| e < from) {
        return None;
    }
    let clipped_start = start.max(from);
    // Open and the window reaches now: no end (the UI runs it to now); a window ending before now cuts it at `to`.
    let end = match end_ms {
        None => (to < now).then_some(to),
        Some(e) => Some(clipped_start.max(e.min(to))),
    };
    Some(TimelineWaiting {
        question_id: q.id.clone(),
        task_id: q.task_id.clone(),
        subtask_id: q.subtask_id.clone(),
        start: iso_ms(clipped_start),
        end: end.map(iso_ms),
    })
}

/// shortcut: `localeCompare` (ICU root collation) for names of ASCII letters, digits and punctuation: whitespace and
/// punctuation (in CLDR order) < digits < letters, letters case-insensitively, then lower case before upper case at the
/// first difference; accents are not folded. Upgrade when agent names carry non-ASCII letters.
fn locale_compare(a: &str, b: &str) -> Ordering {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    fn primary(c: char) -> (u8, u32) {
        if c.is_whitespace() {
            (0, 0)
        } else if let Some(i) = PUNCT.find(c) {
            (1, i as u32)
        } else if c.is_ascii_digit() {
            (2, c as u32)
        } else if c.is_alphabetic() {
            (3, c.to_lowercase().next().map_or(c as u32, |l| l as u32))
        } else {
            (1, 1000 + c as u32)
        }
    }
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

/// Insertion-ordered map (the iteration order of the JS `Map`); lanes are few, so a linear lookup does.
struct OrderedMap<V>(Vec<(String, V)>);

impl<V> OrderedMap<V> {
    fn new() -> Self {
        Self(vec![])
    }
    fn get(&self, k: &str) -> Option<&V> {
        self.0.iter().find(|(key, _)| key == k).map(|(_, v)| v)
    }
    fn entry(&mut self, k: &str) -> &mut V
    where
        V: Default,
    {
        let i = match self.0.iter().position(|(key, _)| key == k) {
            Some(i) => i,
            None => {
                self.0.push((k.to_string(), V::default()));
                self.0.len() - 1
            }
        };
        &mut self.0[i].1
    }
}

struct Built {
    lane: TimelineLane,
    open: bool,
    last_end: f64,
}

struct Clipped<'a> {
    session: &'a ActorSession,
    raw_end: i64,
    start: i64,
    end: i64,
}

/// Pure timeline computation: per-actor sessions (shared rule of `build_sessions`, gap `gap_ms`) clipped to the
/// window with their per-task segments and measured effort, markers, waiting-on-human spans, liveness and lane order.
/// No DB, no clock.
pub fn build_timeline(
    rows: &[TimelineRow],
    agent_list: &[TimelineAgent],
    opts: &TimelineOptions,
    extras: &TimelineExtras,
) -> Timeline {
    let from_ms = parse_ms(&opts.from).unwrap_or(0);
    let to_ms = parse_ms(&opts.to).unwrap_or(0);
    let (now, gap_ms) = (opts.now, opts.gap_ms);
    let agent_by_id: HashMap<&str, &TimelineAgent> =
        agent_list.iter().map(|a| (a.id.as_str(), a)).collect();
    let seen_ms = |a: Option<&&TimelineAgent>| a.and_then(|a| parse_ms(&a.last_seen_at));
    let last_seen = |id: &str| seen_ms(agent_by_id.get(id));

    let session_rows: Vec<SessionRow> = rows.iter().map(|r| r.session.clone()).collect();
    let actors = build_sessions(
        &session_rows,
        &SessionOptions {
            gap_ms,
            now,
            last_seen_at: Some(&last_seen),
        },
    );

    let mut markers: OrderedMap<Vec<TimelineMarker>> = OrderedMap::new();
    for row in rows {
        let s = &row.session;
        if !is_actor_activity(s.activity_type, s.agent_id.as_deref(), &s.payload) {
            continue;
        }
        let Some(kind) = marker_kind(row) else {
            continue;
        };
        let Some(at) = parse_ms(&s.created_at) else {
            continue;
        };
        if at < from_ms || at > to_ms {
            continue;
        }
        markers
            .entry(actor_key(s.agent_id.as_deref()))
            .push(TimelineMarker {
                at: iso_ms(at),
                kind,
                task_id: s.task_id.clone(),
                subtask_id: row.subtask_id.clone(),
            });
    }

    // Waiting spans and open questions per asking agent (UI-asked questions are ignored).
    let mut waiting: OrderedMap<Vec<TimelineWaiting>> = OrderedMap::new();
    let mut waiting_now: HashSet<&str> = HashSet::new();
    let mut question_list: Vec<&TimelineQuestion> = extras.questions.iter().collect();
    question_list.sort_by_key(|q| parse_ms(&q.created_at)); // stable, like Array.sort
    for q in question_list {
        let Some(agent) = q.asked_by_agent_id.as_deref().filter(|a| !a.is_empty()) else {
            continue;
        };
        if q.status == QuestionStatus::Open {
            waiting_now.insert(agent);
        }
        let Some(span) = waiting_span(q, from_ms, to_ms, now) else {
            continue;
        };
        waiting.entry(agent).push(span);
    }

    // Efforts per agent lane (`effort.agent_id`; None = the UI lane).
    let mut efforts_by_actor: OrderedMap<Vec<&Effort>> = OrderedMap::new();
    for e in &extras.efforts {
        efforts_by_actor
            .entry(actor_key(e.agent_id.as_deref()))
            .push(e);
    }

    let lane_for = |agent_id: Option<&str>, fallback_name: Option<&str>| -> Built {
        let agent = agent_id.and_then(|id| agent_by_id.get(id));
        let seen = seen_ms(agent);
        let lane = TimelineLane {
            agent_id: agent_id.map(str::to_string),
            name: match agent_id {
                Some(id) => agent
                    .map(|a| a.name.clone())
                    .or_else(|| fallback_name.map(str::to_string))
                    .unwrap_or_else(|| id.to_string()),
                None => METRICS_UI_AGENT_NAME.to_string(),
            },
            live: seen.is_some_and(|s| now - s < AGENT_LIVE_WINDOW_MS as i64),
            last_seen_at: agent.map(|a| a.last_seen_at.clone()),
            stale_at: agent.and_then(|a| a.stale_at.clone()),
            event_count: 0,
            sessions: vec![],
            markers: markers
                .get(actor_key(agent_id))
                .cloned()
                .unwrap_or_default(),
            waiting: Some(
                agent_id
                    .and_then(|id| waiting.get(id).cloned())
                    .unwrap_or_default(),
            ),
            waiting_on_human: Some(agent_id.is_some_and(|id| waiting_now.contains(id))),
        };
        Built {
            lane,
            open: false,
            last_end: f64::NEG_INFINITY,
        }
    };
    let seen_in_window = |agent_id: Option<&str>| {
        agent_id
            .and_then(|id| seen_ms(agent_by_id.get(id)))
            .is_some_and(|s| s >= from_ms && s <= to_ms)
    };

    let mut built: Vec<Built> = Vec::new();
    let mut done: HashSet<String> = HashSet::new();
    for actor in &actors {
        let key = actor_key(actor.agent_id.as_deref());
        done.insert(key.to_string());
        let mut b = lane_for(actor.agent_id.as_deref(), actor.name.as_deref());
        let mut clipped: Vec<Clipped> = actor
            .sessions
            .iter()
            .filter(|s| s.end >= from_ms && s.start <= to_ms)
            .map(|s| Clipped {
                session: s,
                raw_end: s.end,
                start: s.start.max(from_ms),
                end: s.start.max(from_ms).max(s.end.min(to_ms)),
            })
            .collect();
        if let Some(last) = clipped.last_mut()
            && b.lane.live
            && to_ms >= now
            && last.end >= now - gap_ms
        {
            last.end = last.end.max(now);
            last.raw_end = last.raw_end.max(now);
            b.open = true;
        }
        // An effort belongs to the latest session started at or before its measuredAt that it falls in `[start, end + gap)`.
        let mut session_efforts: Vec<Vec<&Effort>> = vec![vec![]; clipped.len()];
        for e in efforts_by_actor.get(key).into_iter().flatten() {
            let Some(t) = parse_ms(&e.measured_at) else {
                continue;
            };
            for i in (0..clipped.len()).rev() {
                let s = &clipped[i];
                if s.session.start > t {
                    continue;
                }
                if t < s.raw_end + gap_ms {
                    session_efforts[i].push(e);
                }
                break;
            }
        }
        let (n, open) = (clipped.len(), b.open);
        b.lane.sessions = clipped
            .iter()
            .zip(&session_efforts)
            .enumerate()
            .map(|(i, (s, effs))| TimelineSession {
                start: iso_ms(s.start),
                end: iso_ms(s.end),
                open: open && i == n - 1,
                event_count: s.session.event_count.max(0) as u64,
                task_ids: s.session.task_ids.clone(),
                segments: Some(clip_segments(&s.session.segments, s.start, s.end)),
                effort: Some(sum_effort(effs)),
            })
            .collect();
        b.lane.event_count = clipped
            .iter()
            .map(|s| s.session.event_count.max(0) as u64)
            .sum();
        b.last_end = clipped.last().map_or(f64::NEG_INFINITY, |l| l.end as f64);
        // An actor with only sweep rows is shown like a silent agent: only when seen in the window.
        if clipped.is_empty()
            && b.lane.markers.is_empty()
            && b.lane.waiting.as_ref().is_none_or(Vec::is_empty)
            && !seen_in_window(actor.agent_id.as_deref())
        {
            continue;
        }
        built.push(b);
    }
    // Agents seen in the window that wrote nothing (read-only calls are not activity), or only waiting on a question.
    for agent in agent_list {
        let key = actor_key(Some(&agent.id));
        if done.contains(key)
            || (!seen_in_window(Some(&agent.id)) && waiting.get(&agent.id).is_none())
        {
            continue;
        }
        done.insert(key.to_string());
        built.push(lane_for(Some(&agent.id), Some(&agent.name)));
    }
    for (agent_id, _) in &waiting.0 {
        if done.contains(actor_key(Some(agent_id))) {
            continue;
        }
        built.push(lane_for(Some(agent_id.as_str()), None));
    }

    built.sort_by(|a, b| {
        let ui = a.lane.agent_id.is_none().cmp(&b.lane.agent_id.is_none());
        ui.then_with(|| b.open.cmp(&a.open))
            .then_with(|| {
                if a.last_end == b.last_end {
                    Ordering::Equal
                } else {
                    b.last_end.total_cmp(&a.last_end)
                }
            })
            .then_with(|| locale_compare(&a.lane.name, &b.lane.name))
    });

    Timeline {
        project_id: opts.project_id.clone(),
        from: iso_ms(from_ms),
        to: iso_ms(to_ms),
        now: iso_ms(now),
        gap_ms: gap_ms.max(0) as u64,
        truncated: opts.truncated,
        lanes: built.into_iter().map(|b| b.lane).collect(),
    }
}

/// Resolved window (ISO; see `resolveTimelineWindow`).
#[derive(Debug, Clone)]
pub struct TimelineWindow {
    pub from: String,
    pub to: String,
    pub gap_ms: i64,
}

#[derive(Clone)]
pub struct TimelineService {
    ctx: ServiceContext,
    projects: Arc<ProjectsService>,
}

impl Service for TimelineService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            projects: svc.get::<ProjectsService>(),
        }
    }
}

/// `new Date(iso).toISOString()`.
fn normalize(iso: &str) -> Result<String, AwmError> {
    parse_ms(iso)
        .map(iso_ms)
        .ok_or_else(|| AwmError::InvalidInput("Invalid time value".into()))
}

impl TimelineService {
    /// `GET /api/projects/:id/timeline`: no activity rows, no events. `now_ms` defaults to the clock.
    pub async fn get(
        &self,
        project_id: &str,
        window: &TimelineWindow,
        now_ms: Option<i64>,
    ) -> Result<Timeline, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let from = normalize(&window.from)?;
        let to = normalize(&window.to)?;
        self.projects.must_get(project_id).await?;
        let effort_from = iso_ms(parse_ms(&from).unwrap_or(0) - window.gap_ms);
        let mut tx = self.ctx.db.pool().begin().await?;
        let c = &mut *tx;
        // Newest first so the cap keeps the newest rows; one extra row tells whether the window was truncated.
        let mut raw_rows =
            repo::activity_rows(c, project_id, &from, &to, TIMELINE_MAX_ROWS as i64 + 1).await?;
        let agent_rows = repo::agents(c, project_id).await?;
        let efforts = repo::efforts(c, project_id, &effort_from, &to).await?;
        let question_rows = repo::questions(c, project_id, &from, &to).await?;
        drop(tx);

        let truncated = raw_rows.len() > TIMELINE_MAX_ROWS;
        raw_rows.truncate(TIMELINE_MAX_ROWS);
        raw_rows.reverse();
        let rows: Vec<TimelineRow> = raw_rows
            .into_iter()
            .filter_map(
                |(typ, task_id, subtask_id, agent_id, agent_name, payload, created_at)| {
                    let activity_type = serde_json::from_value(Value::String(typ)).ok()?;
                    let payload = match serde_json::from_str::<Value>(&payload) {
                        Ok(Value::Object(m)) => m,
                        _ => Map::new(),
                    };
                    Some(TimelineRow {
                        session: SessionRow {
                            activity_type,
                            task_id,
                            agent_id,
                            agent_name,
                            payload,
                            created_at,
                        },
                        subtask_id,
                    })
                },
            )
            .collect();
        let agents: Vec<TimelineAgent> = agent_rows
            .into_iter()
            .map(|(id, name, last_seen_at, stale_at)| TimelineAgent {
                id,
                name,
                last_seen_at,
                stale_at,
            })
            .collect();
        let questions: Vec<TimelineQuestion> = question_rows
            .into_iter()
            .filter_map(
                |(
                    id,
                    task_id,
                    subtask_id,
                    asked_by_agent_id,
                    status,
                    created_at,
                    answered_at,
                    updated_at,
                )| {
                    Some(TimelineQuestion {
                        id,
                        task_id,
                        subtask_id,
                        asked_by_agent_id,
                        status: serde_json::from_value(Value::String(status)).ok()?,
                        created_at,
                        answered_at,
                        updated_at,
                    })
                },
            )
            .collect();
        let efforts = efforts
            .iter()
            .filter_map(|j| serde_json::from_str::<Effort>(j).ok())
            .collect();
        Ok(build_timeline(
            &rows,
            &agents,
            &TimelineOptions {
                project_id: project_id.to_string(),
                from,
                to,
                now: now_ms,
                gap_ms: window.gap_ms,
                truncated,
            },
            &TimelineExtras { efforts, questions },
        ))
    }
}

#[cfg(test)]
mod tests;
