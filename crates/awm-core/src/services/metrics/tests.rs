//! Ported from `metrics.test.ts` (pure `compute_metrics` / `compute_effort` cases and the service cases over raw rows).
//! Not ported here: `resolveMetricsWindow` (a `packages/shared` helper, not in `awm-shared` yet) and "services: created
//! payloads carry status" (it tests the tasks / subtasks services, whose own tests cover the payloads).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::EffortInput;
use awm_shared::model_c::SESSION_GAP_MS;
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::sync::{Arc, Mutex};

const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;

fn t0() -> i64 {
    parse_ms("2026-01-01T00:00:00.000Z")
}
fn at(min: i64) -> String {
    iso_ms(t0() + min * MIN)
}

type Who = (Option<&'static str>, Option<&'static str>);
const A: Who = (Some("a1"), Some("alice"));
const B: Who = (Some("b1"), Some("bob"));
const UI: Who = (None, None);

fn row(
    min: i64,
    ty: ActivityType,
    who: Who,
    task: Option<&str>,
    sub: Option<&str>,
    payload: Value,
) -> MetricsRow {
    MetricsRow {
        activity_type: ty,
        task_id: task.map(str::to_string),
        subtask_id: sub.map(str::to_string),
        agent_id: who.0.map(str::to_string),
        agent_name: who.1.map(str::to_string),
        payload: payload.as_object().cloned().unwrap_or_default(),
        created_at: at(min),
    }
}
fn plain(min: i64, ty: ActivityType, who: Who) -> MetricsRow {
    row(min, ty, who, None, None, json!({}))
}
fn created(min: i64, task: &str, who: Who, status: Option<&str>) -> MetricsRow {
    let mut p = json!({"title": task, "subtaskCount": 0});
    if let Some(s) = status {
        p["status"] = json!(s);
    }
    row(min, ActivityType::TaskCreated, who, Some(task), None, p)
}
fn moved(min: i64, task: &str, from: &str, to: &str, who: Who) -> MetricsRow {
    row(
        min,
        ActivityType::TaskStatusChanged,
        who,
        Some(task),
        None,
        json!({"from": from, "to": to}),
    )
}
fn sub_created(min: i64, task: &str, sub: &str, who: Who, status: Option<&str>) -> MetricsRow {
    let mut p = json!({"title": sub});
    if let Some(s) = status {
        p["status"] = json!(s);
    }
    row(
        min,
        ActivityType::SubtaskCreated,
        who,
        Some(task),
        Some(sub),
        p,
    )
}
fn sub_moved(min: i64, task: &str, sub: &str, from: &str, to: &str, who: Who) -> MetricsRow {
    row(
        min,
        ActivityType::SubtaskStatusChanged,
        who,
        Some(task),
        Some(sub),
        json!({"from": from, "to": to}),
    )
}

fn task(id: &str, status: Status, created_min: i64, archived_at: Option<String>) -> MetricsTask {
    MetricsTask {
        archived_at,
        ..MetricsTask::new(id, status, &at(created_min))
    }
}
fn todo_task(id: &str, status: Status) -> MetricsTask {
    task(id, status, 0, None)
}

fn input() -> MetricsInput {
    MetricsInput {
        project_id: "p1".into(),
        rows: vec![],
        tasks: vec![],
        subtasks: vec![],
        agents: vec![],
        from: at(0),
        to: at(24 * 60),
        now: t0() + 24 * HOUR,
        include_subtasks: false,
        include_archived: false,
        weeks: None,
    }
}

fn compute(i: &MetricsInput) -> ProjectMetrics {
    compute_metrics(i, &EffectivePrices::default())
}

fn sm(todo: i64, ip: i64, review: i64, blocked: i64, done: i64) -> StatusMs {
    StatusMs {
        todo: (todo * MIN) as u64,
        in_progress: (ip * MIN) as u64,
        in_review: (review * MIN) as u64,
        blocked: (blocked * MIN) as u64,
        done: (done * MIN) as u64,
    }
}

fn agent(id: &str, name: &str, last_seen_min: i64) -> MetricsAgent {
    MetricsAgent {
        id: id.into(),
        name: name.into(),
        last_seen_at: at(last_seen_min),
    }
}

// --- computeMetrics: time in status

// Ported from metrics.test.ts "metrics: time in status sums through todo/in_progress/blocked/done"
#[test]
fn time_in_status_sums_through_todo_in_progress_blocked_done() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            moved(10, "t1", "todo", "in_progress", A),
            moved(40, "t1", "in_progress", "blocked", A),
            moved(55, "t1", "blocked", "in_progress", A),
            moved(70, "t1", "in_progress", "done", A),
        ],
        tasks: vec![todo_task("t1", Status::Done)],
        now: t0() + 100 * MIN,
        to: at(100),
        ..input()
    });
    assert_eq!(m.tasks.len(), 1);
    assert_eq!(m.tasks[0].status_ms, sm(10, 45, 0, 15, 30));
    assert_eq!(m.totals.status_ms, m.tasks[0].status_ms);
}

// Ported from metrics.test.ts "metrics: open interval uses current status and runs to now"
#[test]
fn open_interval_uses_current_status_and_runs_to_now() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            moved(10, "t1", "todo", "in_progress", A),
        ],
        tasks: vec![todo_task("t1", Status::Blocked)],
        now: t0() + 60 * MIN,
        ..input()
    });
    assert_eq!(m.tasks[0].status_ms, sm(10, 0, 0, 50, 0));
    assert_eq!(m.tasks[0].status, Status::Blocked);
}

// Ported from metrics.test.ts "metrics: window clips intervals at from/to"
#[test]
fn window_clips_intervals_at_from_and_to() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            moved(60, "t1", "todo", "in_progress", A),
            moved(180, "t1", "in_progress", "done", A),
        ],
        tasks: vec![todo_task("t1", Status::Done)],
        from: at(30),
        to: at(120),
        now: t0() + 1000 * MIN,
        ..input()
    });
    assert_eq!(m.tasks[0].status_ms, sm(30, 60, 0, 0, 0));
    // Completed after the window: no credit in it.
    assert_eq!(m.totals.tasks_completed, 0);
}

// Ported from metrics.test.ts "omits tasks with no time in the window, keeps those that changed in it"
#[test]
fn omits_tasks_with_no_time_in_the_window() {
    let m = compute(&MetricsInput {
        rows: vec![created(0, "old", A, None), created(2000, "later", A, None)],
        tasks: vec![
            todo_task("old", Status::Todo),
            task("later", Status::Todo, 2000, None),
        ],
        from: at(0),
        to: at(60),
        now: t0() + 3000 * MIN,
        ..input()
    });
    assert_eq!(
        m.tasks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        ["old"]
    );
}

// Ported from metrics.test.ts "metrics: task created with non-todo status (payload.status) starts there"
#[test]
fn task_created_with_non_todo_status_starts_there() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "withStatus", A, Some("blocked")),
            created(0, "legacy", A, None),
        ],
        tasks: vec![
            todo_task("withStatus", Status::Blocked),
            todo_task("legacy", Status::Blocked),
        ],
        now: t0() + 60 * MIN,
        to: at(60),
        ..input()
    });
    let by = |id: &str| {
        m.tasks
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .status_ms
            .clone()
    };
    assert_eq!(
        (by("withStatus").blocked, by("withStatus").todo),
        ((60 * MIN) as u64, 0)
    );
    // Legacy row without payload.status: assumed todo, then healed by the current status on the open interval.
    assert_eq!(
        (by("legacy").blocked, by("legacy").todo),
        ((60 * MIN) as u64, 0)
    );
    let healed = compute(&MetricsInput {
        rows: vec![
            created(0, "legacy", A, None),
            moved(20, "legacy", "blocked", "in_progress", A),
        ],
        tasks: vec![todo_task("legacy", Status::InProgress)],
        now: t0() + 60 * MIN,
        to: at(60),
        ..input()
    });
    assert_eq!(healed.tasks[0].status_ms.todo, (20 * MIN) as u64);
    assert_eq!(healed.tasks[0].status_ms.in_progress, (40 * MIN) as u64);
}

// Ported from metrics.test.ts "treats claim / release rows as transitions (duplicates with status_changed are harmless)"
#[test]
fn claim_and_release_rows_are_transitions() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            row(
                10,
                ActivityType::TaskClaimed,
                A,
                Some("t1"),
                None,
                json!({"previousAgentId": null, "stale": false}),
            ),
            moved(10, "t1", "todo", "in_progress", A),
            row(
                30,
                ActivityType::TaskReleased,
                A,
                Some("t1"),
                None,
                json!({"statusFrom": "in_progress", "statusTo": "todo"}),
            ),
        ],
        tasks: vec![todo_task("t1", Status::Todo)],
        now: t0() + 60 * MIN,
        to: at(60),
        ..input()
    });
    assert_eq!(m.tasks[0].status_ms, sm(40, 20, 0, 0, 0));
}

// Ported from metrics.test.ts "starts pre-activity tasks at tasks.createdAt"
#[test]
fn starts_pre_activity_tasks_at_created_at() {
    let m = compute(&MetricsInput {
        tasks: vec![task("t1", Status::InProgress, 30, None)],
        now: t0() + 90 * MIN,
        to: at(90),
        ..input()
    });
    assert_eq!(m.tasks[0].status_ms.in_progress, (60 * MIN) as u64);
    assert_eq!(m.tasks[0].status_ms.todo, 0);
}

// Ported from metrics.test.ts "metrics: task delete closes task and cascaded subtasks"
#[test]
fn task_delete_closes_task_and_cascaded_subtasks() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            sub_created(0, "t1", "s1", A, None),
            moved(10, "t1", "todo", "in_progress", A),
            sub_moved(10, "t1", "s1", "todo", "in_progress", A),
            row(
                40,
                ActivityType::TaskDeleted,
                UI,
                Some("t1"),
                None,
                json!({"title": "t1"}),
            ),
        ],
        now: t0() + 100 * MIN,
        to: at(100),
        include_subtasks: true,
        ..input()
    });
    assert_eq!(m.tasks[0].id, "t1");
    assert!(m.tasks[0].deleted);
    assert_eq!(m.tasks[0].status, Status::InProgress);
    assert_eq!(m.tasks[0].status_ms, sm(10, 30, 0, 0, 0));
    let subs = m.tasks[0].subtasks.as_ref().unwrap();
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].id, "s1");
    assert_eq!(subs[0].title, "s1");
    assert_eq!(subs[0].status, SubtaskStatus::InProgress);
    assert!(subs[0].deleted);
    assert_eq!(subs[0].status_ms, sm(10, 30, 0, 0, 0));
}

// Ported from metrics.test.ts "metrics: subtask detail only with includeSubtasks"
#[test]
fn subtask_detail_only_with_include_subtasks() {
    let sub = |id: &str, status, position| MetricsSubtask {
        id: id.into(),
        task_id: "t1".into(),
        title: id.into(),
        status,
        position,
        created_at: at(0),
        effort: None,
    };
    let base = MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            sub_created(0, "t1", "s2", A, Some("done")),
            sub_created(0, "t1", "s1", A, None),
        ],
        tasks: vec![todo_task("t1", Status::Todo)],
        subtasks: vec![sub("s1", Status::Todo, 1), sub("s2", Status::Done, 2)],
        to: at(60),
        now: t0() + 60 * MIN,
        ..input()
    };
    assert!(compute(&base).tasks[0].subtasks.is_none());
    let m = compute(&MetricsInput {
        include_subtasks: true,
        ..base
    });
    let subs = m.tasks[0].subtasks.as_ref().unwrap();
    assert_eq!(
        subs.iter()
            .map(|s| (s.id.as_str(), s.status))
            .collect::<Vec<_>>(),
        [("s1", SubtaskStatus::Todo), ("s2", SubtaskStatus::Done)]
    );
    assert_eq!(subs[1].status_ms.done, (60 * MIN) as u64);
}

// Ported from metrics.test.ts "excludes archived tasks from the list unless includeArchived, totals keep them"
#[test]
fn archived_tasks_are_listed_only_with_include_archived() {
    let base = MetricsInput {
        rows: vec![
            created(0, "live", A, None),
            created(0, "arch", A, Some("done")),
        ],
        tasks: vec![
            todo_task("live", Status::Todo),
            task("arch", Status::Done, 0, Some(at(30))),
        ],
        to: at(60),
        now: t0() + 60 * MIN,
        ..input()
    };
    let m = compute(&base);
    assert_eq!(
        m.tasks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        ["live"]
    );
    assert_eq!(m.totals.status_ms.todo, (60 * MIN) as u64);
    assert_eq!(m.totals.status_ms.done, (60 * MIN) as u64);
    assert_eq!(m.totals.task_count, 2);
    let all = compute(&MetricsInput {
        include_archived: true,
        ..base
    });
    assert!(all.tasks.iter().find(|t| t.id == "arch").unwrap().archived);
}

// Ported from metrics.test.ts "caps tasks[] at 200, most recent activity first"
#[test]
fn caps_tasks_at_200_most_recent_activity_first() {
    let (mut rows, mut tasks) = (vec![], vec![]);
    for i in 0..205 {
        let id = format!("t{i:03}");
        rows.push(created(i, &id, A, None));
        tasks.push(task(&id, Status::Todo, i, None));
    }
    let m = compute(&MetricsInput {
        rows,
        tasks,
        to: at(300),
        now: t0() + 300 * MIN,
        ..input()
    });
    assert_eq!(m.tasks.len(), 200);
    assert_eq!(m.tasks[0].id, "t204");
    assert_eq!(m.totals.task_count, 205);
}

// --- computeMetrics: agents

// Ported from metrics.test.ts "metrics: sessions split on SESSION_GAP_MS and on re-register"
#[test]
fn sessions_split_on_the_gap_and_on_re_register() {
    let gap = SESSION_GAP_MS as i64 / MIN;
    let note = |min| row(min, ActivityType::NoteAdded, A, Some("t1"), None, json!({}));
    let m = compute(&MetricsInput {
        rows: vec![
            plain(0, ActivityType::AgentRegistered, A),
            note(10),
            note(20), // session 1: 0..20
            note(20 + gap + 1),
            note(20 + gap + 6), // session 2: 5 min
            plain(20 + gap + 10, ActivityType::AgentRegistered, A),
            note(20 + gap + 12), // session 3: 2 min
        ],
        agents: vec![agent("a1", "alice", 20 + gap + 12)],
        ..input()
    });
    assert_eq!(
        m.agents,
        vec![AgentMetrics {
            agent_id: Some("a1".into()),
            name: "alice".into(),
            sessions: 3,
            total_session_ms: (27 * MIN) as u64,
            longest_session_ms: (20 * MIN) as u64,
            tasks_completed: 0,
            subtasks_completed: 0,
            last_active_at: Some(at(20 + gap + 12)),
        }]
    );
}

// Ported from metrics.test.ts "metrics: latest session extended by agent.lastSeenAt"
#[test]
fn latest_session_extended_by_last_seen_at() {
    let gap_min = SESSION_GAP_MS as i64 / MIN;
    let rows = vec![
        plain(0, ActivityType::AgentRegistered, A),
        plain(10, ActivityType::NoteAdded, A),
    ];
    let within = compute(&MetricsInput {
        rows: rows.clone(),
        agents: vec![agent("a1", "alice", 10 + gap_min)],
        ..input()
    });
    assert_eq!(
        within.agents[0].total_session_ms,
        (10 * MIN) as u64 + SESSION_GAP_MS
    );
    let beyond = compute(&MetricsInput {
        rows,
        agents: vec![agent("a1", "alice", 11 + gap_min)],
        ..input()
    });
    assert_eq!(beyond.agents[0].total_session_ms, (10 * MIN) as u64);
    assert_eq!(beyond.agents[0].last_active_at, Some(at(11 + gap_min)));
}

// Ported from metrics.test.ts "agent.stale ends the session at the payload lastSeenAt; sweep rows are not activity"
#[test]
fn agent_stale_ends_the_session_and_sweep_rows_are_not_activity() {
    let m = compute(&MetricsInput {
        rows: vec![
            plain(0, ActivityType::AgentRegistered, A),
            plain(5, ActivityType::NoteAdded, A),
            row(
                25,
                ActivityType::AgentStale,
                A,
                None,
                None,
                json!({"name": "alice", "lastSeenAt": at(8), "orphanedTaskCount": 1}),
            ),
            row(
                25,
                ActivityType::TaskOrphaned,
                A,
                Some("t1"),
                None,
                json!({}),
            ),
            plain(40, ActivityType::AgentResumed, A),
            plain(45, ActivityType::NoteAdded, A),
        ],
        agents: vec![agent("a1", "alice", 45)],
        ..input()
    });
    let a = &m.agents[0];
    assert_eq!(a.sessions, 2);
    assert_eq!(a.total_session_ms, (8 * MIN + 5 * MIN) as u64);
    assert_eq!(a.longest_session_ms, (8 * MIN) as u64);
}

// Ported from metrics.test.ts "metrics: completion counts only latest done transition of currently-done tasks"
#[test]
fn completion_counts_only_the_latest_done_of_currently_done_tasks() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "redone", A, None),
            moved(10, "redone", "todo", "in_progress", A),
            moved(20, "redone", "in_progress", "done", A),
            moved(30, "redone", "done", "in_progress", B),
            moved(40, "redone", "in_progress", "done", B),
            created(0, "reopened", A, None),
            moved(10, "reopened", "todo", "done", A),
            moved(20, "reopened", "done", "todo", A),
            created(0, "sub-parent", A, None),
            sub_created(0, "sub-parent", "s1", A, None),
            sub_moved(15, "sub-parent", "s1", "todo", "done", B),
        ],
        tasks: vec![
            todo_task("redone", Status::Done),
            todo_task("reopened", Status::Todo),
            todo_task("sub-parent", Status::InProgress),
        ],
        subtasks: vec![MetricsSubtask {
            id: "s1".into(),
            task_id: "sub-parent".into(),
            title: "s1".into(),
            status: Status::Done,
            position: 1,
            created_at: at(0),
            effort: None,
        }],
        ..input()
    });
    assert_eq!(
        (m.totals.tasks_completed, m.totals.subtasks_completed),
        (1, 1)
    );
    let by = |n: &str| m.agents.iter().find(|a| a.name == n).unwrap();
    assert_eq!(
        (by("bob").tasks_completed, by("bob").subtasks_completed),
        (1, 1)
    );
    assert_eq!(
        (by("alice").tasks_completed, by("alice").subtasks_completed),
        (0, 0)
    );
}

// Ported from metrics.test.ts "review gate: an approved task is credited to the agent who moved it to in_review ..."
#[test]
fn review_gate_credits_the_agent_who_submitted_the_latest_review() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "gated", A, None),
            moved(10, "gated", "todo", "in_review", A),
            moved(20, "gated", "in_review", "in_progress", UI), // sent back
            moved(30, "gated", "in_progress", "in_review", B),
            moved(40, "gated", "in_review", "done", UI), // the human approves
            created(0, "direct", A, None),
            moved(10, "direct", "todo", "in_review", A),
            moved(20, "direct", "in_review", "todo", UI),
            moved(30, "direct", "todo", "done", UI), // done without passing review: the human's
        ],
        tasks: vec![
            todo_task("gated", Status::Done),
            todo_task("direct", Status::Done),
        ],
        ..input()
    });
    assert_eq!(m.totals.tasks_completed, 2);
    let by = |n: &str| m.agents.iter().find(|a| a.name == n).unwrap();
    assert_eq!(by("bob").tasks_completed, 1);
    assert_eq!(by("alice").tasks_completed, 0);
    assert_eq!(by(METRICS_UI_AGENT_NAME).tasks_completed, 1);
}

// Ported from metrics.test.ts "counts completions of deleted tasks for the agent"
#[test]
fn counts_completions_of_deleted_tasks_for_the_agent() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            moved(10, "t1", "todo", "done", A),
            row(
                20,
                ActivityType::TaskDeleted,
                UI,
                Some("t1"),
                None,
                json!({"title": "t1"}),
            ),
        ],
        ..input()
    });
    assert_eq!(
        m.agents
            .iter()
            .find(|a| a.agent_id.as_deref() == Some("a1"))
            .unwrap()
            .tasks_completed,
        1
    );
    assert!(m.tasks[0].deleted);
    assert_eq!(m.tasks[0].status, Status::Done);
}

// Ported from metrics.test.ts "metrics: UI actor grouped as null agent"
#[test]
fn ui_actor_is_grouped_as_the_null_agent() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", UI, None),
            moved(5, "t1", "todo", "done", UI),
        ],
        tasks: vec![todo_task("t1", Status::Done)],
        ..input()
    });
    assert_eq!(m.agents.len(), 1);
    let a = &m.agents[0];
    assert_eq!(a.agent_id, None);
    assert_eq!(a.name, METRICS_UI_AGENT_NAME);
    assert_eq!(a.sessions, 1);
    assert_eq!(a.total_session_ms, (5 * MIN) as u64);
    assert_eq!(a.tasks_completed, 1);
}

// Ported from metrics.test.ts "ignores auto-archive sweep rows for the UI pseudo agent"
#[test]
fn ignores_auto_archive_sweep_rows_for_the_ui_pseudo_agent() {
    let m = compute(&MetricsInput {
        rows: vec![row(
            5,
            ActivityType::TaskArchived,
            UI,
            Some("t1"),
            None,
            json!({"auto": true}),
        )],
        ..input()
    });
    assert!(m.agents.is_empty());
}

// --- computeMetrics: throughput and byAgent

const D: i64 = 24 * 60; // minutes per day; T0 is Thursday 2026-01-01, the next ISO week starts Monday 2026-01-05

fn open_for(mut t: MetricsTask, agent: &str) -> MetricsTask {
    t.assigned_agent_id = Some(agent.into());
    t
}

// Ported from metrics.test.ts "buckets created / completed per UTC ISO week, independent of the window; deleted
// excluded, archived included"
#[test]
fn throughput_buckets_per_iso_week_independent_of_the_window() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "t1", A, None),
            moved(5 * D, "t1", "todo", "done", A),
            // Reopened, then done again: counted once, at the latest done, credited to its last finisher.
            created(0, "t2", A, None),
            moved(D, "t2", "todo", "done", A),
            moved(2 * D, "t2", "done", "todo", A),
            moved(5 * D + 60, "t2", "todo", "done", B),
            created(4 * D, "t3", A, None),
            // Deleted: neither created nor completed.
            created(D, "t4", A, None),
            moved(D + 10, "t4", "todo", "done", A),
            row(
                3 * D,
                ActivityType::TaskDeleted,
                UI,
                Some("t4"),
                None,
                json!({"title": "t4"}),
            ),
            // Archived: still counted.
            created(D, "t5", UI, None),
            moved(2 * D, "t5", "todo", "done", UI),
        ],
        tasks: vec![
            todo_task("t1", Status::Done),
            todo_task("t2", Status::Done),
            open_for(task("t3", Status::Todo, 4 * D, None), "a1"),
            task("t5", Status::Done, D, Some(at(3 * D))),
            open_for(task("t6", Status::InProgress, -30 * D, None), "b1"), // created before the span
            open_for(task("t7", Status::Todo, 0, Some(at(D))), "a1"),      // archived: not open
            todo_task("t8", Status::Blocked),                              // unassigned: no row
        ],
        agents: vec![agent("a1", "Alice", 0)],
        // A window that contains none of it: throughput ignores from/to.
        from: at(-60 * D),
        to: at(-59 * D),
        now: t0() + 6 * D * MIN,
        weeks: Some(2),
        ..input()
    });
    assert_eq!(m.totals.tasks_completed, 0);
    assert_eq!(m.throughput.weeks, 2);
    let b: Vec<_> = m
        .throughput
        .buckets
        .iter()
        .map(|b| (b.week_start.as_str(), b.created, b.completed, b.partial))
        .collect();
    assert_eq!(b, [("2025-12-29", 5, 1, false), ("2026-01-05", 1, 2, true)]);
    let by: Vec<_> = m
        .by_agent
        .iter()
        .map(|r| (r.agent_id.as_deref(), r.name.as_str(), r.open, r.done))
        .collect();
    assert_eq!(
        by,
        [
            (Some("a1"), "Alice", 1, 1),
            (Some("b1"), "bob", 1, 1),
            (None, METRICS_UI_AGENT_NAME, 0, 1),
        ]
    );
}

// Ported from metrics.test.ts "byAgent: done only inside the span, review-gate credit, sorted by done then open then name"
#[test]
fn by_agent_done_inside_the_span_review_credit_and_sort() {
    let m = compute(&MetricsInput {
        rows: vec![
            created(0, "old", A, None),
            moved(D, "old", "todo", "done", UI), // before the 1-week span
            created(0, "gated", A, None),
            moved(4 * D, "gated", "todo", "in_review", B),
            moved(5 * D, "gated", "in_review", "done", UI), // approval credits bob
        ],
        tasks: vec![
            todo_task("old", Status::Done),
            todo_task("gated", Status::Done),
            open_for(todo_task("a", Status::Todo), "a1"),
            open_for(todo_task("b", Status::Todo), "a1"),
            open_for(todo_task("c", Status::Todo), "z1"),
        ],
        agents: vec![agent("a1", "alice", 0), agent("z1", "zed", 0)],
        now: t0() + 6 * D * MIN,
        to: at(6 * D),
        weeks: Some(1),
        ..input()
    });
    let b = &m.throughput.buckets;
    assert_eq!(b.len(), 1);
    assert_eq!(
        (
            b[0].week_start.as_str(),
            b[0].created,
            b[0].completed,
            b[0].partial
        ),
        ("2026-01-05", 0, 1, true)
    );
    let by: Vec<_> = m
        .by_agent
        .iter()
        .map(|r| (r.agent_id.as_deref(), r.name.as_str(), r.open, r.done))
        .collect();
    assert_eq!(
        by,
        [
            (Some("b1"), "bob", 0, 1),
            (Some("a1"), "alice", 2, 0),
            (Some("z1"), "zed", 1, 0)
        ]
    );
}

// Ported from metrics.test.ts "defaults to METRICS_THROUGHPUT_WEEKS_DEFAULT zero-filled buckets"
#[test]
fn throughput_defaults_to_the_default_week_count() {
    let m = compute(&input());
    assert_eq!(m.throughput.weeks, METRICS_THROUGHPUT_WEEKS_DEFAULT);
    assert_eq!(
        m.throughput.buckets.len() as i64,
        METRICS_THROUGHPUT_WEEKS_DEFAULT
    );
    assert!(
        m.throughput
            .buckets
            .iter()
            .all(|b| b.created == 0 && b.completed == 0)
    );
    assert!(m.by_agent.is_empty());
}

// --- computeMetrics: cycle time

// Ported from metrics.test.ts "metrics: median cycle time"
#[test]
fn median_cycle_time() {
    assert_eq!(median(&[5, 1, 3]), 3);
    assert_eq!(median(&[4, 1, 3, 2]), 3); // (2 + 3) / 2 = 2.5 -> 3
    let mut rows = vec![];
    for (i, d) in [10, 20, 60].into_iter().enumerate() {
        let id = format!("t{i}");
        rows.push(created(0, &id, A, None));
        rows.push(moved(10, &id, "todo", "in_progress", A));
        rows.push(moved(10 + d, &id, "in_progress", "done", A));
    }
    rows.push(created(0, "direct", A, None));
    rows.push(moved(30, "direct", "todo", "done", A)); // never in progress: no cycle
    let mut tasks: Vec<_> = (0..3)
        .map(|i| todo_task(&format!("t{i}"), Status::Done))
        .collect();
    tasks.push(todo_task("direct", Status::Done));
    let m = compute(&MetricsInput {
        rows,
        tasks,
        ..input()
    });
    assert_eq!(
        m.totals.cycle_ms,
        DurationStats {
            count: 3,
            median_ms: Some((20 * MIN) as u64),
            avg_ms: Some((30 * MIN) as u64)
        }
    );
    assert_eq!(m.totals.tasks_completed, 4);
    assert_eq!(
        compute(&input()).totals.cycle_ms,
        DurationStats {
            count: 0,
            median_ms: None,
            avg_ms: None
        }
    );
}

// Ported from metrics.test.ts "resolveMetricsWindow" is a `packages/shared` helper: not ported here.

// --- computeMetrics: lead time and wip

// Ported from metrics.test.ts "leadMs = createdAt -> latest done of tasks completed in the window; wip = current
// non-archived in_progress"
#[test]
fn lead_time_and_wip() {
    let rows = vec![
        created(0, "a", A, None),
        moved(10, "a", "todo", "in_progress", A),
        moved(50, "a", "in_progress", "done", A),
        created(5, "b", A, None),
        moved(20, "b", "todo", "done", A),
    ];
    let tasks = vec![
        task("a", Status::Done, 0, None),
        task("b", Status::Done, 5, None),
        task("c", Status::InProgress, 0, None),
        task("d", Status::InProgress, 0, Some(at(30))),
        task("e", Status::Todo, 0, None),
    ];
    let m = compute(&MetricsInput {
        rows,
        tasks,
        ..input()
    });
    let half = (32.5 * MIN as f64) as u64;
    assert_eq!(
        m.totals.lead_ms,
        Some(DurationStats {
            count: 2,
            median_ms: Some(half),
            avg_ms: Some(half)
        })
    );
    assert_eq!(m.totals.wip, Some(1));
    let empty = compute(&input());
    assert_eq!(
        empty.totals.lead_ms,
        Some(DurationStats {
            count: 0,
            median_ms: None,
            avg_ms: None
        })
    );
    assert_eq!(empty.totals.wip, Some(0));
}

// --- computeEffort

fn eff(min: i64, seconds: i64, agent_id: Option<&str>, f: impl FnOnce(&mut EffortInput)) -> Effort {
    let mut input = EffortInput {
        seconds,
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        model: None,
    };
    f(&mut input);
    Effort {
        input,
        measured_at: at(min),
        agent_id: agent_id.map(str::to_string),
    }
}
fn no_tokens(_: &mut EffortInput) {}

fn sub_eff(id: &str, task_id: &str, title: &str, effort: Option<Effort>) -> MetricsSubtask {
    MetricsSubtask {
        id: id.into(),
        task_id: task_id.into(),
        title: title.into(),
        status: Status::Done,
        position: 1,
        created_at: at(0),
        effort,
    }
}

fn effort_of(subs: &[MetricsSubtask], from: i64, to: i64) -> MetricsEffort {
    compute_effort(
        subs,
        &[agent("a1", "alice", 0)],
        from,
        to,
        &[],
        &EffectivePrices::default(),
    )
}

// Ported from metrics.test.ts "groups steps by trimmed lower-cased title (latest original title), most total time
// first; agents by agentId"
#[test]
fn groups_steps_by_trimmed_title_and_agents_by_agent_id() {
    let m = effort_of(
        &[
            sub_eff(
                "s1",
                "t1",
                "Write tests",
                Some(eff(10, 60, Some("a1"), |e| {
                    e.input_tokens = Some(100);
                    e.output_tokens = Some(10);
                })),
            ),
            sub_eff(
                "s2",
                "t1",
                " write TESTS ",
                Some(eff(20, 120, Some("a1"), no_tokens)),
            ),
            sub_eff(
                "s3",
                "t1",
                "Review",
                Some(eff(30, 600, None, |e| e.input_tokens = Some(50))),
            ),
            sub_eff(
                "s4",
                "t1",
                "Ghost",
                Some(eff(40, 5, Some("gone"), no_tokens)),
            ),
            sub_eff("s5", "t1", "Unmeasured", None),
        ],
        t0(),
        t0() + 24 * HOUR,
    );
    let steps: Vec<_> = m
        .steps
        .iter()
        .map(|s| {
            (
                s.title.as_str(),
                s.count,
                s.total_seconds,
                s.avg_seconds,
                s.avg_input_tokens,
                s.avg_output_tokens,
                s.model.clone(),
            )
        })
        .collect();
    assert_eq!(
        steps,
        [
            ("Review", 1, 600, 600.0, Some(50.0), None, Some(None)),
            // Token averages cover only the entries with tokens.
            (
                "write TESTS",
                2,
                180,
                90.0,
                Some(100.0),
                Some(10.0),
                Some(None)
            ),
            ("Ghost", 1, 5, 5.0, None, None, Some(None)),
        ]
    );
    let agents: Vec<_> = m
        .agents
        .iter()
        .map(|a| {
            (
                a.agent_id.as_deref(),
                a.name.as_str(),
                a.count,
                a.total_seconds,
                a.avg_seconds,
                a.avg_input_tokens,
                a.avg_output_tokens,
                a.cost_usd,
            )
        })
        .collect();
    assert_eq!(
        agents,
        [
            (
                None,
                METRICS_UI_AGENT_NAME,
                1,
                600,
                600.0,
                Some(50.0),
                None,
                Some(None)
            ),
            (
                Some("a1"),
                "alice",
                2,
                180,
                90.0,
                Some(100.0),
                Some(10.0),
                Some(None)
            ),
            (Some("gone"), "gone", 1, 5, 5.0, None, None, Some(None)),
        ]
    );
}

// Ported from metrics.test.ts "step model: most used model of the group, ties go to the most recently measured, null
// without any"
#[test]
fn step_model_is_the_most_used_ties_to_the_latest() {
    let with = |m: &'static str| move |e: &mut EffortInput| e.model = Some(m.to_string());
    let m = effort_of(
        &[
            sub_eff(
                "s1",
                "t1",
                "Build",
                Some(eff(10, 10, Some("a1"), with("haiku"))),
            ),
            sub_eff(
                "s2",
                "t1",
                "build",
                Some(eff(11, 10, Some("a1"), with("opus"))),
            ),
            sub_eff(
                "s3",
                "t1",
                "BUILD",
                Some(eff(12, 10, Some("a1"), with("opus"))),
            ),
            sub_eff(
                "s4",
                "t1",
                "Tie",
                Some(eff(10, 10, Some("a1"), with("haiku"))),
            ),
            sub_eff(
                "s5",
                "t1",
                "tie",
                Some(eff(20, 10, Some("a1"), with("opus"))),
            ),
            sub_eff(
                "s6",
                "t1",
                "Plain",
                Some(eff(10, 10, Some("a1"), no_tokens)),
            ),
        ],
        t0(),
        t0() + HOUR,
    );
    let model = |t: &str| {
        m.steps
            .iter()
            .find(|x| x.title.to_lowercase() == t)
            .unwrap()
            .model
            .clone()
            .unwrap()
    };
    assert_eq!(model("build").as_deref(), Some("opus"));
    assert_eq!(model("tie").as_deref(), Some("opus"));
    assert_eq!(model("plain"), None);
}

// Ported from metrics.test.ts "groups models (token sums, most output first, unknown last)"
#[test]
fn groups_models_with_token_sums_most_output_first_unknown_last() {
    let m = effort_of(
        &[
            sub_eff(
                "s1",
                "t1",
                "a",
                Some(eff(10, 60, Some("a1"), |e| {
                    e.input_tokens = Some(100);
                    e.output_tokens = Some(10);
                    e.cache_read_tokens = Some(1000);
                    e.model = Some("claude-haiku-4-5".into());
                })),
            ),
            sub_eff(
                "s2",
                "t1",
                "b",
                Some(eff(11, 120, Some("a1"), |e| {
                    e.input_tokens = Some(200);
                    e.output_tokens = Some(500);
                    e.model = Some("claude-opus-4-1".into());
                })),
            ),
            sub_eff(
                "s3",
                "t1",
                "c",
                Some(eff(12, 30, Some("a1"), |e| {
                    e.input_tokens = Some(50);
                    e.output_tokens = Some(5);
                    e.cache_read_tokens = Some(10);
                    e.model = Some("claude-haiku-4-5".into());
                })),
            ),
            sub_eff(
                "s4",
                "t1",
                "d",
                Some(eff(13, 40, Some("a1"), |e| {
                    e.model = Some("claude-haiku-4-5".into())
                })),
            ),
            sub_eff(
                "s5",
                "t1",
                "e",
                Some(eff(14, 90, Some("a1"), |e| {
                    e.input_tokens = Some(1);
                    e.output_tokens = Some(9999);
                })),
            ),
        ],
        t0(),
        t0() + HOUR,
    );
    let got: Vec<_> = m
        .models
        .iter()
        .map(|x| {
            (
                x.model.as_deref(),
                x.count,
                x.total_seconds,
                x.avg_seconds,
                x.with_tokens,
                x.input_tokens,
                x.output_tokens,
                x.cache_read_tokens,
                x.cost_usd,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (
                Some("claude-opus-4-1"),
                1,
                120,
                120.0,
                1,
                200,
                500,
                0,
                Some(Some(0.0405))
            ),
            // Entries without tokens count for time only.
            (
                Some("claude-haiku-4-5"),
                3,
                130,
                43.0,
                2,
                150,
                15,
                1010,
                Some(Some(0.0003))
            ),
            (None, 1, 90, 90.0, 1, 1, 9999, 0, Some(None)),
        ]
    );
}

// Ported from metrics.test.ts "counts only effort measured inside the window; caps the steps"
#[test]
fn counts_only_effort_measured_inside_the_window_and_caps_the_steps() {
    let inside = effort_of(
        &[
            sub_eff("s1", "t1", "a", Some(eff(10, 1, Some("a1"), no_tokens))),
            sub_eff("s2", "t1", "b", Some(eff(120, 1, Some("a1"), no_tokens))),
        ],
        t0(),
        t0() + 60 * MIN,
    );
    assert_eq!(
        inside
            .steps
            .iter()
            .map(|s| s.title.as_str())
            .collect::<Vec<_>>(),
        ["a"]
    );
    assert_eq!(inside.agents.len(), 1);
    let many: Vec<_> = (0..METRICS_EFFORT_STEPS_MAX + 5)
        .map(|i| {
            sub_eff(
                &format!("s{i}"),
                "t1",
                &format!("step {i}"),
                Some(eff(1, i as i64 + 1, Some("a1"), no_tokens)),
            )
        })
        .collect();
    let capped = effort_of(&many, t0(), t0() + HOUR);
    assert_eq!(capped.steps.len(), METRICS_EFFORT_STEPS_MAX);
    assert_eq!(
        capped.steps[0].total_seconds,
        METRICS_EFFORT_STEPS_MAX as u64 + 5
    );
}

// Ported from metrics.test.ts "computeMetrics without effort gives empty lists"
#[test]
fn compute_metrics_without_effort_gives_empty_lists() {
    let e = compute(&input()).effort;
    assert!(e.steps.is_empty() && e.agents.is_empty() && e.models.is_empty());
    let c = e.cost.unwrap();
    assert_eq!(
        (c.total_usd, c.priced_entries, c.unpriced_entries),
        (0.0, 0, 0)
    );
    assert!(c.tasks.is_empty());
    assert_eq!(c.source, CostSource::Default);
}

fn cost_fixture() -> (Vec<MetricsSubtask>, Vec<MetricsAgent>, Vec<MetricsTask>) {
    let ceff = |agent: Option<&str>, f: Box<dyn FnOnce(&mut EffortInput)>| Effort {
        measured_at: iso_ms(t0() + MIN),
        ..eff(0, 10, agent, f)
    };
    let tasks = vec![
        MetricsTask {
            title: "One".into(),
            task_key: Some("AWM-1".into()),
            budget_usd: Some(5.0),
            ..MetricsTask::new("t1", Status::Done, &iso_ms(t0()))
        },
        MetricsTask {
            title: "Two".into(),
            ..MetricsTask::new("t2", Status::Done, &iso_ms(t0()))
        },
    ];
    // sonnet-5: 2 / 10 / 0.2 per 1M; haiku-4-5: 1 / 5 / 0.1 per 1M
    let subs = vec![
        sub_eff(
            "s1",
            "t1",
            "s1",
            Some(ceff(
                Some("a1"),
                Box::new(|e| {
                    e.input_tokens = Some(1_000_000);
                    e.output_tokens = Some(100_000);
                    e.cache_read_tokens = Some(1_000_000);
                    e.model = Some("claude-sonnet-5".into());
                }),
            )),
        ), // 2 + 1 + 0.2 = 3.2
        sub_eff(
            "s2",
            "t2",
            "s2",
            Some(ceff(
                None,
                Box::new(|e| {
                    e.input_tokens = Some(1_000_000);
                    e.model = Some("claude-haiku-4-5[1m]".into());
                }),
            )),
        ), // 1
        sub_eff(
            "s3",
            "t2",
            "s3",
            Some(ceff(
                Some("a1"),
                Box::new(|e| {
                    e.input_tokens = Some(500);
                    e.model = Some("mystery-model".into());
                }),
            )),
        ), // unpriced
        sub_eff(
            "s4",
            "t2",
            "s4",
            Some(ceff(Some("a1"), Box::new(|e| e.input_tokens = Some(500)))),
        ), // unknown model: unpriced
        sub_eff(
            "s5",
            "t2",
            "s5",
            Some(ceff(
                Some("a1"),
                Box::new(|e| e.model = Some("claude-sonnet-5".into())),
            )),
        ), // no tokens: not counted
    ];
    (subs, vec![agent("a1", "alice", 0)], tasks)
}

// Ported from metrics.test.ts "prices entries per model, agent and task; counts unpriced ones"
#[test]
fn prices_entries_per_model_agent_and_task_and_counts_unpriced_ones() {
    let (subs, agents, tasks) = cost_fixture();
    let m = compute_effort(
        &subs,
        &agents,
        t0(),
        t0() + HOUR,
        &tasks,
        &EffectivePrices::default(),
    );
    let c = m.cost.unwrap();
    assert_eq!(c.total_usd, 4.2);
    assert_eq!((c.priced_entries, c.unpriced_entries), (2, 2));
    assert_eq!(c.source, CostSource::Default);
    let tasks: Vec<_> = c
        .tasks
        .iter()
        .map(|t| {
            (
                t.task_id.as_str(),
                t.task_key.as_deref(),
                t.title.as_str(),
                t.cost_usd,
                t.budget_usd,
            )
        })
        .collect();
    assert_eq!(
        tasks,
        [
            ("t1", Some("AWM-1"), "One", 3.2, Some(Some(5.0))),
            ("t2", None, "Two", 1.0, Some(None)),
        ]
    );
    let by_model: std::collections::BTreeMap<String, Option<f64>> = m
        .models
        .iter()
        .map(|x| (format!("{:?}", x.model), x.cost_usd.unwrap()))
        .collect();
    assert_eq!(
        by_model,
        [
            ("Some(\"claude-sonnet-5\")".to_string(), Some(3.2)),
            ("Some(\"claude-haiku-4-5[1m]\")".to_string(), Some(1.0)),
            ("Some(\"mystery-model\")".to_string(), None),
            ("None".to_string(), None),
        ]
        .into_iter()
        .collect()
    );
    let by_agent: std::collections::BTreeMap<&str, Option<f64>> = m
        .agents
        .iter()
        .map(|x| (x.name.as_str(), x.cost_usd.unwrap()))
        .collect();
    assert_eq!(
        by_agent,
        [("alice", Some(3.2)), (METRICS_UI_AGENT_NAME, Some(1.0))]
            .into_iter()
            .collect()
    );
    let sonnet = c
        .prices
        .iter()
        .find(|p| p.model == "claude-sonnet-5")
        .unwrap();
    assert_eq!(
        (sonnet.input, sonnet.output, sonnet.cache_read),
        (2.0, 10.0, 0.2)
    );
    let names: Vec<_> = c.prices.iter().map(|p| p.model.clone()).collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(names, sorted);
}

// Ported from metrics.test.ts "uses an injected price table and keeps only the top 10 tasks"
#[test]
fn uses_an_injected_price_table_and_keeps_only_the_top_10_tasks() {
    let many: Vec<_> = (0..12)
        .map(|i| {
            sub_eff(
                &format!("x{i}"),
                &format!("task{i}"),
                &format!("x{i}"),
                Some(Effort {
                    measured_at: iso_ms(t0() + MIN),
                    ..eff(0, 10, Some("a1"), |e| {
                        e.input_tokens = Some((i + 1) * 1000);
                        e.model = Some("custom-m".into());
                    })
                }),
            )
        })
        .collect();
    let prices = EffectivePrices::new(
        [(
            "custom-".to_string(),
            awm_shared::helpers::model_prices::ModelPrice {
                input: 1000.0,
                output: 0.0,
                cache_read: None,
            },
        )]
        .into_iter()
        .collect(),
        true,
    );
    let m = compute_effort(
        &many,
        &[agent("a1", "alice", 0)],
        t0(),
        t0() + HOUR,
        &[],
        &prices,
    );
    let c = m.cost.unwrap();
    assert_eq!(c.source, CostSource::Env);
    assert_eq!(c.tasks.len(), 10);
    let top = &c.tasks[0];
    assert_eq!(
        (
            top.task_id.as_str(),
            top.task_key.as_deref(),
            top.title.as_str(),
            top.cost_usd
        ),
        ("task11", None, "task11", 12.0)
    );
    assert_eq!(c.prices.len(), 1);
    let p = &c.prices[0];
    assert_eq!(
        (p.model.as_str(), p.input, p.output, p.cache_read),
        ("custom-", 1000.0, 0.0, 100.0)
    );
}

// --- computeMetrics: estimates

// Ported from metrics.test.ts "groups completed tasks with an estimate per template and per completing agent; ratio
// buckets and median"
#[test]
fn groups_estimates_per_template_and_agent_with_buckets_and_median() {
    let tpl = |min, task: &str, template: &str| {
        row(
            min,
            ActivityType::TaskCreated,
            A,
            Some(task),
            None,
            json!({"title": task, "subtaskCount": 0, "template": template}),
        )
    };
    let est = |mut t: MetricsTask, e: Estimate| {
        t.estimate = Some(e);
        t
    };
    let m = compute(&MetricsInput {
        rows: vec![
            tpl(0, "t1", "bug"),
            moved(10, "t1", "todo", "in_progress", A),
            moved(40, "t1", "in_progress", "done", A), // 30 min vs S (30): 1.0
            tpl(0, "t2", "bug"),
            moved(10, "t2", "todo", "in_progress", B),
            moved(250, "t2", "in_progress", "done", B), // 240 min vs M (120): 2.0
            created(0, "t3", A, None),
            moved(10, "t3", "todo", "in_progress", A),
            moved(20, "t3", "in_progress", "done", A), // 10 min vs 60: 0.17
            created(0, "t4", A, None),
            moved(10, "t4", "todo", "in_progress", A),
            moved(20, "t4", "in_progress", "done", A), // no estimate: skipped
        ],
        tasks: vec![
            est(
                todo_task("t1", Status::Done),
                Estimate::Size(awm_shared::model_a::EstimateSize::S),
            ),
            est(
                todo_task("t2", Status::Done),
                Estimate::Size(awm_shared::model_a::EstimateSize::M),
            ),
            est(todo_task("t3", Status::Done), Estimate::Minutes(60)),
            todo_task("t4", Status::Done),
        ],
        agents: vec![agent("a1", "alice", 0)],
        ..input()
    });
    let t = &m.estimates.total;
    assert_eq!(t.count, 3);
    assert_eq!(t.median_ratio, 1.0);
    assert_eq!((t.estimate_minutes, t.actual_minutes), (210, 280));
    assert_eq!(t.buckets, [1, 0, 1, 0, 1]);
    let tpls: Vec<_> = m
        .estimates
        .templates
        .iter()
        .map(|g| (g.key.as_deref(), g.name.as_str(), g.count, g.median_ratio))
        .collect();
    assert_eq!(
        tpls,
        [(Some("bug"), "bug", 2, 1.5), (None, "No template", 1, 0.17)]
    );
    let ags: Vec<_> = m
        .estimates
        .agents
        .iter()
        .map(|g| (g.key.as_deref(), g.name.as_str(), g.count))
        .collect();
    assert_eq!(ags, [(Some("a1"), "alice", 2), (Some("b1"), "bob", 1)]);
}

// Ported from metrics.test.ts "empty without estimates"
#[test]
fn estimates_are_empty_without_estimates() {
    let e = compute(&input()).estimates;
    assert_eq!(
        e.total,
        EstimateErrorGroup {
            key: None,
            name: "All".into(),
            count: 0,
            median_ratio: 0.0,
            estimate_minutes: 0,
            actual_minutes: 0,
            buckets: vec![0, 0, 0, 0, 0],
        }
    );
    assert!(e.templates.is_empty() && e.agents.is_empty());
}

// --- helpers that Node's other callers use (task actual time, completions)

#[test]
fn in_progress_times_and_actuals() {
    let rows = vec![
        created(0, "t1", A, None),
        sub_created(0, "t1", "s1", A, None),
        moved(10, "t1", "todo", "in_progress", A),
        sub_moved(20, "t1", "s1", "todo", "in_progress", A),
        sub_moved(50, "t1", "s1", "in_progress", "done", A),
    ];
    let tasks = vec![todo_task("t1", Status::InProgress)];
    let subs = vec![MetricsSubtask {
        id: "s1".into(),
        task_id: "t1".into(),
        title: "s1".into(),
        status: Status::Done,
        position: 1,
        created_at: at(0),
        effort: None,
    }];
    let (t, s) = in_progress_times(&rows, &tasks, &subs, t0() + 100 * MIN);
    assert_eq!(t["t1"], 90 * MIN);
    assert_eq!(s["s1"], 30 * MIN);
    assert_eq!(
        task_actual(Some(90 * MIN), Some(10.0)),
        Some((90, ActualSource::Activity))
    );
    assert_eq!(
        task_actual(None, Some(90.0)),
        Some((2, ActualSource::Effort))
    ); // 1.5 min rounds up
    assert_eq!(task_actual(Some(0), None), None);
    assert_eq!(subtask_actual_minutes(Some(30), Some(30 * MIN)), Some(1)); // 0.5 min rounds up
    assert_eq!(subtask_actual_minutes(None, Some(30 * MIN)), Some(30));
    assert_eq!(subtask_actual_minutes(None, None), None);
    assert_eq!(js_round(-2.5), -2.0); // Math.round(-2.5) = -2
}

#[test]
fn task_completions_credit_the_latest_done_of_live_done_tasks() {
    let rows = vec![
        created(0, "t1", A, None),
        moved(10, "t1", "todo", "in_review", A),
        moved(20, "t1", "in_review", "done", UI),
        created(0, "gone", A, None),
        moved(5, "gone", "todo", "done", A),
        row(
            6,
            ActivityType::TaskDeleted,
            UI,
            Some("gone"),
            None,
            json!({}),
        ),
    ];
    let tasks = vec![todo_task("t1", Status::Done)];
    let c = task_completions(&rows, &tasks, &[]);
    assert_eq!(c.len(), 1);
    assert_eq!(
        c["t1"],
        TaskCompletion {
            at: at(20),
            agent_id: Some("a1".into()),
            agent_name: Some("alice".into())
        }
    );
}

#[test]
fn locale_compare_orders_like_icu_for_names() {
    assert_eq!(locale_compare("alice", "Bob"), Ordering::Less);
    assert_eq!(locale_compare("a", "A"), Ordering::Less);
    assert_eq!(locale_compare("step 2", "step-2"), Ordering::Less); // space < hyphen
    assert_eq!(locale_compare("x-9", "x-a"), Ordering::Less); // digits < letters
    assert_eq!(
        locale_compare("claude-opus-4", "claude-opus-4-5"),
        Ordering::Less
    );
}

// --- metrics service

struct Fx {
    ctx: ServiceContext,
    svc: Arc<MetricsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Services::new(ctx.clone()).start().get::<MetricsService>();
    Fx { ctx, svc, events }
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn activity(&self, n: i64, task: &str, agent: Option<&str>, ty: &str, payload: Value) {
        let (agent_id, agent_name) = match agent {
            Some(a) => (format!("'{a}'"), "'alice'".to_string()),
            None => ("NULL".to_string(), "NULL".to_string()),
        };
        let payload = payload.to_string().replace('\'', "''");
        self.sql(&format!(
            "INSERT INTO activity (id, project_id, task_id, agent_id, agent_name, type, payload, created_at) \
             VALUES ('act{n}', 'p1', '{task}', {agent_id}, {agent_name}, '{ty}', '{payload}', '{}')",
            at(n)
        ))
        .await;
    }
}

fn window(from: i64, to: i64) -> MetricsOptions {
    MetricsOptions {
        from: at(from),
        to: at(to),
        ..Default::default()
    }
}

// Ported from metrics.test.ts "metrics: unknown project -> NotFoundError"
#[tokio::test]
async fn unknown_project_is_not_found() {
    let f = fx().await;
    let err = f
        .svc
        .for_project_at("nope", &window(0, 60), t0())
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::NotFound { .. }), "{err:?}");
}

// Ported from metrics.test.ts "computes from real rows; the window never starts before the project"
#[tokio::test]
async fn computes_from_real_rows_and_the_window_never_starts_before_the_project() {
    let f = fx().await;
    f.sql(&format!(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', '{}', '{}')",
        at(10),
        at(10)
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', '{}', '{}')",
        at(10),
        at(30)
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES ('t1', 'p1', 'T', 'done', '{}', '{}')",
        at(11),
        at(30)
    ))
    .await;
    f.activity(
        1,
        "t1",
        None,
        "task.created",
        json!({"title": "T", "subtaskCount": 0, "status": "todo"}),
    )
    .await;
    f.activity(
        2,
        "t1",
        Some("a1"),
        "task.claimed",
        json!({"previousAgentId": null, "stale": false}),
    )
    .await;
    f.activity(
        3,
        "t1",
        Some("a1"),
        "task.status_changed",
        json!({"from": "in_progress", "to": "done"}),
    )
    .await;
    // the row times are small minutes; move them after the project's creation
    f.sql(&format!(
        "UPDATE activity SET created_at = '{}' WHERE id = 'act1'",
        at(11)
    ))
    .await;
    f.sql(&format!(
        "UPDATE activity SET created_at = '{}' WHERE id = 'act2'",
        at(12)
    ))
    .await;
    f.sql(&format!(
        "UPDATE activity SET created_at = '{}' WHERE id = 'act3'",
        at(30)
    ))
    .await;
    let m = f
        .svc
        .for_project_at(
            "p1",
            &MetricsOptions {
                include_subtasks: true,
                ..window(0, 24 * 60)
            },
            t0() + 60 * MIN,
        )
        .await
        .unwrap();
    assert_eq!(m.from, at(10));
    assert_eq!(m.totals.tasks_completed, 1);
    let a = m
        .agents
        .iter()
        .find(|a| a.agent_id.as_deref() == Some("a1"))
        .unwrap();
    assert_eq!(
        (a.name.as_str(), a.tasks_completed, a.sessions),
        ("alice", 1, 1)
    );
    assert_eq!(
        m.tasks.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(),
        ["t1"]
    );
    let last = m.throughput.buckets.last().unwrap();
    assert_eq!((last.created, last.completed, last.partial), (1, 1, true));
    assert!(m.handoff_feedback.is_some());
}

// Ported from metrics.test.ts "byAgent: open tasks by assignee from the task rows; weeks option"
#[tokio::test]
async fn by_agent_open_tasks_by_assignee_and_the_weeks_option() {
    let f = fx().await;
    f.sql(&format!(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', '{}', '{}')",
        at(0),
        at(0)
    ))
    .await;
    f.sql(&format!("INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', '{}', '{}')", at(0), at(0))).await;
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, status, assigned_agent_id, created_at, updated_at) VALUES \
         ('t1', 'p1', 'Open', 'in_progress', 'a1', '{0}', '{0}'), ('t2', 'p1', 'Unassigned', 'todo', NULL, '{0}', '{0}')",
        at(5)
    ))
    .await;
    let m = f
        .svc
        .for_project_at(
            "p1",
            &MetricsOptions {
                weeks: Some(3),
                ..window(0, 24 * 60)
            },
            t0() + 60 * MIN,
        )
        .await
        .unwrap();
    assert_eq!(m.throughput.weeks, 3);
    assert_eq!(m.throughput.buckets.len(), 3);
    let last = m.throughput.buckets.last().unwrap();
    assert_eq!((last.created, last.completed), (2, 0));
    assert_eq!(m.by_agent.len(), 1);
    assert_eq!(
        (
            m.by_agent[0].agent_id.as_deref(),
            m.by_agent[0].name.as_str(),
            m.by_agent[0].open,
            m.by_agent[0].done
        ),
        (Some("a1"), "alice", 1, 0)
    );
}

// Ported from metrics.test.ts "effort: live subtasks of the project measured in the window"
#[tokio::test]
async fn effort_of_live_subtasks_measured_in_the_window() {
    let f = fx().await;
    f.sql(&format!("INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'DEMO', '{}', '{}')", at(0), at(0))).await;
    f.sql(&format!("INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', '{}', '{}')", at(0), at(0))).await;
    f.sql(&format!("INSERT INTO tasks (id, project_id, title, number, created_at, updated_at) VALUES ('t1', 'p1', 'T', 1, '{0}', '{0}')", at(0))).await;
    let eff = |json: Value| json.to_string();
    for (id, title, effort, deleted) in [
        (
            "s1",
            "Plan",
            eff(
                json!({"seconds": 40, "inputTokens": 400, "outputTokens": 40, "model": "claude-sonnet-4-5", "measuredAt": at(10), "agentId": "a1"}),
            ),
            false,
        ),
        (
            "s2",
            "Build",
            eff(json!({"seconds": 80, "measuredAt": at(11), "agentId": "a1"})),
            false,
        ),
        (
            "s3",
            "Trashed",
            eff(json!({"seconds": 999, "measuredAt": at(12), "agentId": "a1"})),
            true,
        ),
    ] {
        f.sql(&format!(
            "INSERT INTO subtasks (id, task_id, title, effort, deleted_at, created_at, updated_at) VALUES ('{id}', 't1', '{title}', '{effort}', {}, '{}', '{}')",
            if deleted { format!("'{}'", at(13)) } else { "NULL".into() },
            at(0),
            at(0)
        ))
        .await;
    }
    let m = f
        .svc
        .for_project_at("p1", &window(0, 60), t0() + 60 * MIN)
        .await
        .unwrap();
    let steps: Vec<_> = m
        .effort
        .steps
        .iter()
        .map(|s| (s.title.as_str(), s.total_seconds))
        .collect();
    assert_eq!(steps, [("Build", 80), ("Plan", 40)]);
    assert_eq!(m.effort.agents.len(), 1);
    let a = &m.effort.agents[0];
    assert_eq!(
        (
            a.agent_id.as_deref(),
            a.name.as_str(),
            a.count,
            a.total_seconds,
            a.avg_seconds,
            a.avg_input_tokens,
            a.avg_output_tokens,
            a.cost_usd
        ),
        (
            Some("a1"),
            "alice",
            2,
            120,
            60.0,
            Some(400.0),
            Some(40.0),
            Some(Some(0.0018))
        )
    );
    let cost = m.effort.cost.as_ref().unwrap();
    assert_eq!(cost.tasks.len(), 1);
    let t = &cost.tasks[0];
    assert_eq!(
        (
            t.task_id.as_str(),
            t.task_key.as_deref(),
            t.title.as_str(),
            t.cost_usd,
            t.budget_usd
        ),
        ("t1", Some("DEMO-1"), "T", 0.0018, Some(None))
    );
    let models: Vec<_> = m
        .effort
        .models
        .iter()
        .map(|x| (x.model.as_deref(), x.count, x.output_tokens))
        .collect();
    assert_eq!(models, [(Some("claude-sonnet-4-5"), 1, 40), (None, 1, 0)]);
    // A window that ends before the measurements has none.
    let past = f
        .svc
        .for_project_at("p1", &window(0, 1), t0() + 60 * MIN)
        .await
        .unwrap();
    assert!(
        past.effort.steps.is_empty()
            && past.effort.agents.is_empty()
            && past.effort.models.is_empty()
    );
}

// The fallback is SQL (`task_rows`), so it needs the database.
#[tokio::test]
async fn effort_cost_budget_is_the_tasks_own_else_the_projects() {
    let f = fx().await;
    f.sql(&format!("INSERT INTO projects (id, name, budget_usd, created_at, updated_at) VALUES ('p1', 'demo', 20, '{0}', '{0}')", at(0))).await;
    f.sql(&format!("INSERT INTO tasks (id, project_id, title, budget_usd, created_at, updated_at) VALUES ('own', 'p1', 'Own', 5, '{0}', '{0}'), ('default', 'p1', 'Default', NULL, '{0}', '{0}')", at(0))).await;
    let effort = json!({"seconds": 40, "inputTokens": 400, "model": "claude-sonnet-4-5", "measuredAt": at(10)});
    f.sql(&format!("INSERT INTO subtasks (id, task_id, title, effort, created_at, updated_at) VALUES ('s1', 'own', 'A', '{effort}', '{0}', '{0}'), ('s2', 'default', 'B', '{effort}', '{0}', '{0}')", at(0))).await;
    let m = f
        .svc
        .for_project_at("p1", &window(0, 60), t0() + 60 * MIN)
        .await
        .unwrap();
    let budgets: std::collections::BTreeMap<_, _> = m
        .effort
        .cost
        .unwrap()
        .tasks
        .into_iter()
        .map(|t| (t.task_id, t.budget_usd))
        .collect();
    assert_eq!(
        budgets,
        [
            ("default".to_string(), Some(Some(20.0))),
            ("own".to_string(), Some(Some(5.0))),
        ]
        .into_iter()
        .collect()
    );
}

// Ported from metrics.test.ts "metrics: read does not write activity or emit events"
#[tokio::test]
async fn read_does_not_write_activity_or_emit_events() {
    let f = fx().await;
    f.sql(&format!(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', '{}', '{}')",
        at(0),
        at(0)
    ))
    .await;
    f.sql(&format!("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', '{0}', '{0}')", at(0))).await;
    f.activity(1, "t1", None, "task.created", json!({"title": "T"}))
        .await;
    let count = || async {
        let n: (i64,) = awm_db::query_as("SELECT COUNT(*) FROM activity")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
        n.0
    };
    let before = count().await;
    f.events.lock().unwrap().clear();
    f.svc
        .for_project_at("p1", &window(0, 60), t0() + 60 * MIN)
        .await
        .unwrap();
    assert_eq!(count().await, before);
    assert!(f.events.lock().unwrap().is_empty());
}
