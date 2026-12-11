//! Ported from `project-import-trello.test.ts` (parser cases; the service cases are in the golden: `trello-*`).
//!
//! Round trip (TAxHztfgu1Tt): the golden also imports the files of `golden/project-export/` (`export-*` cases). The Rust
//! export renders those very bytes (`project_export` tests, `matches_the_node_goldens`), so the Node import of them
//! is the Node import of a Rust export, and the Rust import of them must write the same rows.

use super::*;
use crate::services::project_import::trello::{TrelloImportDraft, parse_trello};
use awm_shared::model_a::SubtaskStatus;

fn board() -> String {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/server/src/services/__fixtures__/import/trello-board.json"
    );
    std::fs::read_to_string(p).unwrap()
}

fn t(content: &str, opts: Value) -> TrelloImportDraft {
    parse_trello(content, &options(opts)).unwrap()
}

fn title<'a>(d: &'a ImportDraft, n: &str) -> &'a draft::DraftTask {
    d.tasks.iter().find(|x| x.title == n).unwrap()
}

#[test]
fn rejects_non_json_and_files_without_cards() {
    for c in ["nope", "{\"lists\":[]}", "[]"] {
        assert!(matches!(
            parse_trello(c, &no_options()),
            Err(AwmError::InvalidInput(_))
        ));
    }
}

#[test]
fn orders_by_list_then_pos_and_skips_closed() {
    let d = t(&board(), json!({}));
    let got: Vec<(&str, Status)> = d
        .draft
        .tasks
        .iter()
        .map(|x| (x.title.as_str(), x.status))
        .collect();
    assert_eq!(
        got,
        [
            ("First todo", Status::Todo),
            ("Second todo", Status::Todo),
            ("Working on it", Status::InProgress),
            ("Shipped", Status::Done),
            ("Odd list card", Status::Todo)
        ]
    );
    assert_eq!(d.draft.rows, 7);
    assert_eq!(d.draft.skipped, 2);
    let vals: Vec<(&str, i64, Option<Status>)> = d
        .status_values
        .iter()
        .map(|s| (s.value.as_str(), s.count, s.maps_to))
        .collect();
    assert_eq!(
        vals,
        [
            ("To Do", 2, Some(Status::Todo)),
            ("Doing", 1, Some(Status::InProgress)),
            ("Done", 1, Some(Status::Done)),
            ("Sprint Ideas", 1, None)
        ]
    );
}

#[test]
fn list_status_and_include_closed() {
    let d = t(
        &board(),
        json!({"listStatus": {"sprint ideas": "blocked"}, "includeClosed": true}),
    );
    assert_eq!(title(&d.draft, "Odd list card").status, Status::Blocked);
    assert_eq!(d.draft.skipped, 0);
    let a = title(&d.draft, "Archived card");
    assert!(a.archived && a.status == Status::Done);
    assert!(title(&d.draft, "In closed list").archived);
    assert!(!title(&d.draft, "Shipped").archived);
}

#[test]
fn labels_due_dates_checklists_and_refs() {
    let d = t(&board(), json!({})).draft;
    let first = &d.tasks[0];
    assert_eq!(first.labels, ["Bug", "sky"]);
    assert_eq!(d.tasks[1].labels, ["purple"]);
    let labels: Vec<(&str, Option<LabelColor>)> = d
        .labels
        .iter()
        .map(|l| (l.name.as_str(), l.color))
        .collect();
    assert_eq!(
        labels,
        [
            ("Bug", Some(LabelColor::Red)),
            ("sky", Some(LabelColor::Cyan)),
            ("purple", Some(LabelColor::Violet))
        ]
    );
    assert_eq!(first.due_date.as_deref(), Some("2026-03-01"));
    assert!(d.tasks[1].due_date.is_none());
    assert!(
        d.warnings
            .iter()
            .any(|w| w.row == Some(1) && w.message.contains("Invalid due date"))
    );
    assert_eq!(first.description.as_deref(), Some("Write the thing"));
    let subs: Vec<(&str, SubtaskStatus)> = first
        .subtasks
        .iter()
        .map(|s| (s.title.as_str(), s.status))
        .collect();
    assert_eq!(
        subs,
        [
            ("Steps: Draft", SubtaskStatus::Done),
            ("Steps: Review", SubtaskStatus::Todo),
            ("Release: Tag", SubtaskStatus::Todo)
        ]
    );
    assert_eq!(first.r#ref.as_deref(), Some("5f0000000000000000000011"));
    assert_eq!(
        first.original.external_ref.as_deref(),
        Some("https://trello.com/c/aaa")
    );
    assert!(
        first
            .original
            .created_at
            .as_deref()
            .unwrap()
            .starts_with("20")
    );
    assert_eq!(d.ignored_fields, [("members".to_string(), 1)]);
}

fn card_with(checklists: Vec<Value>) -> String {
    let ids: Vec<String> = (0..checklists.len()).map(|i| format!("c{i}")).collect();
    let cls: Vec<Value> = checklists
        .into_iter()
        .enumerate()
        .map(|(i, mut c)| {
            c["id"] = json!(format!("c{i}"));
            c["idCard"] = json!("a");
            c
        })
        .collect();
    json!({"cards": [{"id": "a", "name": "X", "idList": "l", "idChecklists": ids}],
           "lists": [{"id": "l", "name": "Backlog"}], "checklists": cls})
    .to_string()
}

fn two() -> String {
    card_with(vec![
        json!({"name": "Acceptance criteria", "checkItems": [
            {"name": " b ", "state": "incomplete", "pos": 2}, {"name": "a", "state": "complete", "pos": 1}]}),
        json!({"name": "Steps", "checkItems": [{"name": "one", "state": "complete"}]}),
    ])
}

fn crit(d: &ImportDraft) -> Vec<(String, bool)> {
    d.tasks[0]
        .criteria
        .iter()
        .map(|c| (c.text.clone(), c.done))
        .collect()
}
fn subs(d: &ImportDraft) -> Vec<String> {
    d.tasks[0]
        .subtasks
        .iter()
        .map(|s| s.title.clone())
        .collect()
}

#[test]
fn checklists_auto_by_name() {
    for o in [json!({}), json!({"checklists": "auto"})] {
        let d = t(&two(), o).draft;
        assert_eq!(
            crit(&d),
            [("a".to_string(), true), ("b".to_string(), false)]
        );
        assert_eq!(subs(&d), ["one"]);
    }
    let names = [
        "Acceptance",
        "Criteria",
        "Definition of Done",
        "DoD",
        "AC",
        "Todo",
        "Academy",
        "Packaging",
    ];
    let d = t(
        &card_with(
            names
                .iter()
                .map(|n| json!({"name": n, "checkItems": [{"name": "i", "state": "incomplete"}]}))
                .collect(),
        ),
        json!({}),
    )
    .draft;
    assert_eq!(d.tasks[0].criteria.len(), 5);
    assert_eq!(subs(&d), ["Todo: i", "Academy: i", "Packaging: i"]);
}

#[test]
fn checklists_subtasks_and_criteria_modes() {
    let d = t(&two(), json!({"checklists": "subtasks"})).draft;
    assert!(d.tasks[0].criteria.is_empty());
    assert_eq!(
        subs(&d),
        [
            "Acceptance criteria: a",
            "Acceptance criteria: b",
            "Steps: one"
        ]
    );
    let d = t(&two(), json!({"checklists": "criteria"})).draft;
    assert!(d.tasks[0].subtasks.is_empty());
    assert_eq!(
        crit(&d),
        [
            ("a".to_string(), true),
            ("b".to_string(), false),
            ("one".to_string(), true)
        ]
    );
}
