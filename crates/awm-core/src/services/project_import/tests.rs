//! Ported from `services/project-import.test.ts` and `project-import-csv.test.ts` (the Trello cases belong to the
//! Trello parser step). The CSV fixtures are the Node ones, read from `packages/server/src/services/__fixtures__`.
//!
//! The write phase (real run and dry run) needs `TasksService::create_many_in`, which is not public yet (see the
//! STAND-IN in `write.rs`), so the round-trip and dry-run cases of the Node test are not ported; what is covered
//! here is everything before the write: the parsers, `prepare` (caps, duplicates, refs, plan errors) and the
//! comment body helper.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::{Estimate, EstimateSize, Priority};
use awm_shared::model_d::ImportPreset;
use serde_json::{Value, json};

fn fixture(name: &str) -> String {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/import/");
    std::fs::read_to_string(format!("{p}{name}.csv")).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn options(v: Value) -> ImportOptions {
    serde_json::from_value(v).unwrap()
}

fn parse_csv(content: &str, opts: Value) -> csv_import::CsvImportDraft {
    csv_import::parse_csv_import(content, &options(opts)).unwrap()
}

fn by_title<'a>(d: &'a ImportDraft, t: &str) -> &'a draft::DraftTask {
    d.tasks.iter().find(|x| x.title == t).unwrap()
}

fn envelope(tasks: Value) -> String {
    json!({"format": "awm-export", "version": 1, "labels": [], "milestones": [], "tasks": tasks})
        .to_string()
}

fn req(source: &str, content: String, dry_run: bool) -> ImportRequest {
    serde_json::from_value(json!({"source": source, "content": content, "dryRun": dry_run}))
        .unwrap()
}

async fn open() -> (ServiceContext, Services) {
    let db = Db::<awm_shared::model_d::ServerEvent>::open(":memory:")
        .await
        .unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let svc = Services::new(ctx.clone());
    (ctx, svc)
}

async fn plan_of(content: String) -> Result<plan::Plan, AwmError> {
    let (ctx, svc) = open().await;
    let project = svc
        .get::<ProjectsService>()
        .get_or_create_by_name("target", None)
        .await?;
    let r = req("awm-json", content, true);
    let (draft, _) = parse(&r)?;
    prepare(
        &ctx,
        &svc.get::<AgentsService>(),
        &project.id,
        false,
        &draft,
        &r,
    )
    .await
}

#[test]
fn comment_body_prefixes_author_and_utc_date() {
    let b = |a: Option<&str>, c: Option<&str>| imported_comment_body("hi", a, c).0;
    assert_eq!(
        b(Some("alice"), Some("2026-03-04T23:59:00.000Z")),
        "**alice, 2026-03-04:**\n\nhi"
    );
    assert_eq!(
        b(None, Some("2026-03-04T10:00:00.000Z")),
        "**2026-03-04:**\n\nhi"
    );
    assert_eq!(b(Some("alice"), Some("garbage")), "**alice:**\n\nhi");
    assert_eq!(b(Some("alice"), None), "**alice:**\n\nhi");
    assert_eq!(b(None, None), "hi");
}

#[test]
fn comment_body_is_cut_to_the_limit() {
    let (body, cut) = imported_comment_body(&"x".repeat(30_000), Some("a"), None);
    assert!(cut);
    assert_eq!(body.chars().count(), 20_000);
}

#[test]
fn csv_awm_preset() {
    let c = parse_csv(&fixture("awm"), json!({}));
    assert_eq!(c.detected.preset, ImportPreset::Awm);
    assert!(c.draft.errors.is_empty());
    assert_eq!(c.draft.tasks.len(), 3);
    let a = by_title(&c.draft, "Set up the build");
    assert_eq!(a.r#ref.as_deref(), Some("aaa111"));
    assert_eq!(a.status, Status::Done);
    assert_eq!(a.priority, Priority::P1);
    assert_eq!(a.estimate, Some(Estimate::Size(EstimateSize::M)));
    assert_eq!(a.labels, ["backend", "ci"]);
    assert!(a.archived);
    assert_eq!(a.due_date.as_deref(), Some("2026-10-01"));
    assert_eq!(a.original.external_ref.as_deref(), Some("GH-12"));
    let b = by_title(&c.draft, "=Fix the login bug");
    assert_eq!(b.estimate, Some(Estimate::Minutes(120)));
    assert_eq!(b.blocked_by, ["aaa111"]);
    assert_eq!(b.labels, ["backend; auth", "urgent"]);
    assert_eq!(
        by_title(&c.draft, "Write the docs").notes.as_deref(),
        Some("-draft only")
    );
}

#[test]
fn csv_jira_preset() {
    let c = parse_csv(&fixture("jira"), json!({}));
    assert_eq!(c.detected.preset, ImportPreset::Jira);
    assert_eq!(c.draft.rows, 4);
    assert_eq!(c.draft.skipped, 1);
    assert!(
        c.draft
            .warnings
            .iter()
            .any(|w| w.row == Some(5) && w.message == "Empty title: row skipped")
    );
    let login = by_title(&c.draft, "Login page crashes");
    assert_eq!(login.status, Status::InProgress);
    assert_eq!(login.priority, Priority::P0);
    assert_eq!(login.estimate, Some(Estimate::Minutes(120)));
    assert_eq!(login.labels, ["auth", "urgent"]);
    assert_eq!(
        login.description.as_deref(),
        Some("Steps:\n1. Open the page")
    );
    assert_eq!(
        by_title(&c.draft, "Add dark mode").parent_ref.as_deref(),
        Some("PROJ-1")
    );
    let idx: Vec<i64> = c
        .columns
        .iter()
        .filter(|x| x.field.as_deref() == Some("labels"))
        .map(|x| x.index)
        .collect();
    assert_eq!(idx, [10, 11, 12]);
}

#[test]
fn csv_asana_preset() {
    let c = parse_csv(&fixture("asana"), json!({}));
    assert_eq!(c.detected.preset, ImportPreset::Asana);
    let venue = by_title(&c.draft, "Book the venue");
    assert_eq!(venue.status, Status::Done);
    assert_eq!(venue.parent_ref.as_deref(), Some("1201"));
    assert_eq!(
        venue.original.completed_at.as_deref(),
        Some("2026-09-10T12:00:00.000Z")
    );
    let vals: Vec<(&str, i64, Option<Status>)> = c
        .status_values
        .iter()
        .map(|s| (s.value.as_str(), s.count, s.maps_to))
        .collect();
    assert_eq!(
        vals,
        [
            ("Backlog", 1, Some(Status::Todo)),
            ("Doing", 1, Some(Status::InProgress)),
            ("Someday", 1, None)
        ]
    );
    assert_eq!(c.draft.warnings.len(), 1);
    assert_eq!(
        c.draft.warnings[0].message,
        "Status \"Someday\" is not recognised: imported as todo"
    );
}

#[test]
fn csv_trello_preset() {
    let c = parse_csv(&fixture("trello"), json!({}));
    assert_eq!(c.detected.preset, ImportPreset::TrelloCsv);
    let logo = by_title(&c.draft, "Design the logo");
    assert_eq!(logo.status, Status::InProgress);
    assert_eq!(logo.labels, ["design", "brand"]);
    let subs: Vec<&str> = logo.subtasks.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(subs, ["Sketch", "Colour", "Review"]);
}

#[test]
fn csv_generic_needs_a_mapping() {
    let none = parse_csv(&fixture("generic"), json!({}));
    assert_eq!(none.detected.preset, ImportPreset::Generic);
    assert!(none.draft.tasks.is_empty());
    assert_eq!(
        none.draft.errors[0].message,
        "No column is mapped to the title: map one"
    );
    let d = parse_csv(
        &fixture("generic"),
        json!({
            "columns": ["title", "status", "priority", "estimate", "labels"],
            "statusMap": {"wip": "in_progress", "parked": "blocked"},
            "priorityMap": {"meh": "p3"}
        }),
    );
    assert_eq!(d.draft.errors.len(), 1);
    assert_eq!(
        d.draft.errors[0].message,
        "Invalid estimate \"soon\" (use S, M, L, XL, minutes, 30m, 2h or 1d)"
    );
    assert_eq!(
        by_title(&d.draft, "Write the report").estimate,
        Some(Estimate::Minutes(180))
    );
    assert_eq!(
        by_title(&d.draft, "Plan the offsite").status,
        Status::Blocked
    );
}

#[test]
fn csv_mapping_and_values() {
    let d = parse_csv(
        "Title,Notes\nOne,hello\n",
        json!({"columns": ["title", "description"]}),
    );
    assert_eq!(
        by_title(&d.draft, "One").description.as_deref(),
        Some("hello")
    );
    let h = csv_import::parse_csv_import(
        "One,todo\nTwo,done\n",
        &options(json!({"hasHeader": false})),
    )
    .unwrap();
    assert!(h.draft.errors[0].message.contains("no header row"));
    let h = parse_csv(
        "One,todo\nTwo,done\n",
        json!({"hasHeader": false, "columns": ["title", "status"]}),
    );
    let rows: Vec<(i64, &str)> = h
        .draft
        .tasks
        .iter()
        .map(|t| (t.row, t.title.as_str()))
        .collect();
    assert_eq!(rows, [(1, "One"), (2, "Two")]);
    let bom = parse_csv(
        "\u{feff}title,description,status\r\nA,\"line1\r\nline2\",done\r\nB\r\n\r\nC,x\r\n",
        json!({}),
    );
    let titles: Vec<&str> = bom.draft.tasks.iter().map(|t| t.title.as_str()).collect();
    assert_eq!(titles, ["A", "B", "C"]);
    assert_eq!(
        bom.draft.tasks[0].description.as_deref(),
        Some("line1\r\nline2")
    );
}

#[test]
fn awm_json_rejects_unreadable_files() {
    let o = no_options();
    let e = awm_json::parse_awm_json("not json", &o).unwrap_err();
    assert!(matches!(e, AwmError::InvalidInput(_)));
    let e = awm_json::parse_awm_json(
        &json!({"format": "other", "version": 1, "tasks": []}).to_string(),
        &o,
    )
    .unwrap_err();
    assert!(matches!(e, AwmError::InvalidInput(_)));
}

#[test]
fn awm_json_keeps_the_typed_handoff_lists() {
    let task = |lists: Value| {
        envelope(json!([{"ref": "a", "title": "a", "status": "done", "summary": lists}]))
    };
    let read = |c: String| parse(&req("awm-json", c, true));
    let lists = json!({"followUps": [], "ownerActions": [{"text": "pay"}]});
    let mut summary = lists.clone();
    summary["changed"] = json!("c");
    summary["remaining"] = json!("");
    let (d, _) = read(task(summary.clone())).unwrap();
    assert_eq!(json!(d.tasks[0].summary.as_ref().unwrap().lists), lists);
    summary["ownerActions"] = json!([{"text": 5}]);
    let (d, _) = read(task(summary)).unwrap();
    assert!(d.tasks.is_empty());
    assert!(
        d.errors[0].message.contains("summary.ownerActions.0.text"),
        "{:?}",
        d.errors
    );
}

#[tokio::test]
async fn plan_skips_empty_titles_and_counts_duplicates() {
    let plan = plan_of(envelope(json!([
        {"ref": "a", "title": "A", "status": "todo"},
        {"ref": "b", "title": "  ", "status": "todo"},
        {"ref": "c", "title": "a", "status": "todo", "blockedBy": ["a"]}
    ])))
    .await
    .unwrap();
    assert!(plan.errors.is_empty());
    assert_eq!(plan.tasks.len(), 2);
    assert_eq!(plan.skipped, 1);
    assert_eq!(plan.tasks[1].blocked_by_keys.len(), 1);
}

#[tokio::test]
async fn plan_rejects_too_many_tasks() {
    let tasks: Vec<Value> = (0..=awm_shared::model_d::IMPORT_MAX_TASKS)
        .map(|i| json!({"ref": format!("r{i}"), "title": format!("T{i}"), "status": "todo"}))
        .collect();
    let e = plan_of(envelope(Value::Array(tasks))).await.unwrap_err();
    assert!(matches!(e, AwmError::InvalidInput(_)));
}

#[tokio::test]
async fn a_bad_task_is_a_row_error_and_blocks_a_real_run() {
    let (_ctx, svc) = open().await;
    let imp = svc.get::<ProjectImportService>();
    let p = svc
        .get::<ProjectsService>()
        .get_or_create_by_name("target", None)
        .await
        .unwrap();
    let bad = envelope(json!([{"ref": "a", "title": 5, "status": "todo"}]));
    let e = imp
        .run(
            &p.id,
            &req("awm-json", bad.clone(), false),
            &Actor::default(),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("Import has 1 error"), "{e}");
    let dry = imp
        .run(&p.id, &req("awm-json", bad, true), &Actor::default())
        .await
        .unwrap();
    assert!(!dry.ok);
    assert_eq!(dry.error_count, 1);
}

mod comments;
mod golden;
mod trello;
