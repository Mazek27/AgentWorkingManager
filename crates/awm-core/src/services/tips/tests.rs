//! Ported from `tips.test.ts` (the Markdown case is in `tips_markdown/tests.rs`). The projects / agents / tasks
//! services drive Node's fixtures; here the parent rows and the activity rows they would write are plain `INSERT`s, the
//! check rows come from the real `ChecksService`.

use super::*;
use crate::events::EventBus;
use crate::services::checks::ChecksService;
use crate::services::context::Actor;
use awm_db::Db;
use awm_shared::model_b::{CheckKind, CheckStatus, ReportCheckInput};
use std::sync::Mutex;

const HOUR: i64 = 3_600_000;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TipsService>,
    checks: Arc<ChecksService>,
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
    let services = Services::new(ctx.clone());
    Fx {
        svc: services.get::<TipsService>(),
        checks: services.get::<ChecksService>(),
        ctx,
        events,
    }
}

/// "now" for `generate`: a little after the rows written at the real time.
fn later() -> DateTime<Utc> {
    Utc::now() + Duration::seconds(1)
}

fn ago(ms: i64) -> String {
    iso(Utc::now() - Duration::milliseconds(ms))
}

fn window() -> (String, String) {
    (ago(24 * HOUR), iso(later()))
}

impl Fx {
    async fn sql(&self, sql: String) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// A project named `name` (id `p-<name>`, key = the upper-cased name).
    async fn project(&self, name: &str) -> String {
        let id = format!("p-{name}");
        self.sql(format!(
            "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('{id}', '{name}', '{}', 't', 't')",
            name.to_uppercase()
        ))
        .await;
        id
    }

    /// Task `id` (key `<KEY>-<number>`) titled `title`.
    async fn task(&self, project: &str, id: &str, number: i64, title: &str) -> String {
        self.sql(format!(
            "INSERT INTO tasks (id, project_id, number, title, status, created_at, updated_at) VALUES ('{id}', '{project}', {number}, '{title}', 'todo', 't', 't')"
        ))
        .await;
        id.to_string()
    }

    async fn act(&self, project: &str, task: &str, ty: &str, payload: Value, at: &str) {
        self.sql(format!(
            "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('{}', '{project}', '{task}', '{ty}', '{}', '{at}')",
            new_id(),
            payload.to_string().replace('\'', "''")
        ))
        .await;
    }

    async fn handoff(&self, project: &str, task: &str, friction: &[&str], at: Option<String>) {
        self.act(
            project,
            task,
            "task.handoff",
            serde_json::json!({"changed": "x", "files": [], "remaining": "", "retro": {"friction": friction}}),
            &at.unwrap_or_else(now),
        )
        .await;
    }

    async fn check(
        &self,
        task: &str,
        kind: CheckKind,
        status: CheckStatus,
        failures: Vec<CheckFailure>,
        retried_pass: Vec<RetriedPass>,
    ) {
        self.checks
            .report(
                task,
                ReportCheckInput {
                    subtask_id: None,
                    kind,
                    status,
                    command: "cmd".into(),
                    duration_ms: None,
                    total: None,
                    failures,
                    retried_pass,
                },
                &Actor::default(),
            )
            .await
            .unwrap();
    }

    async fn collect(&self, project: Option<&str>) -> TipsReportData {
        let (s, e) = window();
        self.svc.collect(project, &s, &e).await.unwrap()
    }
}

fn section(data: &TipsReportData, id: TipsSectionId) -> Option<&TipsSection> {
    data.sections.iter().find(|s| s.id == id)
}

fn pairs(s: &TipsSection) -> Vec<(String, i64)> {
    s.items.iter().map(|i| (i.label.clone(), i.count)).collect()
}

fn p(label: &str, count: i64) -> (String, i64) {
    (label.to_string(), count)
}

// Ported from tips.test.ts "groups normalised friction, most frequent first, with the tasks"
#[tokio::test]
async fn groups_normalised_friction_most_frequent_first_with_the_tasks() {
    let f = fx().await;
    let pr = f.project("demo").await;
    let (a, b, c) = (
        f.task(&pr, "ta", 1, "A").await,
        f.task(&pr, "tb", 2, "B").await,
        f.task(&pr, "tc", 3, "C").await,
    );
    f.handoff(&pr, &a, &["Flaky  tests.", "unclear brief"], None)
        .await;
    f.handoff(&pr, &b, &["flaky tests", "FLAKY TESTS"], None)
        .await;
    f.handoff(&pr, &c, &["Flaky tests", "slow CI"], None).await;
    f.handoff(&pr, &c, &["unclear brief"], None).await;
    // outside the window
    f.handoff(&pr, &a, &["old friction"], Some(ago(48 * HOUR)))
        .await;
    let data = f.collect(Some(&pr)).await;
    let friction = section(&data, TipsSectionId::Friction).unwrap();
    assert_eq!(
        pairs(friction),
        vec![p("Flaky tests.", 3), p("unclear brief", 2), p("slow CI", 1)]
    );
    assert_eq!(friction.items[0].task_ids, Some(vec![a, b, c]));
    assert_eq!(friction.items[0].project_id, None);
    assert_eq!(data.totals.retros, 4);
    assert_eq!(normalize_friction("  Flaky   TESTS!. "), "flaky tests");
}

#[tokio::test]
async fn friction_view_groups_similar_lines_of_the_period() {
    let f = fx().await;
    let pr = f.project("demo").await;
    let (a, b) = (
        f.task(&pr, "ta", 1, "A").await,
        f.task(&pr, "tb", 2, "B").await,
    );
    f.handoff(
        &pr,
        &a,
        &["pgrep -f matched its own shell"],
        Some(ago(48 * HOUR)),
    )
    .await;
    f.handoff(
        &pr,
        &b,
        &["pgrep -f matched the own shell", "slow CI"],
        None,
    )
    .await;
    f.handoff(&pr, &b, &["too old"], Some(ago(24 * 40 * HOUR)))
        .await;
    let items = f.svc.friction(&pr, None).await.unwrap();
    let got: Vec<_> = items.iter().map(|i| (i.label.clone(), i.count)).collect();
    assert_eq!(
        got,
        vec![p("pgrep -f matched the own shell", 2), p("slow CI", 1)]
    );
    assert_eq!(items[0].task_ids, Some(vec![b, a]));
    assert_eq!(
        items[0].detail.as_deref(),
        Some("pgrep -f matched its own shell")
    );
    assert!(f.svc.friction("nope", None).await.is_err());
}

// Ported from tips.test.ts "ranks failing checks per kind and flaky tests by retries in the window"
#[tokio::test]
async fn ranks_failing_checks_per_kind_and_flaky_tests_by_retries_in_the_window() {
    let f = fx().await;
    let pr = f.project("demo").await;
    let (a, b) = (
        f.task(&pr, "ta", 1, "A").await,
        f.task(&pr, "tb", 2, "B").await,
    );
    let fail = || CheckFailure {
        file: Some("src/a.test.ts".into()),
        name: "a > breaks".into(),
        message: None,
    };
    let (test, lint) = (CheckKind::Test, CheckKind::Lint);
    let (failed, passed) = (CheckStatus::Failed, CheckStatus::Passed);
    f.check(&a, test, failed, vec![fail()], vec![]).await;
    f.check(&b, test, failed, vec![fail()], vec![]).await;
    f.check(&b, test, passed, vec![], vec![]).await;
    f.check(&a, lint, failed, vec![], vec![]).await;
    let flaky = |file: &str, name: &str| RetriedPass {
        file: file.into(),
        name: name.into(),
    };
    let (fa, fb) = (
        flaky("src/f.test.ts", "timing"),
        flaky("src/g.test.ts", "race"),
    );
    f.check(&a, test, passed, vec![], vec![fa.clone(), fb])
        .await;
    f.check(&b, test, passed, vec![], vec![fa.clone(), fa])
        .await;
    let data = f.collect(Some(&pr)).await;
    assert_eq!(data.totals.checks, 6);
    assert_eq!(data.totals.check_failures, 3);
    assert_eq!(data.totals.flaky_tests, 2);
    let checks = section(&data, TipsSectionId::Checks).unwrap();
    assert_eq!(
        pairs(checks),
        vec![p("test runs failed", 2), p("lint runs failed", 1)]
    );
    assert_eq!(
        checks.items[0].detail.as_deref(),
        Some("2 of 5 runs failed; most failing: src/a.test.ts > a > breaks (2)")
    );
    assert_eq!(checks.items[0].task_ids, Some(vec![a, b]));
    let flaky = section(&data, TipsSectionId::Flaky).unwrap();
    assert_eq!(
        flaky
            .items
            .iter()
            .map(|i| (i.label.as_str(), i.count, i.detail.as_deref().unwrap()))
            .collect::<Vec<_>>(),
        vec![
            ("src/f.test.ts > timing", 2, "2 retried passes in total"),
            ("src/g.test.ts > race", 1, "1 retried pass in total"),
        ]
    );
}

// Ported from tips.test.ts "ranks budget, overlaps, path conflicts and auto-resume warnings and omits empty sections"
#[tokio::test]
async fn ranks_warnings_and_omits_empty_sections() {
    use serde_json::json;
    let f = fx().await;
    let pr = f.project("demo").await;
    let (a, b, c, d) = (
        f.task(&pr, "ta", 1, "A").await,
        f.task(&pr, "tb", 2, "B").await,
        f.task(&pr, "tc", 3, "C").await,
        f.task(&pr, "td", 4, "D").await,
    );
    let at = now();
    let rec = |task: &str, ty: &str, payload: Value| {
        let (f, pr, task, ty, at) = (&f, pr.clone(), task.to_string(), ty.to_string(), at.clone());
        async move { f.act(&pr, &task, &ty, payload, &at).await }
    };
    rec(
        &a,
        "task.budget_warned",
        json!({"pct": 85, "spentUsd": 8.5, "budgetUsd": 10, "threshold": 80}),
    )
    .await;
    rec(
        &b,
        "task.budget_warned",
        json!({"pct": 80, "spentUsd": 4, "budgetUsd": 5, "threshold": 80}),
    )
    .await;
    rec(
        &b,
        "task.budget_warned",
        json!({"pct": 130, "spentUsd": 6.5, "budgetUsd": 5, "threshold": 100}),
    )
    .await;
    // Two warnings on the pair (a, b) (one row per side each), one on (c, d).
    for files in [["x.ts"], ["y.ts"]] {
        rec(
            &a,
            "task.overlap_warned",
            json!({"taskId": a, "otherTaskId": b, "files": files}),
        )
        .await;
        rec(
            &b,
            "task.overlap_warned",
            json!({"taskId": b, "otherTaskId": a, "files": files}),
        )
        .await;
    }
    rec(
        &c,
        "task.overlap_warned",
        json!({"taskId": c, "otherTaskId": d, "files": ["z.ts"]}),
    )
    .await;
    rec(
        &d,
        "task.overlap_warned",
        json!({"taskId": d, "otherTaskId": c, "files": ["z.ts"]}),
    )
    .await;
    rec(
        &c,
        "task.auto_resumed",
        json!({"attempt": 1, "maxAttempts": 2}),
    )
    .await;
    rec(
        &c,
        "task.auto_resumed",
        json!({"attempt": 2, "maxAttempts": 2}),
    )
    .await;
    rec(
        &d,
        "task.auto_resumed",
        json!({"attempt": 1, "maxAttempts": 1}),
    )
    .await;
    rec(
        &d,
        "task.auto_resume_gave_up",
        json!({"attempts": 1, "maxAttempts": 1}),
    )
    .await;
    // Not an ActivityType of this server: matched by name.
    rec(
        &a,
        "task.path_conflict",
        json!({"otherTaskId": c, "files": ["shared.ts"]}),
    )
    .await;

    let data = f.collect(Some(&pr)).await;
    assert_eq!(
        data.sections.iter().map(|s| s.id).collect::<Vec<_>>(),
        vec![
            TipsSectionId::Budget,
            TipsSectionId::Overlaps,
            TipsSectionId::PathConflicts,
            TipsSectionId::AutoResume
        ]
    );
    let [budget, overlaps, conflicts, resume] = &data.sections[..] else {
        panic!("four sections")
    };
    let row = |i: &TipsItem| {
        (
            i.task_ids.clone().unwrap(),
            i.count,
            i.detail.clone().unwrap(),
        )
    };
    assert_eq!(
        budget.items.iter().map(row).collect::<Vec<_>>(),
        vec![
            (
                vec![b.clone()],
                2,
                "130% of $5.00 used ($6.50 spent)".to_string()
            ),
            (
                vec![a.clone()],
                1,
                "85% of $10.00 used ($8.50 spent)".to_string()
            ),
        ]
    );
    assert_eq!(budget.items[0].label, "DEMO-2 B");
    assert_eq!(
        overlaps.items.iter().map(row).collect::<Vec<_>>(),
        vec![
            (vec![a.clone(), b.clone()], 2, "x.ts, y.ts".to_string()),
            (vec![c.clone(), d.clone()], 1, "z.ts".to_string()),
        ]
    );
    assert_eq!(overlaps.items[0].label, "DEMO-1 ↔ DEMO-2");
    assert_eq!(
        conflicts.items.iter().map(row).collect::<Vec<_>>(),
        vec![(vec![a.clone(), c.clone()], 1, "shared.ts".to_string())]
    );
    assert_eq!(
        resume.items.iter().map(row).collect::<Vec<_>>(),
        vec![
            (
                vec![d.clone()],
                2,
                "gave up: the task stays orphaned".to_string()
            ),
            (vec![c.clone()], 2, "resumed by a worker".to_string()),
        ]
    );
    // 3 budget + 3 overlaps + 1 conflict + 4 auto-resume.
    assert_eq!(data.totals.warnings, 11);
}

// Ported from tips.test.ts "caps each section at TIPS_SECTION_MAX items"
#[tokio::test]
async fn caps_each_section_at_tips_section_max_items() {
    let f = fx().await;
    let pr = f.project("demo").await;
    let task = f.task(&pr, "ta", 1, "A").await;
    let points: Vec<String> = (0..TIPS_SECTION_MAX + 3)
        .map(|i| format!("point {i}"))
        .collect();
    f.handoff(
        &pr,
        &task,
        &points.iter().map(String::as_str).collect::<Vec<_>>(),
        None,
    )
    .await;
    assert_eq!(
        f.collect(Some(&pr)).await.sections[0].items.len(),
        TIPS_SECTION_MAX
    );
}

// Ported from tips.test.ts "scopes a project report to its project; the global report spans all and names the item project"
#[tokio::test]
async fn scopes_a_project_report_and_the_global_report_names_the_item_project() {
    let f = fx().await;
    let (one, two) = (f.project("one").await, f.project("two").await);
    let a = f.task(&one, "ta", 1, "A").await;
    let b = f.task(&two, "tb", 1, "B").await;
    f.handoff(&one, &a, &["slow ci"], None).await;
    f.handoff(&two, &b, &["slow CI"], None).await;
    f.handoff(&two, &b, &["only two"], None).await;
    let p1 = f.collect(Some(&one)).await;
    assert_eq!(pairs(&p1.sections[0]), vec![p("slow ci", 1)]);
    let all = f.collect(None).await;
    assert_eq!(
        all.sections[0]
            .items
            .iter()
            .map(|i| (i.label.as_str(), i.count, i.project_id.clone()))
            .collect::<Vec<_>>(),
        vec![("slow ci", 2, None), ("only two", 1, Some(two.clone()))]
    );
    let (s, e) = window();
    assert!(f.svc.has_activity(Some(&one), &s, &e).await.unwrap());
    assert!(
        !f.svc
            .has_activity(Some(&one), &ago(100 * HOUR), &ago(90 * HOUR))
            .await
            .unwrap()
    );
    let mut want = vec![one, two];
    want.sort();
    assert_eq!(f.svc.active_project_ids(&s, &e).await.unwrap(), want);
}

// Ported from tips.test.ts "generate stores one row per project and day, a rerun replaces it, and emits tips.changed"
#[tokio::test]
async fn generate_stores_one_row_per_project_and_day_a_rerun_replaces_it_and_emits() {
    let f = fx().await;
    let pr = f.project("demo").await;
    let a = f.task(&pr, "ta", 1, "A").await;
    f.handoff(&pr, &a, &["first"], None).await;
    f.events.lock().unwrap().clear();
    let day = "2026-10-28";
    let first = f.svc.generate(Some(&pr), day, Some(later())).await.unwrap();
    assert!(validate_tips(&first));
    assert!(first.markdown.contains("# Tips for 2026-10-28: demo"));
    assert!(first.markdown.contains("- **first** (1 handoff)"));
    let tips_events = |f: &Fx| {
        f.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::TipsChanged)
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(
        tips_events(&f),
        vec![ServerEvent {
            day: Some(day.into()),
            ..ServerEvent::new(ServerEventType::TipsChanged, pr.clone())
        }]
    );

    f.handoff(&pr, &a, &["second"], None).await;
    f.events.lock().unwrap().clear();
    let rerun = f.svc.generate(Some(&pr), day, Some(later())).await.unwrap();
    assert_eq!(rerun.id, first.id);
    assert_eq!(rerun.created_at, first.created_at);
    assert!(rerun.updated_at > first.updated_at);
    assert!(rerun.markdown.contains("second"));
    assert_eq!(f.svc.list(Some(&pr), None).await.unwrap().len(), 1);
    assert_eq!(tips_events(&f).len(), 1);

    let global = f.svc.generate(None, day, Some(later())).await.unwrap();
    assert_eq!(global.project_id, None);
    assert_ne!(global.id, first.id);
    assert!(
        global
            .markdown
            .contains("# Tips for 2026-10-28: all projects")
    );
    assert!(
        tips_events(&f)
            .iter()
            .any(|e| e.project_id == BOARD_EVENT_PROJECT_ID)
    );
    assert_eq!(
        f.svc.generate(None, day, Some(later())).await.unwrap().id,
        global.id
    );
    assert_eq!(f.svc.list(None, None).await.unwrap().len(), 1);
    // The stored JSON is what `JSON.stringify(data)` gives: the report reads back equal.
    let row = f.svc.latest(Some(&pr)).await.unwrap().unwrap();
    assert_eq!(row.data, rerun.data);
}

fn validate_tips(r: &TipsReport) -> bool {
    awm_shared::model_b::validate_tips_report(r).is_ok()
}

// Ported from tips.test.ts "lists newest day first with a days cap, and latest returns the newest"
#[tokio::test]
async fn lists_newest_day_first_with_a_days_cap_and_latest_returns_the_newest() {
    let f = fx().await;
    let pr = f.project("demo").await;
    assert_eq!(f.svc.latest(Some(&pr)).await.unwrap(), None);
    for day in ["2026-10-26", "2026-10-28", "2026-10-27"] {
        f.svc.generate(Some(&pr), day, Some(later())).await.unwrap();
    }
    let days = |r: Vec<TipsReport>| r.into_iter().map(|r| r.day).collect::<Vec<_>>();
    assert_eq!(
        days(f.svc.list(Some(&pr), None).await.unwrap()),
        vec!["2026-10-28", "2026-10-27", "2026-10-26"]
    );
    assert_eq!(
        days(f.svc.list(Some(&pr), Some(2)).await.unwrap()),
        vec!["2026-10-28", "2026-10-27"]
    );
    assert_eq!(
        f.svc.latest(Some(&pr)).await.unwrap().unwrap().day,
        "2026-10-28"
    );
    assert_eq!(f.svc.latest(None).await.unwrap(), None);
    let err = f
        .svc
        .generate(Some(&pr), "28.10.2026", None)
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::InvalidInput(m) if m == "day must be YYYY-MM-DD: 28.10.2026"));
}

#[tokio::test]
async fn unknown_project_and_reversed_window_are_rejected() {
    let f = fx().await;
    let err = f.svc.collect(Some("nope"), "a", "b").await.unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)));
    let pr = f.project("demo").await;
    let err = f.svc.collect(Some(&pr), "b", "a").await.unwrap_err();
    assert!(
        matches!(err, AwmError::InvalidInput(m) if m == "windowStart must not be after windowEnd")
    );
    assert!(matches!(
        f.svc.list(Some("nope"), None).await.unwrap_err(),
        AwmError::NotFound(_)
    ));
}
