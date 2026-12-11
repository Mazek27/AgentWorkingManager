//! Ported from `milestone-forecast.test.ts` (every `it`, same order).

use super::*;
use serde_json::json;

fn ms(s: &str) -> i64 {
    parse_ms(s)
}

fn now() -> i64 {
    ms("2026-10-09T12:00:00.000Z")
}

const CREATED: &str = "2026-10-01T09:00:00.000Z";

fn row(kind: &str, task: &str, created_at: &str, payload: Value) -> ForecastRow {
    ForecastRow {
        r#type: kind.into(),
        task_id: Some(task.into()),
        payload: payload.as_object().unwrap().clone(),
        created_at: created_at.into(),
    }
}

fn created(task: &str, created_at: &str, status: &str) -> ForecastRow {
    row(
        "task.created",
        task,
        created_at,
        json!({"title": task, "status": status}),
    )
}

fn created0(task: &str) -> ForecastRow {
    created(task, CREATED, "todo")
}

fn moved(task: &str, at: &str, from: &str, to: &str) -> ForecastRow {
    row(
        "task.status_changed",
        task,
        at,
        json!({"from": from, "to": to}),
    )
}

fn task_at(id: &str, status: &str, created_at: &str) -> ForecastTask {
    ForecastTask {
        id: id.into(),
        status: status.into(),
        created_at: created_at.into(),
        milestone_id: None,
    }
}

fn task(id: &str, status: &str) -> ForecastTask {
    task_at(id, status, CREATED)
}

fn milestone(due: Option<&str>) -> ForecastMilestone {
    ForecastMilestone {
        id: "m1".into(),
        name: "v1".into(),
        due_date: due.map(str::to_string),
        created_at: CREATED.into(),
    }
}

/// 4 tasks from day 1; done on 10-03, 10-05 and 10-08.
fn base(due: Option<&str>) -> ForecastInput {
    ForecastInput {
        milestone: milestone(due),
        tasks: vec![
            task("a", "done"),
            task("b", "done"),
            task("c", "done"),
            task("d", "in_progress"),
        ],
        rows: vec![
            created0("a"),
            created0("b"),
            created0("c"),
            created0("d"),
            moved("a", "2026-10-03T10:00:00.000Z", "in_progress", "done"),
            moved("b", "2026-10-05T10:00:00.000Z", "in_progress", "done"),
            moved("c", "2026-10-08T10:00:00.000Z", "in_progress", "done"),
            moved("d", "2026-10-08T11:00:00.000Z", "todo", "in_progress"),
        ],
        now: now(),
    }
}

fn run(i: &ForecastInput) -> MilestoneForecast {
    compute_milestone_forecast(i)
}

fn pt(f: &MilestoneForecast, date: &str) -> (i64, i64, i64) {
    let p = f.points.iter().find(|p| p.date == date).unwrap();
    (p.total, p.open, p.done)
}

fn p(date: &str, total: i64, open: i64, done: i64) -> MilestoneForecastPoint {
    MilestoneForecastPoint {
        date: date.into(),
        total,
        open,
        done,
    }
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn builds_daily_open_done_points_from_the_milestone_creation_day_to_today() {
    // Ported from milestone-forecast.test.ts "builds daily open / done points from the milestone creation day to today"
    let f = run(&base(None));
    assert_eq!(f.points.len(), 9);
    assert_eq!(f.points[0], p("2026-10-01", 4, 4, 0));
    assert_eq!(f.points[2], p("2026-10-03", 4, 3, 1));
    assert_eq!(f.points[8], p("2026-10-09", 4, 1, 3));
    assert_eq!(f.open, 1);
    assert!(!f.uncertain);
    assert_eq!(f.generated_at, "2026-10-09T12:00:00.000Z");
}

#[test]
fn projects_the_eta_linearly_and_reports_ok_at_risk_late() {
    // Ported from "projects the ETA linearly from the last 7 days and reports ok / at_risk / late against the due date"
    let f = run(&base(Some("2026-10-20")));
    assert!(close(f.velocity_per_day, 3.0 / 7.0));
    assert_eq!(f.eta_date.as_deref(), Some("2026-10-12"));
    assert_eq!(f.risk, MilestoneRisk::Ok);
    assert_eq!(
        f.ideal.unwrap(),
        vec![
            ForecastIdealPoint {
                date: "2026-10-01".into(),
                open: 4
            },
            ForecastIdealPoint {
                date: "2026-10-20".into(),
                open: 0
            },
        ]
    );
    assert_eq!(run(&base(Some("2026-10-13"))).risk, MilestoneRisk::Ok);
    assert_eq!(run(&base(Some("2026-10-12"))).risk, MilestoneRisk::AtRisk);
    assert_eq!(run(&base(Some("2026-10-11"))).risk, MilestoneRisk::Late);
}

#[test]
fn is_late_once_the_due_date_has_passed_and_ok_without_a_due_date() {
    // Ported from "is late once the due date has passed with open work, and ok without a due date"
    assert_eq!(run(&base(Some("2026-10-08"))).risk, MilestoneRisk::Late);
    let none = run(&base(None));
    assert_eq!(none.risk, MilestoneRisk::Ok);
    assert!(none.ideal.is_none());
}

#[test]
fn has_no_eta_and_is_at_risk_when_nothing_was_closed_in_the_window() {
    // Ported from "has no ETA and is at_risk when nothing was closed in the window"
    let mut input = base(Some("2026-10-20"));
    input.rows.retain(|r| r.r#type == "task.created");
    for t in &mut input.tasks {
        t.status = "todo".into();
    }
    let f = run(&input);
    assert_eq!(f.velocity_per_day, 0.0);
    assert!(f.eta_date.is_none());
    assert_eq!(f.risk, MilestoneRisk::AtRisk);
}

#[test]
fn reports_today_as_the_eta_and_ok_when_nothing_is_open() {
    // Ported from "reports today as the ETA and ok when nothing is open"
    let mut input = base(Some("2026-10-05"));
    for t in &mut input.tasks {
        t.status = "done".into();
    }
    input.rows.push(moved(
        "d",
        "2026-10-09T08:00:00.000Z",
        "in_progress",
        "done",
    ));
    let f = run(&input);
    assert_eq!(f.open, 0);
    assert_eq!(f.eta_date.as_deref(), Some("2026-10-09"));
    assert_eq!(f.risk, MilestoneRisk::Ok);
}

#[test]
fn has_no_eta_for_an_empty_milestone() {
    // Ported from "has no ETA for an empty milestone"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![],
        rows: vec![],
        now: now(),
    });
    assert!(f.eta_date.is_none());
    assert_eq!(f.risk, MilestoneRisk::Ok);
    assert_eq!(f.points.last().unwrap(), &p("2026-10-09", 0, 0, 0));
}

#[test]
fn marks_fewer_than_3_days_of_data_as_uncertain() {
    // Ported from "marks fewer than 3 days of data as uncertain"
    let at = "2026-10-08T09:00:00.000Z";
    let f = run(&ForecastInput {
        milestone: ForecastMilestone {
            created_at: at.into(),
            ..milestone(None)
        },
        tasks: vec![task_at("a", "todo", at)],
        rows: vec![created("a", at, "todo")],
        now: now(),
    });
    assert_eq!(f.points.len(), 2);
    assert!(f.uncertain);
}

#[test]
fn counts_a_task_from_the_moment_it_moved_into_the_milestone_and_non_done_as_open() {
    // Ported from "counts a task from the moment it moved into the milestone, and any non-done status as open"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "in_review"), task("x", "todo")],
        rows: vec![
            created0("a"),
            created("x", "2026-09-20T09:00:00.000Z", "todo"),
            row(
                "task.updated",
                "x",
                "2026-10-04T08:00:00.000Z",
                json!({"changed": ["milestoneId"]}),
            ),
            moved("a", "2026-10-02T08:00:00.000Z", "todo", "in_review"),
        ],
        now: now(),
    });
    assert_eq!(f.points[0].date, "2026-10-01");
    assert_eq!((f.points[0].total, f.points[0].open), (1, 1));
    let (total, open, _) = pt(&f, "2026-10-04");
    assert_eq!((total, open), (2, 2));
    assert_eq!(f.open, 2);
}

#[test]
fn treats_a_task_reopened_after_done_as_open_again() {
    // Ported from "treats a task reopened after done as open again"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "todo")],
        rows: vec![
            created0("a"),
            moved("a", "2026-10-03T08:00:00.000Z", "todo", "done"),
            moved("a", "2026-10-06T08:00:00.000Z", "done", "todo"),
        ],
        now: now(),
    });
    let (_, open, done) = pt(&f, "2026-10-04");
    assert_eq!((done, open), (1, 0));
    let last = f.points.last().unwrap();
    assert_eq!((last.done, last.open), (0, 1));
}

#[test]
fn does_not_count_a_task_already_done_when_it_joined_as_velocity() {
    // Ported from "does not count a task that was already done when it joined the milestone as velocity"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "done"), task("x", "done"), task("d", "todo")],
        rows: vec![
            created0("a"),
            created0("d"),
            moved("a", "2026-10-02T08:00:00.000Z", "todo", "done"),
            created("x", "2026-09-20T09:00:00.000Z", "done"),
            row(
                "task.updated",
                "x",
                "2026-10-07T08:00:00.000Z",
                json!({"changed": ["milestoneId"]}),
            ),
        ],
        now: now(),
    });
    assert_eq!(f.velocity_per_day, 0.0);
    assert!(f.eta_date.is_none());
}

#[test]
fn counts_a_task_that_joined_open_and_was_closed_inside_the_window() {
    // Ported from "counts a task that joined open and was closed inside the window"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("x", "done"), task("d", "todo")],
        rows: vec![
            created0("d"),
            created("x", "2026-09-20T09:00:00.000Z", "todo"),
            row(
                "task.updated",
                "x",
                "2026-10-07T08:00:00.000Z",
                json!({"changed": ["milestoneId"]}),
            ),
            moved("x", "2026-10-08T08:00:00.000Z", "todo", "done"),
        ],
        now: now(),
    });
    assert!(close(f.velocity_per_day, 1.0 / 7.0));
}

fn mv(task: &str, at: &str, from: Option<&str>, to: Option<&str>) -> ForecastRow {
    row(
        "task.updated",
        task,
        at,
        json!({"changed": ["milestoneId"], "milestoneId": {"from": from, "to": to}}),
    )
}

#[test]
fn left_counts_a_task_between_joining_and_leaving_not_after() {
    // Ported from "tasks that left the milestone" > "counts a task between joining and leaving, not after"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "todo"), task("gone", "todo")],
        rows: vec![
            created0("a"),
            created0("gone"),
            mv("gone", "2026-10-05T08:00:00.000Z", Some("m1"), None),
        ],
        now: now(),
    });
    let (total, open, _) = pt(&f, "2026-10-04");
    assert_eq!((total, open), (2, 2));
    let (total, open, _) = pt(&f, "2026-10-05");
    assert_eq!((total, open), (1, 1));
    assert_eq!(f.open, 1);
}

#[test]
fn left_keeps_a_done_task_as_done_until_it_leaves_and_counts_throughput() {
    // Ported from "keeps a task that was done in the milestone as done until it leaves, and counts its throughput"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "todo"), task("gone", "done")],
        rows: vec![
            created0("a"),
            created0("gone"),
            moved("gone", "2026-10-07T08:00:00.000Z", "todo", "done"),
            mv("gone", "2026-10-08T08:00:00.000Z", Some("m1"), Some("m2")),
        ],
        now: now(),
    });
    assert_eq!(pt(&f, "2026-10-07"), (2, 1, 1));
    assert_eq!(pt(&f, "2026-10-08"), (1, 1, 0));
    assert!(close(f.velocity_per_day, 1.0 / 7.0));
}

#[test]
fn left_starts_the_count_when_moved_in_and_a_rejoin_counts_from_the_last_join() {
    // Ported from "starts the count when a task moved in from another milestone; a re-join counts from the last join"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task_at("x", "todo", "2026-09-20T09:00:00.000Z")],
        rows: vec![
            created("x", "2026-09-20T09:00:00.000Z", "todo"),
            mv("x", "2026-10-03T08:00:00.000Z", Some("other"), Some("m1")),
            mv("x", "2026-10-05T08:00:00.000Z", Some("m1"), None),
            mv("x", "2026-10-07T08:00:00.000Z", None, Some("m1")),
        ],
        now: now(),
    });
    let at = |d: &str| pt(&f, d).0;
    assert_eq!(
        [
            at("2026-10-02"),
            at("2026-10-03"),
            at("2026-10-05"),
            at("2026-10-07")
        ],
        [0, 0, 0, 1]
    );
}

#[test]
fn left_keeps_a_current_task_when_an_old_server_wrote_a_legacy_row_after_the_leave_row() {
    // Ported from "keeps a task that is currently in the milestone when an old server wrote a legacy row after the leave row"
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![ForecastTask {
            milestone_id: Some("m1".into()),
            ..task("x", "todo")
        }],
        rows: vec![
            created0("x"),
            mv("x", "2026-10-05T08:00:00.000Z", Some("m1"), None),
            row(
                "task.updated",
                "x",
                "2026-10-06T08:00:00.000Z",
                json!({"changed": ["milestoneId"]}),
            ),
        ],
        now: now(),
    });
    assert_eq!(f.open, 1);
    let (total, open, _) = pt(&f, "2026-10-09");
    assert_eq!((total, open), (1, 1));
}

#[test]
fn switches_days_on_utc_midnight() {
    // Ported from "switches days on UTC midnight"
    let rows = vec![
        created0("a"),
        moved("a", "2026-10-05T23:59:59.999Z", "todo", "done"),
        created0("b"),
        moved("b", "2026-10-06T00:00:00.000Z", "todo", "done"),
    ];
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "done"), task("b", "done")],
        rows,
        now: now(),
    });
    let (_, open, done) = pt(&f, "2026-10-05");
    assert_eq!((done, open), (1, 1));
    let (_, open, done) = pt(&f, "2026-10-06");
    assert_eq!((done, open), (2, 0));
}

#[test]
fn caps_the_burn_down_at_366_points_keeping_the_most_recent_days() {
    // Ported from "caps the burn-down at 366 points, keeping the most recent days"
    let at = "2024-01-01T00:00:00.000Z";
    let f = run(&ForecastInput {
        milestone: ForecastMilestone {
            created_at: at.into(),
            ..milestone(None)
        },
        tasks: vec![task_at("a", "todo", at)],
        rows: vec![created("a", at, "todo")],
        now: now(),
    });
    assert_eq!(f.points.len(), 366);
    assert_eq!(f.points.last().unwrap().date, "2026-10-09");
    assert_eq!(f.points[0], p("2025-10-09", 1, 1, 0));
}

#[test]
fn counts_a_task_in_review_as_open_until_it_is_approved() {
    // Ported from "counts a task in review as open until it is approved (CONTRACT "Review gate")"
    let rows = vec![
        created0("a"),
        created0("b"),
        moved("a", "2026-10-03T10:00:00.000Z", "in_progress", "in_review"),
        moved("b", "2026-10-04T10:00:00.000Z", "in_progress", "in_review"),
        moved("b", "2026-10-06T10:00:00.000Z", "in_review", "done"),
    ];
    let f = run(&ForecastInput {
        milestone: milestone(None),
        tasks: vec![task("a", "in_review"), task("b", "done")],
        rows,
        now: now(),
    });
    let (_, open, done) = pt(&f, "2026-10-05");
    assert_eq!((open, done), (2, 0));
    let last = f.points.last().unwrap();
    assert_eq!((last.open, last.done), (1, 1));
    assert_eq!(f.open, 1);
}

#[test]
fn adds_30_minute_buckets_for_a_short_milestone_and_none_for_a_long_one() {
    // Ported from "adds 30-minute buckets for a short milestone and none for a long one"
    let now = ms("2026-10-01T10:10:00.000Z");
    let at = "2026-10-01T09:10:00.000Z";
    let f = run(&ForecastInput {
        milestone: ForecastMilestone {
            due_date: Some("2026-10-01".into()),
            created_at: "2026-10-01T09:05:00.000Z".into(),
            ..milestone(None)
        },
        tasks: vec![task_at("a", "done", at)],
        rows: vec![
            created("a", at, "todo"),
            moved("a", "2026-10-01T09:50:00.000Z", "in_progress", "done"),
        ],
        now,
    });
    let i = f.intraday.unwrap();
    assert_eq!(i.step_minutes, 30);
    assert_eq!(
        i.points.iter().map(|p| p.at.as_str()).collect::<Vec<_>>(),
        [
            "2026-10-01T09:00:00.000Z",
            "2026-10-01T09:30:00.000Z",
            "2026-10-01T10:00:00.000Z",
            "2026-10-01T10:30:00.000Z"
        ]
    );
    assert_eq!(
        i.points.iter().map(|p| p.open).collect::<Vec<_>>(),
        [0, 1, 0, 0]
    );
    assert_eq!(
        i.ideal.unwrap(),
        vec![
            ForecastIntradayIdealPoint {
                at: "2026-10-01T09:00:00.000Z".into(),
                open: 0
            },
            ForecastIntradayIdealPoint {
                at: "2026-10-02T00:00:00.000Z".into(),
                open: 0
            },
        ]
    );
    assert_eq!(i.to, "2026-10-02T00:00:00.000Z");
    assert!(run(&base(None)).intraday.is_none());
}
