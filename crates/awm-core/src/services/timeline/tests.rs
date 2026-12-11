//! Ported from `timeline.test.ts`. The service cases insert rows with SQL because the agents / tasks / subtasks /
//! questions services are not ported yet.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::EffortInput;
use awm_shared::model_d::ServerEvent;
use serde_json::json;

const MIN: i64 = 60_000;

fn t0() -> i64 {
    parse_ms("2026-01-01T00:00:00.000Z").unwrap()
}

fn at(min: i64) -> String {
    iso_ms(t0() + min * MIN)
}

type Who = (Option<&'static str>, Option<&'static str>);
const A: Who = (Some("a1"), Some("alice"));
const B: Who = (Some("b1"), Some("bob"));
const UI: Who = (None, None);

fn row(min: i64, ty: ActivityType, who: Who) -> TimelineRow {
    TimelineRow {
        session: SessionRow {
            activity_type: ty,
            task_id: None,
            agent_id: who.0.map(str::to_string),
            agent_name: who.1.map(str::to_string),
            payload: Map::new(),
            created_at: at(min),
        },
        subtask_id: None,
    }
}

fn note(min: i64, who: Who) -> TimelineRow {
    row(min, ActivityType::NoteAdded, who)
}

impl TimelineRow {
    fn task(mut self, id: &str) -> Self {
        self.session.task_id = Some(id.into());
        self
    }
    fn sub(mut self, id: &str) -> Self {
        self.subtask_id = Some(id.into());
        self
    }
    fn payload(mut self, v: Value) -> Self {
        self.session.payload = v.as_object().unwrap().clone();
        self
    }
}

fn agent(id: &str, name: &str, last_seen_min: i64, stale_at: Option<String>) -> TimelineAgent {
    TimelineAgent {
        id: id.into(),
        name: name.into(),
        last_seen_at: at(last_seen_min),
        stale_at,
    }
}

/// Window 00:00-02:00, now 02:00 (unless overridden), gap 10 min.
fn opts() -> TimelineOptions {
    TimelineOptions {
        project_id: "p1".into(),
        from: at(0),
        to: at(120),
        now: t0() + 120 * MIN,
        gap_ms: 10 * MIN,
        truncated: false,
    }
}

fn build_with(
    rows: &[TimelineRow],
    agents: &[TimelineAgent],
    o: TimelineOptions,
    extras: &TimelineExtras,
) -> Timeline {
    build_timeline(rows, agents, &o, extras)
}

fn build(rows: &[TimelineRow], agents: &[TimelineAgent]) -> Timeline {
    build_with(rows, agents, opts(), &TimelineExtras::default())
}

fn effort(min: i64, f: impl FnOnce(&mut EffortInput)) -> Effort {
    let mut input = EffortInput {
        seconds: 60,
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        model: None,
    };
    f(&mut input);
    Effort {
        input,
        measured_at: at(min),
        agent_id: Some("a1".into()),
    }
}

fn span_of(l: &TimelineLane, i: usize) -> (String, String) {
    (l.sessions[i].start.clone(), l.sessions[i].end.clone())
}

// Ported from timeline.test.ts "groups events within gap into one session"
#[test]
fn groups_events_within_gap_into_one_session() {
    let t = build(
        &[note(0, A), note(2, A), note(4, A)],
        &[agent("a1", "alice", 4, None)],
    );
    assert_eq!(t.lanes.len(), 1);
    assert_eq!(t.lanes[0].name, "alice");
    assert_eq!(t.lanes[0].event_count, 3);
    assert!(!t.lanes[0].live);
    assert_eq!(
        t.lanes[0].sessions,
        vec![TimelineSession {
            start: at(0),
            end: at(4),
            open: false,
            event_count: 3,
            task_ids: vec![],
            segments: Some(vec![TimelineSegment {
                task_id: None,
                start: at(0),
                end: at(4),
                event_count: 3
            }]),
            effort: Some(None),
        }]
    );
}

// Ported from timeline.test.ts "splits sessions on gap > gapMs; single event gives a zero-length session"
#[test]
fn splits_sessions_on_gap_and_a_single_event_is_zero_length() {
    let t = build(&[note(0, A), note(15, A), note(16, A)], &[]);
    assert_eq!(span_of(&t.lanes[0], 0), (at(0), at(0)));
    assert_eq!(span_of(&t.lanes[0], 1), (at(15), at(16)));
    assert_eq!(t.lanes[0].sessions.len(), 2);
}

// Ported from timeline.test.ts "separate lane per agent and one for UI, ordered last"
#[test]
fn separate_lane_per_agent_and_one_for_ui_ordered_last() {
    let t = build(
        &[
            row(0, ActivityType::TaskCreated, UI).task("t1"),
            note(50, UI),
            note(1, A),
            note(30, B),
        ],
        &[agent("a1", "alice", 1, None), agent("b1", "bob", 30, None)],
    );
    let got: Vec<_> = t
        .lanes
        .iter()
        .map(|l| (l.agent_id.as_deref(), l.name.as_str()))
        .collect();
    assert_eq!(
        got,
        [
            (Some("b1"), "bob"),
            (Some("a1"), "alice"),
            (None, METRICS_UI_AGENT_NAME)
        ]
    );
    assert!(!t.lanes[2].live);
    assert_eq!(t.lanes[2].last_seen_at, None);
}

// Ported from timeline.test.ts "open session extends to now for a live agent; not when idle or when the window ends before now"
#[test]
fn open_session_extends_to_now_for_a_live_agent() {
    let rows = [note(110, A), note(115, A)];
    let live = build(&rows, &[agent("a1", "alice", 119, None)]);
    assert!(live.lanes[0].live);
    assert!(live.lanes[0].sessions[0].open);
    assert_eq!(span_of(&live.lanes[0], 0), (at(110), at(120)));

    let idle = build(&rows, &[agent("a1", "alice", 115, None)]);
    assert!(!idle.lanes[0].sessions[0].open);
    assert_eq!(idle.lanes[0].sessions[0].end, at(115));

    let mut o = opts();
    o.to = at(118);
    let past = build_with(
        &rows,
        &[agent("a1", "alice", 119, None)],
        o,
        &TimelineExtras::default(),
    );
    assert!(!past.lanes[0].sessions[0].open);
    assert_eq!(past.lanes[0].sessions[0].end, at(118));

    // Live but silent for longer than the gap: the old bar stays closed.
    let quiet = build(&[note(60, A)], &[agent("a1", "alice", 119, None)]);
    assert!(!quiet.lanes[0].sessions[0].open);
    assert_eq!(quiet.lanes[0].sessions[0].end, at(60));
}

// Ported from timeline.test.ts "lanes with an open session come first"
#[test]
fn lanes_with_an_open_session_come_first() {
    let t = build(
        &[note(112, A), note(115, B)],
        &[
            agent("a1", "alice", 119, None),
            agent("b1", "bob", 115, None),
        ],
    );
    let names: Vec<_> = t.lanes.iter().map(|l| l.name.as_str()).collect();
    assert_eq!(names, ["alice", "bob"]);
}

// Ported from timeline.test.ts "includes a silent agent seen in the window as an empty lane; omits agents seen before it"
#[test]
fn includes_a_silent_agent_seen_in_the_window_as_an_empty_lane() {
    let t = build(
        &[],
        &[
            agent("a1", "alice", 119, None),
            agent("b1", "bob", -10, None),
        ],
    );
    assert_eq!(
        t.lanes,
        vec![TimelineLane {
            agent_id: Some("a1".into()),
            name: "alice".into(),
            live: true,
            last_seen_at: Some(at(119)),
            stale_at: None,
            event_count: 0,
            sessions: vec![],
            markers: vec![],
            waiting: Some(vec![]),
            waiting_on_human: Some(false),
        }]
    );
}

// Ported from timeline.test.ts "markers for task done/blocked/in_review, subtask blocked and questions only"
#[test]
fn markers_for_task_done_blocked_in_review_subtask_blocked_and_questions_only() {
    let status = |min, ty, task: &str, to: &str| {
        row(min, ty, A)
            .task(task)
            .payload(json!({"from": "x", "to": to}))
    };
    let t = build(
        &[
            status(1, ActivityType::TaskStatusChanged, "t1", "in_progress"),
            status(2, ActivityType::TaskStatusChanged, "t1", "blocked"),
            status(3, ActivityType::SubtaskStatusChanged, "t1", "blocked").sub("s1"),
            status(4, ActivityType::SubtaskStatusChanged, "t1", "done").sub("s2"),
            row(5, ActivityType::QuestionAsked, A).task("t1"),
            status(6, ActivityType::TaskStatusChanged, "t1", "done"),
            status(7, ActivityType::TaskStatusChanged, "t2", "in_review"),
        ],
        &[],
    );
    let mk = |min, kind, task: &str, sub: Option<&str>| TimelineMarker {
        at: at(min),
        kind,
        task_id: Some(task.into()),
        subtask_id: sub.map(str::to_string),
    };
    use TimelineMarkerKind::*;
    assert_eq!(
        t.lanes[0].markers,
        vec![
            mk(2, Blocked, "t1", None),
            mk(3, Blocked, "t1", Some("s1")),
            mk(5, Question, "t1", None),
            mk(6, Done, "t1", None),
            mk(7, InReview, "t2", None),
        ]
    );
}

// Ported from timeline.test.ts "taskIds distinct, recent-first, capped at 10"
#[test]
fn task_ids_distinct_recent_first_capped_at_10() {
    let mut rows: Vec<TimelineRow> = (0..12).map(|i| note(i, A).task(&format!("t{i}"))).collect();
    rows.push(note(12, A).task("t0"));
    let ids = &build(&rows, &[]).lanes[0].sessions[0].task_ids;
    assert_eq!(
        ids,
        &["t0", "t11", "t10", "t9", "t8", "t7", "t6", "t5", "t4", "t3"]
    );
}

// Ported from timeline.test.ts "falls back to agent_name when the agent row is missing"
#[test]
fn falls_back_to_agent_name_when_the_agent_row_is_missing() {
    let t = build(&[note(0, A)], &[]);
    let l = &t.lanes[0];
    assert_eq!(l.agent_id.as_deref(), Some("a1"));
    assert_eq!(l.name, "alice");
    assert_eq!(l.last_seen_at, None);
    assert!(!l.live);
}

// Ported from timeline.test.ts "server-written rows never count as agent activity"
#[test]
fn server_written_rows_never_count_as_agent_activity() {
    let t = build(
        &[
            note(0, A),
            row(20, ActivityType::AgentStale, A).payload(json!({"lastSeenAt": at(5)})),
            row(20, ActivityType::TaskOrphaned, A).task("t1"),
            row(30, ActivityType::TaskArchived, UI)
                .task("t1")
                .payload(json!({"auto": true, "olderThanDays": 7})),
        ],
        &[agent("a1", "alice", 5, Some(at(20)))],
    );
    assert_eq!(t.lanes.len(), 1);
    assert_eq!(t.lanes[0].event_count, 1);
    assert_eq!(t.lanes[0].stale_at, Some(at(20)));
    assert_eq!(span_of(&t.lanes[0], 0), (at(0), at(5)));
    assert_eq!(t.lanes[0].sessions.len(), 1);
}

mod segments {
    use super::*;

    fn segs(t: &Timeline, i: usize) -> Vec<(Option<String>, String, String, u64)> {
        t.lanes[0].sessions[i]
            .segments
            .as_ref()
            .unwrap()
            .iter()
            .map(|s| {
                (
                    s.task_id.clone(),
                    s.start.clone(),
                    s.end.clone(),
                    s.event_count,
                )
            })
            .collect()
    }

    fn seg(task: &str, s: i64, e: i64, n: u64) -> (Option<String>, String, String, u64) {
        (Some(task.into()), at(s), at(e), n)
    }

    // Ported from timeline.test.ts "segments tile the session per task; task-less rows join the current segment, ..."
    #[test]
    fn tile_the_session_per_task() {
        let t = build(
            &[
                note(0, A),
                note(1, A).task("t1"),
                note(2, A),
                note(3, A).task("t1"),
                note(5, A).task("t2"),
                note(6, A),
                note(8, A).task("t1"),
            ],
            &[],
        );
        assert_eq!(
            segs(&t, 0),
            [seg("t1", 0, 5, 4), seg("t2", 5, 8, 2), seg("t1", 8, 8, 1)]
        );
    }

    // Ported from timeline.test.ts "segments the last segment runs to the extended end of an open session"
    #[test]
    fn the_last_segment_runs_to_the_extended_end_of_an_open_session() {
        let t = build(
            &[note(110, A).task("t1"), note(115, A).task("t2")],
            &[agent("a1", "alice", 119, None)],
        );
        assert_eq!(
            segs(&t, 0),
            [seg("t1", 110, 115, 1), seg("t2", 115, 120, 1)]
        );
    }

    // Ported from timeline.test.ts "segments are clipped to the window like the session"
    #[test]
    fn are_clipped_to_the_window_like_the_session() {
        let rows = [
            note(-5, A).task("t1"),
            note(-2, A).task("t2"),
            note(3, A).task("t3"),
        ];
        let mut o = opts();
        o.to = at(2);
        let t = build_with(&rows, &[], o, &TimelineExtras::default());
        // The session -5..3 is clipped to 0..2: t2 is in effect at 0, t3 starts after the window.
        assert_eq!(span_of(&t.lanes[0], 0), (at(0), at(2)));
        assert_eq!(segs(&t, 0), [seg("t2", 0, 2, 1)]);
    }

    // Ported from timeline.test.ts "segments fold the oldest ones into one leading task-less segment over TIMELINE_SESSION_SEGMENTS_MAX"
    #[test]
    fn fold_the_oldest_ones_over_the_cap() {
        let n = (TIMELINE_SESSION_SEGMENTS_MAX + 5) as i64;
        let rows: Vec<_> = (0..n).map(|i| note(i, A).task(&format!("t{i}"))).collect();
        let t = build(&rows, &[]);
        let list = t.lanes[0].sessions[0].segments.as_ref().unwrap();
        assert_eq!(list.len(), TIMELINE_SESSION_SEGMENTS_MAX);
        assert_eq!(
            list[0],
            TimelineSegment {
                task_id: None,
                start: at(0),
                end: at(6),
                event_count: 6
            }
        );
        assert_eq!(list[1].task_id.as_deref(), Some("t6"));
        assert_eq!(list[1].start, at(6));
        assert_eq!(
            list.last().unwrap(),
            &TimelineSegment {
                task_id: Some(format!("t{}", n - 1)),
                start: at(n - 1),
                end: at(n - 1),
                event_count: 1
            }
        );
    }
}

mod efforts {
    use super::*;

    // Ported from timeline.test.ts "effort sums the efforts measured in a session (and within the gap after it), ..."
    #[test]
    fn sums_the_efforts_measured_in_a_session_and_within_the_gap_after_it() {
        let rows = [note(0, A), note(5, A), note(40, A)];
        let extras = TimelineExtras {
            efforts: vec![
                effort(1, |e| {
                    e.input_tokens = Some(100);
                    e.output_tokens = Some(10);
                    e.cache_read_tokens = Some(1000);
                    e.model = Some("opus".into());
                }),
                effort(5, |e| {
                    e.output_tokens = Some(30);
                    e.model = Some("sonnet".into());
                }),
                // within the gap after 5
                effort(14, |e| {
                    e.seconds = 30;
                    e.output_tokens = Some(15);
                    e.model = Some("opus".into());
                }),
                effort(16, |_| {}), // after end + gap: in no session
                {
                    // other agent
                    let mut e = effort(40, |_| {});
                    e.agent_id = Some("b1".into());
                    e
                },
            ],
            questions: vec![],
        };
        let t = build_with(&rows, &[], opts(), &extras);
        let sessions = &t.lanes[0].sessions;
        assert_eq!(
            sessions[0].effort,
            Some(Some(TimelineSessionEffort {
                steps: 3,
                seconds: 150,
                input_tokens: 100,
                output_tokens: 55,
                cache_read_tokens: 1000,
                model: Some("sonnet".into()),
            }))
        );
        assert_eq!(sessions[1].effort, Some(None));
    }

    // Ported from timeline.test.ts "effort goes to the later session when the gap after one overlaps the next one, ..."
    #[test]
    fn goes_to_the_later_session_when_the_gap_after_one_overlaps_the_next() {
        // agent.registered starts a new session within the gap.
        let rows = [
            note(0, A),
            row(3, ActivityType::AgentRegistered, A),
            note(4, A),
        ];
        let extras = TimelineExtras {
            efforts: vec![effort(5, |e| e.output_tokens = Some(7))],
            questions: vec![],
        };
        let t = build_with(&rows, &[], opts(), &extras);
        let got: Vec<_> = t.lanes[0]
            .sessions
            .iter()
            .map(|s| s.effort.clone())
            .collect();
        assert_eq!(
            got,
            [
                Some(None),
                Some(Some(TimelineSessionEffort {
                    steps: 1,
                    seconds: 60,
                    input_tokens: 0,
                    output_tokens: 7,
                    cache_read_tokens: 0,
                    model: None,
                }))
            ]
        );
    }
}

mod waiting {
    use super::*;

    fn q(id: &str, f: impl FnOnce(&mut TimelineQuestion)) -> TimelineQuestion {
        let mut q = TimelineQuestion {
            id: id.into(),
            task_id: "t1".into(),
            subtask_id: None,
            asked_by_agent_id: Some("a1".into()),
            status: QuestionStatus::Open,
            created_at: at(10),
            answered_at: None,
            updated_at: at(10),
        };
        f(&mut q);
        q
    }

    fn span(q: &str, sub: Option<&str>, s: i64, e: Option<i64>) -> TimelineWaiting {
        TimelineWaiting {
            question_id: q.into(),
            task_id: "t1".into(),
            subtask_id: sub.map(str::to_string),
            start: at(s),
            end: e.map(at),
        }
    }

    // Ported from timeline.test.ts "waiting on human spans from asked to answered / cancelled / open, ..."
    #[test]
    fn spans_from_asked_to_answered_cancelled_or_open_clipped_to_the_window() {
        let extras = TimelineExtras {
            efforts: vec![],
            questions: vec![
                q("q3", |q| q.created_at = at(100)),
                q("q1", |q| {
                    q.created_at = at(-30);
                    q.status = QuestionStatus::Answered;
                    q.answered_at = Some(at(20));
                    q.updated_at = at(20);
                    q.subtask_id = Some("s1".into());
                }),
                q("q2", |q| {
                    q.created_at = at(30);
                    q.status = QuestionStatus::Cancelled;
                    q.updated_at = at(40);
                }),
                // before the window
                q("q0", |q| {
                    q.created_at = at(-30);
                    q.status = QuestionStatus::Answered;
                    q.answered_at = Some(at(-5));
                    q.updated_at = at(-5);
                }),
                // asked from the UI
                q("qu", |q| {
                    q.asked_by_agent_id = None;
                    q.created_at = at(50);
                }),
            ],
        };
        let t = build_with(&[note(0, A)], &[], opts(), &extras);
        assert_eq!(t.lanes.len(), 1);
        assert_eq!(
            t.lanes[0].waiting,
            Some(vec![
                span("q1", Some("s1"), 0, Some(20)),
                span("q2", None, 30, Some(40)),
                span("q3", None, 100, None),
            ])
        );
        assert_eq!(t.lanes[0].waiting_on_human, Some(true));
    }

    // Ported from timeline.test.ts "waiting on human an open question in a window ending before now ends at the window end; ..."
    #[test]
    fn an_open_question_in_a_window_ending_before_now_ends_at_the_window_end() {
        let mut o = opts();
        o.to = at(60);
        let extras = TimelineExtras {
            efforts: vec![],
            questions: vec![
                q("q1", |q| q.created_at = at(50)),
                q("q2", |q| {
                    q.asked_by_agent_id = Some("b1".into());
                    q.status = QuestionStatus::Answered;
                    q.answered_at = Some(at(20));
                    q.updated_at = at(20);
                }),
            ],
        };
        let t = build_with(&[], &[], o, &extras);
        // Lanes for agents that only waited in the window (no activity, never seen).
        let by_id = |id: &str| {
            t.lanes
                .iter()
                .find(|l| l.agent_id.as_deref() == Some(id))
                .unwrap()
        };
        let a = by_id("a1");
        assert_eq!(a.name, "a1");
        assert_eq!(a.waiting_on_human, Some(true));
        assert_eq!(a.waiting, Some(vec![span("q1", None, 50, Some(60))]));
        let b = by_id("b1");
        assert_eq!(b.waiting_on_human, Some(false));
        assert_eq!(b.waiting, Some(vec![span("q2", None, 10, Some(20))]));
    }

    // Ported from timeline.test.ts "waiting on human an open question created after the window sets the flag without a span or a lane of its own"
    #[test]
    fn an_open_question_after_the_window_sets_the_flag_without_a_span() {
        let mut o = opts();
        o.to = at(60);
        let extras = TimelineExtras {
            efforts: vec![],
            questions: vec![q("q1", |q| q.created_at = at(90))],
        };
        let t = build_with(&[note(0, A)], &[], o, &extras);
        assert_eq!(t.lanes.len(), 1);
        assert_eq!(t.lanes[0].waiting, Some(vec![]));
        assert_eq!(t.lanes[0].waiting_on_human, Some(true));
    }
}

// Ported from timeline.test.ts "clips a lastSeenAt extension at the window end and passes truncated through"
#[test]
fn clips_a_last_seen_extension_at_the_window_end_and_passes_truncated_through() {
    let mut o = opts();
    o.to = at(60);
    o.truncated = true;
    let t = build_with(
        &[note(55, A)],
        &[agent("a1", "alice", 65, None)],
        o,
        &TimelineExtras::default(),
    );
    assert!(t.truncated);
    assert_eq!(span_of(&t.lanes[0], 0), (at(55), at(60)));
}

#[test]
fn lane_names_sort_like_locale_compare() {
    assert_eq!(locale_compare("alice", "Bob"), Ordering::Less);
    assert_eq!(locale_compare("a", "A"), Ordering::Less);
    assert_eq!(locale_compare("a-b", "a1"), Ordering::Less);
    assert_eq!(locale_compare("a1", "ab"), Ordering::Less);
    assert_eq!(locale_compare("main", "main/sub-1"), Ordering::Less);
}

// ---------------------------------------------------------------------------
// timeline service
// ---------------------------------------------------------------------------

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TimelineService>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let svc = Services::new(ctx.clone()).start().get::<TimelineService>();
    Fx { ctx, svc }
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn activity_count(&self) -> i64 {
        let r: (i64,) = awm_db::sqlx::query_as("SELECT count(*) FROM activity")
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap();
        r.0
    }
}

fn window(now: i64) -> TimelineWindow {
    TimelineWindow {
        from: iso_ms(now - 24 * 60 * MIN),
        to: iso_ms(now),
        gap_ms: 30 * MIN,
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// A project with agent alice (seen now), as `agents.register` leaves it.
async fn seed(f: &Fx) {
    let now = iso_ms(now_ms());
    f.sql(&format!(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', '{now}', '{now}')"
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', '{now}', '{now}')"
    ))
    .await;
}

async fn act(f: &Fx, id: &str, task: Option<&str>, agent: Option<&str>, ty: &str, payload: &str) {
    let n: i64 = id[1..].parse().unwrap_or(0); // r<n>: n x 10 ms apart, so segments do not start in one millisecond
    let ts = iso_ms(now_ms() - 1000 + n * 10);
    let name = agent.map(|_| "alice");
    awm_db::sqlx::query(
        "INSERT INTO activity (id, project_id, task_id, agent_id, agent_name, type, payload, created_at) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(task)
    .bind(agent)
    .bind(name)
    .bind(ty)
    .bind(payload)
    .bind(ts)
    .execute(f.ctx.db.pool())
    .await
    .unwrap();
}

// Ported from timeline.test.ts "timeline service unknown project throws NotFoundError"
#[tokio::test]
async fn unknown_project_is_not_found() {
    let f = fx().await;
    assert_eq!(
        f.svc
            .get("nope", &window(now_ms()), None)
            .await
            .unwrap_err(),
        AwmError::not_found("Project", "nope", None)
    );
}

// Ported from timeline.test.ts "timeline service builds lanes from real rows"
#[tokio::test]
async fn builds_lanes_from_real_rows() {
    let f = fx().await;
    seed(&f).await;
    f.sql("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't')")
        .await;
    act(&f, "r0", None, None, "project.created", "{}").await;
    act(&f, "r1", None, Some("a1"), "agent.registered", "{}").await;
    act(&f, "r2", Some("t1"), Some("a1"), "task.created", "{}").await;
    act(
        &f,
        "r3",
        Some("t1"),
        Some("a1"),
        "task.status_changed",
        r#"{"from":"todo","to":"blocked"}"#,
    )
    .await;
    let now = now_ms();
    let tl = f
        .svc
        .get("p1", &window(now + 1000), Some(now))
        .await
        .unwrap();
    // alice's lane first (open session); the project.created row is the UI lane's.
    let l = &tl.lanes[0];
    assert_eq!(l.agent_id.as_deref(), Some("a1"));
    assert_eq!(l.name, "alice");
    assert!(l.live);
    assert_eq!(l.event_count, 3);
    assert!(l.sessions[0].open);
    assert_eq!(l.sessions[0].task_ids, ["t1"]);
    let kinds: Vec<_> = l.markers.iter().map(|m| m.kind).collect();
    assert_eq!(kinds, [TimelineMarkerKind::Blocked]);
    let rest: Vec<_> = tl.lanes[1..].iter().map(|l| l.agent_id.clone()).collect();
    assert_eq!(rest, [None]);
}

// Ported from timeline.test.ts "timeline service loads measured efforts of live subtasks and agent-asked questions of live tasks"
#[tokio::test]
async fn loads_measured_efforts_and_agent_asked_questions_of_live_tasks() {
    let f = fx().await;
    seed(&f).await;
    let now = now_ms();
    let measured = iso_ms(now - 500);
    for sql in [
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't'), ('gone', 'p1', 'Gone', 't', 't')".to_string(),
        "UPDATE tasks SET deleted_at = 't' WHERE id = 'gone'".to_string(),
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('plan', 't1', 'Plan', 't', 't'), ('trashed', 't1', 'Trashed', 't', 't')".to_string(),
        format!(r#"UPDATE subtasks SET effort = '{{"seconds":40,"outputTokens":40,"model":"opus","measuredAt":"{measured}","agentId":"a1"}}' WHERE id = 'plan'"#),
        format!(r#"UPDATE subtasks SET effort = '{{"seconds":999,"measuredAt":"{measured}","agentId":"a1"}}', deleted_at = 't' WHERE id = 'trashed'"#),
        format!("INSERT INTO questions (id, project_id, task_id, asked_by_agent_id, question, status, answered_at, created_at, updated_at) VALUES ('qa', 'p1', 't1', 'a1', 'A or B?', 'answered', '{}', '{}', '{}')", iso_ms(now - 4000), iso_ms(now - 4500), iso_ms(now - 4000)),
        format!("INSERT INTO questions (id, project_id, task_id, subtask_id, asked_by_agent_id, question, status, created_at, updated_at) VALUES ('qo', 'p1', 't1', 'plan', 'a1', 'C?', 'open', '{}', '{}')", iso_ms(now - 3000), iso_ms(now - 3000)),
        format!("INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) VALUES ('qu', 'p1', 't1', 'From the UI', 'open', '{}', '{}')", iso_ms(now - 2000), iso_ms(now - 2000)),
        format!("INSERT INTO questions (id, project_id, task_id, asked_by_agent_id, question, status, created_at, updated_at) VALUES ('qg', 'p1', 'gone', 'a1', 'Trashed task?', 'open', '{}', '{}')", iso_ms(now - 1500), iso_ms(now - 1500)),
    ] {
        f.sql(&sql).await;
    }
    act(&f, "r1", Some("t1"), Some("a1"), "task.created", "{}").await;
    act(&f, "r2", Some("gone"), Some("a1"), "task.created", "{}").await;
    let tl = f
        .svc
        .get("p1", &window(now + 1000), Some(now))
        .await
        .unwrap();
    let lane = tl
        .lanes
        .iter()
        .find(|l| l.agent_id.as_deref() == Some("a1"))
        .unwrap();
    assert_eq!(
        lane.sessions[0].effort,
        Some(Some(TimelineSessionEffort {
            steps: 1,
            seconds: 40,
            input_tokens: 0,
            output_tokens: 40,
            cache_read_tokens: 0,
            model: Some("opus".into()),
        }))
    );
    let segs: Vec<_> = lane.sessions[0]
        .segments
        .as_ref()
        .unwrap()
        .iter()
        .map(|s| s.task_id.as_deref())
        .collect();
    assert_eq!(segs, [Some("t1"), Some("gone")]);
    let waiting: Vec<_> = lane
        .waiting
        .as_ref()
        .unwrap()
        .iter()
        .map(|w| {
            (
                w.question_id.as_str(),
                w.subtask_id.as_deref(),
                w.end.is_none(),
            )
        })
        .collect();
    assert_eq!(waiting, [("qa", None, false), ("qo", Some("plan"), true)]);
    assert_eq!(lane.waiting_on_human, Some(true));
}

// Ported from timeline.test.ts "timeline service truncates to the newest TIMELINE_MAX_ROWS rows"
#[tokio::test]
async fn truncates_to_the_newest_max_rows() {
    let f = fx().await;
    f.sql("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'big', 't', 't')")
        .await;
    let now = now_ms();
    let base = now - 60 * MIN;
    let n = TIMELINE_MAX_ROWS as i64 + 5;
    let mut tx = f.ctx.db.pool().begin().await.unwrap();
    for i in 0..n {
        awm_db::sqlx::query(
            "INSERT INTO activity (id, project_id, agent_id, agent_name, type, payload, created_at) VALUES (?, 'p1', 'a1', 'alice', 'note.added', '{}', ?)",
        )
        .bind(format!("r{i}"))
        .bind(iso_ms(base + i * 100))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    // The newest row is a project.created row (UI lane), so alice keeps MAX_ROWS - 1 of hers.
    awm_db::sqlx::query(
        "INSERT INTO activity (id, project_id, type, payload, created_at) VALUES ('pc', 'p1', 'project.created', '{}', ?)",
    )
    .bind(iso_ms(base + n * 100))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let w = window(now);
    let tl = f.svc.get("p1", &w, Some(now)).await.unwrap();
    assert!(tl.truncated);
    let total: u64 = tl.lanes.iter().map(|l| l.event_count).sum();
    assert_eq!(total, TIMELINE_MAX_ROWS as u64);
    let lane = tl
        .lanes
        .iter()
        .find(|l| l.agent_id.as_deref() == Some("a1"))
        .unwrap();
    // n + 1 rows exist, MAX_ROWS are kept: the oldest 6 are cut.
    assert_eq!(lane.sessions[0].start, iso_ms(base + 6 * 100));

    let small = f
        .svc
        .get(
            "p1",
            &TimelineWindow {
                from: iso_ms(base + (n - 10) * 100),
                ..w
            },
            Some(now),
        )
        .await
        .unwrap();
    assert!(!small.truncated);
    let lane = small
        .lanes
        .iter()
        .find(|l| l.agent_id.as_deref() == Some("a1"))
        .unwrap();
    assert_eq!(lane.event_count, 10);
}

// Ported from timeline.test.ts "timeline service does not write activity or emit events"
#[tokio::test]
async fn does_not_write_activity() {
    let f = fx().await;
    seed(&f).await;
    act(&f, "r1", None, Some("a1"), "agent.registered", "{}").await;
    let before = f.activity_count().await;
    f.svc.get("p1", &window(now_ms()), None).await.unwrap();
    assert_eq!(f.activity_count().await, before);
}
