//! Ported from `results.test.ts` (the shapes) over JSON objects.

use super::*;
use serde_json::json;

fn obj(v: Value) -> Obj {
    v.as_object().unwrap().clone()
}

fn task() -> Value {
    json!({
        "id": "t1", "key": "AWM-1", "title": "T", "description": "d", "status": "todo", "priority": "p2",
        "assignedAgentId": "a1",
        "assignedAgent": {"id": "a1", "name": "bot", "lastSeenAt": "x", "stale": false},
        "deletedAt": null, "effort": null, "estimate": null, "model": null, "dueDate": null, "sprintId": null,
        "dodCheck": null, "externalRef": null, "archivedAt": null,
        "isReady": true, "blockedBy": ["t0"], "milestoneId": null,
        "subtaskCounts": {"total": 0, "done": 0}, "subtaskModels": {"opus": 0},
        "criteriaCounts": {"total": 0, "done": 0}, "childCounts": {"total": 0, "done": 0},
        "overlaps": [], "fields": {"f": 1}, "openQuestions": 0
    })
}

#[test]
fn lean_drops_the_null_fields_only() {
    let mut row = obj(
        json!({"deletedAt": null, "effort": null, "model": "opus", "title": "x", "dodCheck": null}),
    );
    lean(&mut row);
    assert_eq!(
        Value::Object(row),
        json!({"model": "opus", "title": "x", "dodCheck": null})
    );
}

#[test]
fn list_item_is_lean_and_cuts_the_description() {
    let item = list_item(&obj(task()));
    for gone in [
        "deletedAt",
        "effort",
        "dodCheck",
        "externalRef",
        "archivedAt",
        "overlaps",
        "fields",
        "criteriaCounts",
        "childCounts",
        "subtaskModels",
    ] {
        assert!(item.get(gone).is_none(), "{gone} stays");
    }
    assert_eq!(item["assignedAgent"], json!({"id": "a1", "name": "bot"}));
    assert!(item.get("descriptionTruncated").is_none());

    let mut long = obj(task());
    long.insert("description".into(), json!("x".repeat(400)));
    let item = list_item(&long);
    assert_eq!(
        item["description"].as_str().unwrap().len(),
        MCP_LIST_DESCRIPTION_CHARS
    );
    assert_eq!(item["descriptionTruncated"], true);
}

#[test]
fn js_cut_counts_utf16_units_and_never_splits_a_character() {
    assert_eq!(js_cut("abc", 2), "ab");
    assert_eq!(js_cut("a😀b", 2), "a"); // the emoji is 2 units: it does not fit in the 1 unit left
    assert_eq!(js_cut("a😀b", 3), "a😀");
    assert_eq!(js_len("a😀"), 3);
}

#[test]
fn compact_item_keeps_only_what_is_set() {
    let item = compact_list_item(&obj(task()), |id| format!("K-{id}"), |m| m.to_string());
    assert_eq!(
        Value::Object(item),
        json!({"id": "t1", "key": "AWM-1", "title": "T", "status": "todo", "priority": "p2", "assignee": "bot", "isReady": true, "blockedBy": ["K-t0"]})
    );
    let mut t = obj(task());
    t.insert("subtaskCounts".into(), json!({"total": 3, "done": 1}));
    t.insert("milestoneId".into(), json!("m1"));
    t.insert("orphaned".into(), json!(true));
    t.insert("openQuestions".into(), json!(2));
    let item = compact_list_item(&t, |id| id.into(), |_| "Release".into());
    assert_eq!(item["subtasks"], json!({"done": 1, "total": 3}));
    assert_eq!(item["milestone"], "Release");
    assert_eq!(item["orphaned"], true);
    assert_eq!(item["openQuestions"], 2);
}

fn detail() -> Obj {
    let mut d = obj(task());
    let notes: Vec<Value> = (0..30).map(|i| json!({"id": format!("n{i}")})).collect();
    let activity: Vec<Value> = (0..30)
        .map(|i| json!({"id": format!("a{i}"), "payload": {"before": 1, "keep": i}}))
        .collect();
    for (k, v) in [
        ("notes", json!("  ")),
        ("noteEntries", Value::Array(notes)),
        ("noteEntriesTotal", json!(30)),
        ("activity", Value::Array(activity)),
        (
            "questions",
            json!([{"id": "q1", "status": "open"}, {"id": "q2", "status": "cancelled"}]),
        ),
        (
            "criteria",
            json!([{"id": "c1", "text": "x", "done": false, "position": 1}]),
        ),
        (
            "subtasks",
            json!([{"id": "s1", "model": null, "title": "s"}]),
        ),
        ("children", json!([])),
        ("ancestors", json!([])),
        ("checks", json!([])),
        ("files", json!(["f"])),
    ] {
        d.insert(k.into(), v);
    }
    d
}

#[test]
fn trim_limits_activity_notes_and_questions() {
    let out = trim(&detail(), obj(json!({"Field": "v"})));
    assert_eq!(
        out["activity"].as_array().unwrap().len(),
        MCP_TASK_ACTIVITY_LIMIT
    );
    assert_eq!(out["activity"][0]["payload"], json!({"keep": 0}));
    let notes = out["noteEntries"].as_array().unwrap();
    assert_eq!((notes.len(), notes[0]["id"].as_str().unwrap()), (20, "n10"));
    assert_eq!(out["questions"], json!([{"id": "q1", "status": "open"}]));
    assert_eq!(
        out["criteria"],
        json!([{"id": "c1", "text": "x", "done": false}])
    );
    assert_eq!(out["subtasks"][0], json!({"id": "s1", "title": "s"}));
    for gone in [
        "children",
        "ancestors",
        "checks",
        "childCounts",
        "subtaskModels",
        "deletedAt",
    ] {
        assert!(out.get(gone).is_none(), "{gone}");
    }
    // custom fields by name, moved to the end like the JS rest spread
    assert_eq!(out["fields"], json!({"Field": "v"}));
    assert_eq!(out.keys().next_back().unwrap(), "fields");
    let none = trim(&detail(), Obj::new());
    assert!(none.get("fields").is_none());
}

#[test]
fn brief_task_is_an_allow_list_with_five_notes() {
    let brief = brief_task(&trim(&detail(), Obj::new()));
    assert_eq!(
        brief["noteEntries"].as_array().unwrap().len(),
        MCP_BRIEF_NOTE_ENTRIES
    );
    assert_eq!(brief["noteEntriesTotal"], 30);
    assert_eq!(brief["assignedAgent"], json!({"id": "a1", "name": "bot"}));
    assert_eq!(brief["hasNotes"], false); // blank notes
    for gone in ["notes", "activity", "files", "overlaps", "appTypeId"] {
        assert!(brief.get(gone).is_none(), "{gone}");
    }
    let full = brief_task_result(&detail(), json!([{"id": "d", "text": "t"}]), Obj::new());
    assert_eq!(full["definitionOfDone"], json!([{"id": "d", "text": "t"}]));
}

/// Every field the Rust `TaskDetail` serialises is classified: a new field must not grow the brief view unnoticed.
#[test]
fn every_task_detail_field_is_classified() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../awm-shared/contract/schemas.json")).unwrap();
    let props = schema["TaskDetail"]["properties"].as_object().unwrap();
    let missing: Vec<_> = props
        .keys()
        .filter(|k| !BRIEF_FIELDS.iter().any(|(f, _)| f == k))
        .collect();
    assert!(
        missing.is_empty(),
        "unclassified TaskDetail fields: {missing:?}"
    );
}

#[test]
fn a_huge_task_result_is_cut_to_the_cap_and_says_so() {
    let row = |i: usize, k: &str| json!({"id": format!("n{i}"), k: "x".repeat(20_000)});
    let mut d = obj(task());
    for (list, k) in [
        ("noteEntries", "body"),
        ("subtasks", "notes"),
        ("activity", "p"),
    ] {
        d.insert(list.into(), (0..20).map(|i| row(i, k)).collect());
    }
    let mut out = d.clone();
    cap_task_result(&mut out);
    assert!(json_len(&out) <= MCP_TASK_RESULT_CHARS);
    assert_eq!(out["truncated"], true);
    assert!(out["hint"].as_str().unwrap().contains("awm://task/t1"));
    assert_eq!(out["noteEntries"][19]["bodyTruncated"], true);
    assert_eq!(out["subtasks"].as_array().unwrap().len(), 20);

    // Too many entries to fit even when clipped: the oldest note entries go, the newest stays.
    d.insert(
        "noteEntries".into(),
        (0..400).map(|i| row(i, "body")).collect(),
    );
    let mut out = d;
    cap_task_result(&mut out);
    assert!(json_len(&out) <= MCP_TASK_RESULT_CHARS);
    let notes = out["noteEntries"].as_array().unwrap();
    assert_eq!(notes.last().unwrap()["id"], "n399");
    assert!(notes.len() < 400);

    let mut small = obj(task());
    cap_task_result(&mut small);
    assert_eq!(small, obj(task()));
}

#[test]
fn status_view_has_a_null_assignee_when_unassigned() {
    let mut t = obj(task());
    assert_eq!(status_view(&t)["assignee"], "bot");
    t.insert("assignedAgent".into(), Value::Null);
    assert_eq!(status_view(&t)["assignee"], Value::Null);
}

#[test]
fn acks_are_slim() {
    let entry: NoteEntry = serde_json::from_value(json!({
        "id": "n1", "taskId": "t1", "subtaskId": null, "body": "b", "agentId": null, "agentName": null,
        "userId": null, "userName": null, "createdAt": "x"
    }))
    .unwrap();
    assert_eq!(
        note_ack(&entry),
        json!({"ok": true, "taskId": "t1", "noteEntryId": "n1"})
    );
    let mut with_sub = entry.clone();
    with_sub.subtask_id = Some("s1".into());
    assert_eq!(note_ack(&with_sub)["subtaskId"], "s1");

    let links: LinksResult = serde_json::from_value(json!({
        "taskId": "t1", "subtaskId": null, "files": ["a", "b"], "commits": ["c"], "prs": [],
        "added": {"files": ["b"], "commits": []}
    }))
    .unwrap();
    assert_eq!(
        links_ack(&links),
        json!({"ok": true, "taskId": "t1", "added": {"files": 1, "commits": 0}, "total": {"files": 2, "commits": 1, "prs": 0}})
    );

    let c: Criterion = serde_json::from_value(json!({
        "id": "c1", "taskId": "t1", "text": "x", "done": true, "position": 1, "createdAt": "a", "updatedAt": "b"
    }))
    .unwrap();
    assert_eq!(
        criterion_ack(&c, 2),
        json!({"ok": true, "taskId": "t1", "criterion": {"id": "c1", "text": "x", "done": true}, "criteriaOpen": 2})
    );
}
