//! Port of `packages/server/src/services/sessions.ts`: per-actor work sessions from activity rows, shared by the
//! metrics and timeline services (CONTRACT "Metrics", Sessions). Pure: no database, no events; the callers read the
//! rows (their own repo queries) and pass them in.

use awm_shared::model_a::ActivityType;
use awm_shared::model_c::TIMELINE_SESSION_TASKS_MAX;
use chrono::DateTime;
use serde_json::{Map, Value};
use std::collections::HashMap;

/// One activity row as the session builder needs it.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionRow {
    pub activity_type: ActivityType,
    pub task_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub payload: Map<String, Value>,
    /// ISO-8601.
    pub created_at: String,
}

/// Start (ms) of a part of a session spent on one task; it ends where the next one (or the session) ends.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionSegment {
    /// None only for a session without task rows.
    pub task_id: Option<String>,
    pub start: i64,
    /// Activity rows in the segment.
    pub event_count: i64,
}

/// `[start, end]` (ms) of one actor session plus what happened in it.
#[derive(Debug, Clone, PartialEq)]
pub struct ActorSession {
    pub start: i64,
    pub end: i64,
    /// Activity rows in the session.
    pub event_count: i64,
    /// Distinct tasks of those rows, most recent first, at most TIMELINE_SESSION_TASKS_MAX.
    pub task_ids: Vec<String>,
    /// Per-task segments, oldest first, tiling the session (see `sessions.ts`). Not capped.
    pub segments: Vec<SessionSegment>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ActorSessions {
    pub agent_id: Option<String>,
    /// Denormalised name of the actor's newest row (None for the UI).
    pub name: Option<String>,
    /// Oldest first, not clipped to any window.
    pub sessions: Vec<ActorSession>,
    /// Newest own activity row (ms), sweep rows excluded; None if none.
    pub last_row_at: Option<i64>,
}

/// Current `lastSeenAt` (ms) of an agent by id, if known.
pub type LastSeenAt<'a> = &'a dyn Fn(&str) -> Option<i64>;

pub struct SessionOptions<'a> {
    /// A gap longer than this between two rows of an actor starts a new session.
    pub gap_ms: i64,
    /// Caps the extension of the latest session by `lastSeenAt`.
    pub now: i64,
    /// Current `lastSeenAt` (ms) of an agent, if known.
    pub last_seen_at: Option<LastSeenAt<'a>>,
}

/// Rows that are not an actor's own work: server sweeps attributed to an agent, `awm purge` maintenance, and a human's
/// pause / stop of an agent (the row carries the target agent's id; CONTRACT "Agent pause and stop").
fn is_sweep(t: ActivityType) -> bool {
    use ActivityType::*;
    matches!(
        t,
        AgentStale
            | TaskOrphaned
            | AgentRemoved
            | TrashPurged
            | AgentPaused
            | AgentUnpaused
            | AgentStopRequested
            | AgentStopCancelled
            | AgentStopAcknowledged
            | TaskDueSoon
            | TaskOverdue
            | BackupCompleted
            | BackupFailed
    )
}

/// Key of an actor in the builder's result: the agent id, `""` for the UI.
pub fn actor_key(agent_id: Option<&str>) -> &str {
    agent_id.unwrap_or("")
}

fn is_auto(payload: &Map<String, Value>) -> bool {
    payload.get("auto") == Some(&Value::Bool(true))
}

/// `Date.parse` of an ISO string in ms; None where JS gives NaN.
fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// True for rows that count as an actor's own activity (not written by a server sweep).
pub fn is_actor_activity(
    activity_type: ActivityType,
    agent_id: Option<&str>,
    payload: &Map<String, Value>,
) -> bool {
    if agent_id.is_none() && is_auto(payload) {
        return false; // auto archive
    }
    !is_sweep(activity_type)
}

struct State {
    out: ActorSessions,
    cur: Option<ActorSession>,
}

fn end_session(s: &mut State, end: Option<i64>, gap_ms: i64, now: i64) {
    let Some(mut cur) = s.cur.take() else { return };
    if cur.segments.is_empty() {
        cur.segments.push(SessionSegment {
            task_id: None,
            start: cur.start,
            event_count: cur.event_count,
        });
    }
    if let Some(end) = end
        && end > cur.end
        && end - cur.end <= gap_ms
    {
        cur.end = cur.end.max(end.min(now));
    }
    s.out.sessions.push(cur);
}

/// Per-actor sessions from activity rows ordered by `createdAt`, then insertion (CONTRACT "Metrics", Sessions):
/// a session starts at `agent.registered` or after a gap over `gap_ms`; `agent.stale` ends it (at its payload
/// `lastSeenAt` when within the gap); sweep rows are not activity; the latest open session is extended to the agent's
/// `lastSeenAt` when that is within the gap. Pure. The result is in first-seen order of the actors (the iteration
/// order of the Node `Map`); find one with [`actor_key`].
pub fn build_sessions(rows: &[SessionRow], opts: &SessionOptions) -> Vec<ActorSessions> {
    let (gap_ms, now) = (opts.gap_ms, opts.now);
    let mut states: Vec<State> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();

    for row in rows {
        if row.agent_id.is_none() && (is_auto(&row.payload) || is_sweep(row.activity_type)) {
            continue;
        }
        // shortcut: an unparsable createdAt counts as 0 (JS NaN); rows come from the database, always ISO.
        let t = parse_ms(&row.created_at).unwrap_or(0);
        let key = actor_key(row.agent_id.as_deref()).to_string();
        let i = *index.entry(key).or_insert_with(|| {
            states.push(State {
                out: ActorSessions {
                    agent_id: row.agent_id.clone(),
                    name: None,
                    sessions: vec![],
                    last_row_at: None,
                },
                cur: None,
            });
            states.len() - 1
        });
        let s = &mut states[i];
        if let Some(name) = row.agent_name.as_deref().filter(|n| !n.is_empty()) {
            s.out.name = Some(name.to_string());
        }
        if row.activity_type == ActivityType::AgentStale {
            let last_seen = row
                .payload
                .get("lastSeenAt")
                .and_then(Value::as_str)
                .and_then(parse_ms);
            end_session(s, last_seen, gap_ms, now);
            continue;
        }
        if !is_actor_activity(row.activity_type, row.agent_id.as_deref(), &row.payload) {
            continue;
        }
        let starts = row.activity_type == ActivityType::AgentRegistered
            || s.cur.as_ref().is_none_or(|c| t - c.end > gap_ms);
        if starts {
            end_session(s, None, gap_ms, now);
            s.cur = Some(ActorSession {
                start: t,
                end: t,
                event_count: 0,
                task_ids: vec![],
                segments: vec![],
            });
        }
        let cur = s.cur.as_mut().expect("session opened above");
        cur.end = cur.end.max(t);
        cur.event_count += 1;
        let task_id = row.task_id.as_deref().filter(|id| !id.is_empty());
        match cur.segments.last_mut() {
            // Leading rows without a task wait for the first task segment, which starts at the session start.
            None => {
                if let Some(id) = task_id {
                    let (start, event_count) = (cur.start, cur.event_count);
                    cur.segments.push(SessionSegment {
                        task_id: Some(id.to_string()),
                        start,
                        event_count,
                    });
                }
            }
            Some(seg) => match task_id {
                Some(id) if Some(id) != seg.task_id.as_deref() => {
                    let start = t.max(seg.start);
                    cur.segments.push(SessionSegment {
                        task_id: Some(id.to_string()),
                        start,
                        event_count: 1,
                    });
                }
                _ => seg.event_count += 1,
            },
        }
        if let Some(id) = task_id {
            match cur.task_ids.iter().position(|x| x == id) {
                Some(0) => {}
                found => {
                    if let Some(i) = found {
                        cur.task_ids.remove(i);
                    }
                    cur.task_ids.insert(0, id.to_string());
                    cur.task_ids.truncate(TIMELINE_SESSION_TASKS_MAX);
                }
            }
        }
        s.out.last_row_at = Some(s.out.last_row_at.unwrap_or(t).max(t));
    }

    states
        .into_iter()
        .map(|mut s| {
            let seen = match (s.out.agent_id.as_deref(), opts.last_seen_at) {
                (Some(id), Some(f)) if !id.is_empty() => f(id),
                _ => None,
            };
            end_session(&mut s, seen, gap_ms, now);
            s.out
        })
        .collect()
}

#[cfg(test)]
mod tests;
