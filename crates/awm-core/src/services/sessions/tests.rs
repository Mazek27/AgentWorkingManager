//! Ported from `sessions.test.ts` ("buildSessions (shared by metrics and timeline)") and `agent-cleanup.test.ts`
//! ("agent.removed is a sweep row").

use super::*;
use awm_shared::model_c::SESSION_GAP_MS;
use serde_json::json;

const MIN: i64 = 60_000;

fn t0() -> i64 {
    parse_ms("2026-01-01T00:00:00.000Z").unwrap()
}

fn at(min: f64) -> String {
    crate::util::iso(DateTime::from_timestamp_millis(t0() + (min * MIN as f64) as i64).unwrap())
}

const A: (Option<&str>, Option<&str>) = (Some("a1"), Some("alice"));
const UI: (Option<&str>, Option<&str>) = (None, None);

fn row(min: f64, ty: ActivityType, who: (Option<&str>, Option<&str>)) -> SessionRow {
    SessionRow {
        activity_type: ty,
        task_id: None,
        agent_id: who.0.map(str::to_string),
        agent_name: who.1.map(str::to_string),
        payload: Map::new(),
        created_at: at(min),
    }
}

fn task(mut r: SessionRow, id: &str) -> SessionRow {
    r.task_id = Some(id.to_string());
    r
}

fn payload(mut r: SessionRow, v: Value) -> SessionRow {
    r.payload = v.as_object().unwrap().clone();
    r
}

fn opts() -> SessionOptions<'static> {
    SessionOptions {
        gap_ms: 10 * MIN,
        now: t0() + 24 * 60 * MIN,
        last_seen_at: None,
    }
}

fn get<'a>(out: &'a [ActorSessions], key: &str) -> Option<&'a ActorSessions> {
    out.iter().find(|a| actor_key(a.agent_id.as_deref()) == key)
}

fn spans_for(rows: &[SessionRow], o: &SessionOptions, key: &str) -> Option<Vec<(i64, i64, i64)>> {
    let out = build_sessions(rows, o);
    get(&out, key).map(|a| {
        a.sessions
            .iter()
            .map(|s| ((s.start - t0()) / MIN, (s.end - t0()) / MIN, s.event_count))
            .collect()
    })
}

fn spans(rows: &[SessionRow], o: &SessionOptions) -> Vec<(i64, i64, i64)> {
    spans_for(rows, o, "a1").unwrap()
}

use ActivityType::*;

// Ported from sessions.test.ts "groups rows within the gap into one session"
#[test]
fn groups_rows_within_the_gap() {
    let rows = [
        row(0.0, NoteAdded, A),
        row(2.0, NoteAdded, A),
        row(4.0, NoteAdded, A),
    ];
    assert_eq!(spans(&rows, &opts()), vec![(0, 4, 3)]);
}

// Ported from sessions.test.ts "splits on a gap over gapMs and on agent.registered"
#[test]
fn splits_on_gap_and_registered() {
    let rows = [
        row(0.0, NoteAdded, A),
        row(15.0, NoteAdded, A),
        row(16.0, AgentRegistered, A),
        row(17.0, NoteAdded, A),
    ];
    assert_eq!(
        spans(&rows, &opts()),
        vec![(0, 0, 1), (15, 15, 1), (16, 17, 2)]
    );
    // Same rows, metrics' 30 min gap: the first two merge.
    let o = SessionOptions {
        gap_ms: SESSION_GAP_MS as i64,
        ..opts()
    };
    assert_eq!(spans(&rows, &o), vec![(0, 15, 2), (16, 17, 2)]);
}

// Ported from sessions.test.ts "extends the latest session to lastSeenAt within the gap, capped at now"
#[test]
fn extends_to_last_seen_capped_at_now() {
    let rows = [row(0.0, NoteAdded, A)];
    let seen8 = |_: &str| Some(t0() + 8 * MIN);
    let seen11 = |_: &str| Some(t0() + 11 * MIN);
    assert_eq!(
        spans(
            &rows,
            &SessionOptions {
                last_seen_at: Some(&seen8),
                ..opts()
            }
        ),
        vec![(0, 8, 1)]
    );
    assert_eq!(
        spans(
            &rows,
            &SessionOptions {
                last_seen_at: Some(&seen11),
                ..opts()
            }
        ),
        vec![(0, 0, 1)]
    );
    let capped = SessionOptions {
        now: t0() + 5 * MIN,
        last_seen_at: Some(&seen8),
        ..opts()
    };
    assert_eq!(spans(&rows, &capped), vec![(0, 5, 1)]);
}

// Ported from sessions.test.ts "agent.stale ends the session at its lastSeenAt; sweep rows and auto archive are not activity"
#[test]
fn stale_ends_session_and_sweep_rows_are_not_activity() {
    let rows = [
        row(0.0, NoteAdded, A),
        payload(row(9.0, AgentStale, A), json!({ "lastSeenAt": at(3.0) })),
        task(row(9.0, TaskOrphaned, A), "t1"),
        row(10.0, NoteAdded, A),
        payload(
            task(row(12.0, TaskArchived, UI), "t1"),
            json!({ "auto": true }),
        ),
    ];
    assert_eq!(spans(&rows, &opts()), vec![(0, 3, 1), (10, 10, 1)]);
    // Due notifications are system rows without an actor: no UI session, not counted for the agent either.
    let due = [
        row(0.0, NoteAdded, A),
        task(row(1.0, TaskDueSoon, UI), "t1"),
        task(row(2.0, TaskOverdue, UI), "t1"),
    ];
    assert_eq!(spans(&due, &opts()), vec![(0, 0, 1)]);
    assert_eq!(spans_for(&due, &opts(), ""), None);
    let act =
        |r: &SessionRow| is_actor_activity(r.activity_type, r.agent_id.as_deref(), &r.payload);
    assert!(!act(&due[1]));
    assert!(!act(&due[2]));
    let out = build_sessions(&rows, &opts());
    assert!(get(&out, actor_key(None)).is_none());
    assert_eq!(get(&out, "a1").unwrap().last_row_at, Some(t0() + 10 * MIN));
    assert!(!act(&rows[1]));
    assert!(!act(&rows[4]));
    assert!(act(&rows[0]));
}

// Ported from sessions.test.ts "keeps distinct task ids, most recent first, capped"
#[test]
fn keeps_distinct_task_ids_capped() {
    let mut rows: Vec<SessionRow> = (0..TIMELINE_SESSION_TASKS_MAX + 2)
        .map(|i| task(row(i as f64 * 0.1, NoteAdded, A), &format!("t{i}")))
        .collect();
    rows.push(task(row(2.0, NoteAdded, A), "t3"));
    let out = build_sessions(&rows, &opts());
    let ids = &get(&out, "a1").unwrap().sessions[0].task_ids;
    assert_eq!(ids.len(), TIMELINE_SESSION_TASKS_MAX);
    assert_eq!(ids[0], "t3");
    assert_eq!(ids[1], format!("t{}", TIMELINE_SESSION_TASKS_MAX + 1));
    assert_eq!(
        ids.iter().collect::<std::collections::HashSet<_>>().len(),
        ids.len()
    );
}

// Ported from sessions.test.ts "groups UI rows under the empty key with the denormalised name of agents"
#[test]
fn groups_ui_rows_under_empty_key() {
    let out = build_sessions(
        &[
            task(row(0.0, TaskCreated, UI), "t1"),
            row(1.0, NoteAdded, A),
        ],
        &opts(),
    );
    let ui = get(&out, "").unwrap();
    assert_eq!((ui.agent_id.as_deref(), ui.name.as_deref()), (None, None));
    assert_eq!(ui.sessions.len(), 1);
    assert_eq!(ui.sessions[0].event_count, 1);
    assert_eq!(ui.sessions[0].task_ids, vec!["t1".to_string()]);
    assert_eq!(get(&out, "a1").unwrap().name.as_deref(), Some("alice"));
    // First-seen order, as the Node Map.
    assert_eq!(
        out.iter().map(|a| a.agent_id.clone()).collect::<Vec<_>>(),
        vec![None, Some("a1".to_string())]
    );
}

// Segment rules of the ActorSession doc comment (no Node case; covers the branches of the loop).
#[test]
fn segments_tile_the_session() {
    let rows = [
        row(0.0, NoteAdded, A),
        task(row(1.0, NoteAdded, A), "t1"),
        row(2.0, NoteAdded, A),
        task(row(3.0, NoteAdded, A), "t2"),
        row(20.0, NoteAdded, A),
    ];
    let out = build_sessions(&rows, &opts());
    let s = &get(&out, "a1").unwrap().sessions;
    let seg = |task: Option<&str>, min: i64, n: i64| SessionSegment {
        task_id: task.map(str::to_string),
        start: t0() + min * MIN,
        event_count: n,
    };
    assert_eq!(
        s[0].segments,
        vec![seg(Some("t1"), 0, 3), seg(Some("t2"), 3, 1)]
    );
    assert_eq!(s[1].segments, vec![seg(None, 20, 1)]);
}

// Ported from agent-cleanup.test.ts "agent.removed is a sweep row, not the agent's own activity (sessions / metrics)"
#[test]
fn agent_removed_is_a_sweep_row() {
    assert!(!is_actor_activity(AgentRemoved, Some("a"), &Map::new()));
    assert!(is_actor_activity(AgentRestored, Some("a"), &Map::new()));
}
