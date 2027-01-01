//! The tools of AWM-750 end to end through the call wrapper (`wrapper::call_tool`) over a test database. Ported
//! from the task / subtask / criteria / note cases of `mcp.test.ts` that the parity scenarios cannot reach
//! (`restore_task` of a trashed task needs a REST delete, `related` needs search).

use crate::mcp::McpCaller;
use crate::mcp::registry::registry;
use crate::mcp::results::MCP_RESULT_CHARS;
use crate::mcp::wrapper::call_tool;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::subtasks::SubtasksService;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

async fn services() -> Arc<Services> {
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    Services::new(ServiceContext::new(db, EventBus::new())).start()
}

struct Out {
    error: bool,
    data: Value,
    text: String,
}

async fn call(s: &Arc<Services>, name: &str, args: Value) -> Out {
    let r = call_tool(
        s.clone(),
        McpCaller::default(),
        registry().get(name).cloned(),
        name,
        args.as_object().cloned(),
        CancellationToken::new(),
    )
    .await;
    let text = r
        .content
        .iter()
        .filter_map(|c| c.as_text().map(|t| t.text.clone()))
        .next()
        .unwrap_or_default();
    Out {
        error: r.is_error == Some(true),
        data: r
            .structured_content
            .or_else(|| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null),
        text,
    }
}

async fn ok(s: &Arc<Services>, name: &str, args: Value) -> Value {
    let o = call(s, name, args).await;
    assert!(!o.error, "{name} failed: {}", o.text);
    o.data
}

/// A registered agent, its project and a board with three tasks.
async fn board(s: &Arc<Services>) -> (String, String, Vec<String>) {
    let reg = ok(
        s,
        "register_agent",
        json!({"name": "a", "project": "Tools Project"}),
    )
    .await;
    let agent = reg["agentCredential"]
        .as_str()
        .or(reg["agentId"].as_str())
        .unwrap()
        .to_owned();
    let project = reg["projectId"].as_str().unwrap().to_owned();
    let made = ok(
        s,
        "create_tasks",
        json!({"agentId": agent, "tasks": [
            {"key": "one", "title": "One", "subtasks": ["Step"]},
            {"key": "two", "title": "Two", "blockedBy": ["one"]},
            {"title": "Three"},
        ]}),
    )
    .await;
    let ids = made["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap().to_owned())
        .collect();
    (agent, project, ids)
}

#[tokio::test]
async fn get_task_status_view_and_task_ids() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let id = &ids[2];
    let titles: Vec<String> = (0..10).map(|i| format!("Step number {i}")).collect();
    let added = ok(
        &s,
        "add_subtasks",
        json!({"taskId": id, "titles": titles, "agentId": agent}),
    )
    .await;
    for i in 0..20 {
        let text = format!("note {i} {}", "x".repeat(200));
        ok(
            &s,
            "add_note",
            json!({"taskId": id, "text": text, "agentId": agent}),
        )
        .await;
    }
    let before = call(&s, "get_task", json!({"taskId": id, "view": "status"})).await;
    assert!(before.text.len() < 1000, "{}", before.text.len());
    let before = before.data;
    let keys: Vec<&String> = before.as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "id",
            "key",
            "status",
            "assignee",
            "subtaskCounts",
            "openQuestions",
            "updatedAt"
        ]
    );
    assert_eq!(before["subtaskCounts"]["total"], 10);

    // A subtask write that leaves the task row alone still moves updatedAt.
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let sub = added["subtasks"][0]["id"]
        .as_str()
        .or(added["subtaskIds"][0].as_str())
        .unwrap()
        .to_owned();
    ok(
        &s,
        "update_subtask",
        json!({"subtaskId": sub, "model": "haiku", "agentId": agent}),
    )
    .await;
    let after = ok(&s, "get_task", json!({"taskId": id, "view": "status"})).await;
    assert!(after["updatedAt"].as_str() > before["updatedAt"].as_str());

    let many = ok(
        &s,
        "get_task",
        json!({"taskIds": [ids[0], before["key"]], "view": "status"}),
    )
    .await;
    assert_eq!(many["tasks"][0]["id"], ids[0]);
    assert_eq!(many["tasks"][1], after);

    for (args, want) in [
        (json!({"view": "status"}), "missing required argument"),
        (json!({"taskIds": [id]}), "needs view"),
        (
            json!({"taskIds": [id], "taskId": id, "view": "status"}),
            "not both",
        ),
        (json!({"taskIds": vec![id; 21], "view": "status"}), "1..=20"),
        (
            json!({"taskIds": [id, "nope"], "view": "status"}),
            "not found",
        ),
    ] {
        let o = call(&s, "get_task", args).await;
        assert!(o.error && o.text.contains(want), "{want}: {}", o.text);
    }
}

#[tokio::test]
async fn get_task_wait_for_change() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let id = &ids[2];
    let before = ok(&s, "get_task", json!({"taskId": id, "view": "status"})).await;
    assert!(before.get("timedOut").is_none());
    let since = &before["updatedAt"];

    // No change: the current status with timedOut (view omitted = status).
    let r = ok(
        &s,
        "get_task",
        json!({"taskId": id, "waitForChange": {"since": since, "timeoutSec": 0}, "agentId": agent}),
    )
    .await;
    let mut want = before.clone();
    want["timedOut"] = json!(true);
    assert_eq!(r, want);

    // taskIds: one of them changes while the call waits.
    let (s2, id2) = (s.clone(), id.clone());
    let all = ok(&s, "get_task", json!({"taskIds": ids, "view": "status"})).await;
    let newest = all["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["updatedAt"].as_str().unwrap().to_owned())
        .max();
    let args = json!({"taskIds": ids, "view": "status", "waitForChange": {"since": newest}});
    let wait = tokio::spawn(async move { ok(&s2, "get_task", args).await });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(!wait.is_finished());
    ok(
        &s,
        "update_task",
        json!({"taskId": id2, "status": "in_progress", "agentId": agent}),
    )
    .await;
    let r = tokio::time::timeout(std::time::Duration::from_secs(1), wait)
        .await
        .expect("woke within a second")
        .unwrap();
    assert_eq!(r["timedOut"], false);
    assert_eq!(r["tasks"].as_array().unwrap().len(), 3);
    assert_eq!(r["tasks"][2]["status"], "in_progress");

    for (args, want) in [
        (
            json!({"taskId": id, "view": "brief", "waitForChange": {"since": since}}),
            "omit view",
        ),
        (
            json!({"taskId": id, "waitForChange": {"since": "soon"}}),
            "ISO timestamp",
        ),
        (
            json!({"taskId": id, "waitForChange": {}}),
            "missing field `since`",
        ),
        (
            json!({"taskId": id, "waitForChange": {"since": since, "timeout": 1}}),
            "unknown field `timeout`",
        ),
        (
            json!({"taskId": id, "waitForChange": {"since": since, "timeoutSec": "x"}}),
            "expected int, received string at waitForChange.timeoutSec",
        ),
    ] {
        let o = call(&s, "get_task", args).await;
        assert!(o.error && o.text.contains(want), "{want}: {}", o.text);
    }
}

#[tokio::test]
async fn relations_clone_and_subtask_restore() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let (a, b) = (&ids[0], &ids[2]);
    let linked = ok(
        &s,
        "link_tasks",
        json!({"taskId": a, "kind": "relates", "targets": [b], "agentId": agent}),
    )
    .await;
    assert_eq!(linked["added"], 1);
    let unlinked = ok(
        &s,
        "unlink_tasks",
        json!({"taskId": a, "targets": [b], "agentId": agent}),
    )
    .await;
    assert_eq!(unlinked["removed"], 1);
    let copy = ok(&s, "clone_task", json!({"taskId": a, "agentId": agent})).await;
    assert_eq!(copy["title"], "Copy: One");
    assert_eq!(copy["status"], "todo");
    // A trashed subtask comes back with its task's result.
    let sub = ok(&s, "get_task", json!({"taskId": a})).await["subtasks"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    s.get::<SubtasksService>()
        .delete(&sub, &Actor::default())
        .await
        .unwrap();
    let restored = ok(
        &s,
        "restore_task",
        json!({"taskId": a, "subtaskId": sub, "agentId": agent}),
    )
    .await;
    assert_eq!(restored["subtasks"][0]["id"], sub);
    assert!(call(&s, "restore_task", json!({"taskId": a})).await.error);
}

#[tokio::test]
async fn bulk_update_and_release_name_the_task_or_fail_all_or_nothing() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let r = ok(
        &s,
        "update_task",
        json!({"taskIds": [ids[0], ids[2]], "priority": "p1", "agentId": agent}),
    )
    .await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["results"].as_array().unwrap().len(), 2);
    let bad = call(
        &s,
        "update_task",
        json!({"taskIds": [ids[0], "doesnotexist1"], "priority": "p3", "agentId": agent}),
    )
    .await;
    assert!(bad.error);
    // Nothing of the failed batch was written.
    assert_eq!(
        ok(&s, "get_task", json!({"taskId": ids[0]})).await["priority"],
        "p1"
    );
    let both = call(
        &s,
        "update_task",
        json!({"taskId": ids[0], "taskIds": [ids[2]], "agentId": agent}),
    )
    .await;
    assert!(both.text.contains("pass taskId or taskIds, not both"));
    let none = call(&s, "update_task", json!({"agentId": agent})).await;
    assert!(none.text.contains("missing required argument \"taskId\""));
    let released = ok(
        &s,
        "release_task",
        json!({"taskIds": [ids[2]], "agentId": agent}),
    )
    .await;
    assert_eq!(released["ok"], true);
}

#[tokio::test]
async fn bulk_task_ids_refuse_an_agent_of_another_project() {
    let s = services().await;
    let (_, _, ids) = board(&s).await;
    let other = ok(
        &s,
        "register_agent",
        json!({"name": "b", "project": "Other Project"}),
    )
    .await;
    let other = other["agentCredential"]
        .as_str()
        .or(other["agentId"].as_str())
        .unwrap()
        .to_owned();
    for tool in ["update_task", "release_task"] {
        let r = call(
            &s,
            tool,
            json!({"taskIds": [ids[0]], "priority": "p1", "agentId": other}),
        )
        .await;
        assert!(r.error, "{tool}: {}", r.text);
    }
}

#[tokio::test]
async fn finishing_without_a_handoff_hints_and_warns() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    ok(
        &s,
        "add_criteria",
        json!({"taskId": ids[2], "texts": ["It works"], "agentId": agent}),
    )
    .await;
    ok(
        &s,
        "claim_task",
        json!({"taskId": ids[2], "agentId": agent}),
    )
    .await;
    let r = ok(
        &s,
        "update_task",
        json!({"taskId": ids[2], "status": "done", "agentId": agent}),
    )
    .await;
    assert_eq!(
        r["hint"],
        "Task done without a handoff. Call update_task with summary {changed, files, remaining}."
    );
    assert!(
        r["criteriaWarning"]
            .as_str()
            .unwrap()
            .starts_with("1/1 acceptance criteria not ticked: It works.")
    );
}

#[tokio::test]
async fn typed_handoff_lists_come_back_from_get_task() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let summary = json!({"changed": "c", "followUps": [], "ownerActions": [{"text": "pay"}], "notVerified": ["n"]});
    ok(
        &s,
        "update_task",
        json!({"taskId": ids[0], "summary": summary, "agentId": agent}),
    )
    .await;
    for view in ["brief", "full"] {
        let t = ok(&s, "get_task", json!({"taskId": ids[0], "view": view})).await;
        for k in ["followUps", "ownerActions", "notVerified"] {
            assert_eq!(t["summary"][k], summary[k], "{view} {k}");
        }
    }
    let r = call(
        &s,
        "update_task",
        json!({"taskId": ids[0], "summary": {"changed": "c", "followUps": [{"title": "no why"}]}, "agentId": agent}),
    )
    .await;
    assert!(r.error && r.text.contains("why"), "{}", r.text);
}

#[tokio::test]
async fn claiming_a_held_task_answers_with_the_ready_ones() {
    let s = services().await;
    let (agent, project, ids) = board(&s).await;
    ok(
        &s,
        "claim_task",
        json!({"taskId": ids[2], "agentId": agent}),
    )
    .await;
    let other = ok(
        &s,
        "register_agent",
        json!({"name": "b", "project": "Tools Project"}),
    )
    .await["agentId"]
        .as_str()
        .unwrap()
        .to_owned();
    let held = call(
        &s,
        "claim_task",
        json!({"taskId": ids[2], "agentId": other}),
    )
    .await;
    assert!(held.error);
    assert!(held.text.starts_with("Task is held by "), "{}", held.text);
    assert!(held.data["nextReady"].is_array());
    let _ = project;
}

#[tokio::test]
async fn list_tasks_pages_and_filters_by_name() {
    let s = services().await;
    let (agent, project, ids) = board(&s).await;
    let page = ok(
        &s,
        "list_tasks",
        json!({"projectId": project, "limit": 1, "agentId": agent}),
    )
    .await;
    assert_eq!(page["total"], 3);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["tasks"][0]["id"], ids[0]);
    assert_eq!(
        page["hint"],
        "2 more matches: pass cursor=nextCursor, or filter by status, milestone, label or parentId."
    );
    let next = ok(
        &s,
        "list_tasks",
        json!({"projectId": project, "limit": 1, "cursor": page["nextCursor"]}),
    )
    .await;
    assert_eq!(next["tasks"][0]["id"], ids[1]);
    assert!(next["tasks"][0]["blockedBy"][0].is_string());
    assert!(
        call(
            &s,
            "list_tasks",
            json!({"projectId": project, "milestone": "nope"})
        )
        .await
        .error
    );
    let long = "m".repeat(80);
    ok(
        &s,
        "set_milestone",
        json!({"projectId": project, "name": long, "agentId": agent}),
    )
    .await;
    let none = ok(
        &s,
        "list_tasks",
        json!({"projectId": project, "milestone": long}),
    )
    .await;
    assert_eq!(none["total"], 0);
}

#[tokio::test]
async fn links_notes_criteria_checks_and_project_notes() {
    let s = services().await;
    let (agent, project, ids) = board(&s).await;
    let t = &ids[2];
    let empty = call(
        &s,
        "add_links",
        json!({"taskId": t, "agentId": agent, "files": []}),
    )
    .await;
    assert!(
        empty
            .text
            .starts_with("add_links: provide files, commits or prs (at least one non-empty list).")
    );
    let bad = call(
        &s,
        "add_links",
        json!({"taskId": t, "agentId": agent, "commits": ["zzz"]}),
    )
    .await;
    assert!(bad.text.ends_with("at commits[0]"), "{}", bad.text);
    let linked = ok(
        &s,
        "add_links",
        json!({"taskId": t, "agentId": agent, "commits": ["abc1234"], "files": ["src/x.ts"]}),
    )
    .await;
    assert_eq!(linked["added"], json!({"files": 1, "commits": 1}));
    let note = ok(
        &s,
        "add_note",
        json!({"taskId": t, "agentId": agent, "note": "blocked on X"}),
    )
    .await;
    assert_eq!(note["ok"], true);
    // update_criterion with a position moves the criterion; the ack counts the open ones.
    let made = ok(
        &s,
        "add_criteria",
        json!({"taskId": t, "agentId": agent, "texts": ["A", "B", "C"]}),
    )
    .await;
    let c = made["criteria"][2]["id"].as_str().unwrap();
    let ack = ok(
        &s,
        "update_criterion",
        json!({"criterionId": c, "position": 1, "agentId": agent}),
    )
    .await;
    assert_eq!(ack["criteriaOpen"], 3);
    let first = ok(&s, "get_task", json!({"taskId": t})).await["criteria"][0]["id"].clone();
    assert_eq!(first, c);
    assert_eq!(
        ok(
            &s,
            "remove_criterion",
            json!({"criterionId": c, "agentId": agent})
        )
        .await["removed"],
        c
    );
    let check = ok(
        &s,
        "report_check",
        json!({"taskId": t, "agentId": agent, "kind": "test", "status": "passed", "command": "pnpm test"}),
    )
    .await;
    assert_eq!(check["ok"], true);
    // Project notes: append, then read; an oversize text names its field.
    let set = ok(
        &s,
        "set_project_notes",
        json!({"projectId": project, "text": "Rule 1", "mode": "append", "agentId": agent}),
    )
    .await;
    assert_eq!(set["version"], 1);
    assert_eq!(
        ok(&s, "get_project_notes", json!({"projectId": project})).await["notes"],
        "Rule 1"
    );
    let big = call(
        &s,
        "set_project_notes",
        json!({"projectId": project, "text": "x".repeat(10001)}),
    )
    .await;
    assert!(big.text.ends_with("characters at text"), "{}", big.text);
}

#[tokio::test]
async fn create_hints_similar_earlier_tasks_and_list_filters_by_custom_field() {
    let s = services().await;
    let (agent, project, _) = board(&s).await;
    ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Zanzibar migration plan", "description": "move the Zanzibar tables"}),
    )
    .await;
    let second = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Zanzibar migration follow-up", "view": "full"}),
    )
    .await;
    let related = second["related"].as_array().expect("related hints");
    assert_eq!(related[0]["taskTitle"], "Zanzibar migration plan");
    // The task itself is never a hint; a task without a match has no `related` key.
    assert!(related.iter().all(|h| h["taskId"] != second["id"]));
    let lonely = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Qqq", "view": "full"}),
    )
    .await;
    assert!(lonely.get("related").is_none());

    ok(
        &s,
        "define_field",
        json!({"agentId": agent, "name": "Severity", "type": "choice", "options": ["low", "high"]}),
    )
    .await;
    ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Hot", "fields": {"Severity": "high"}}),
    )
    .await;
    let hot = ok(
        &s,
        "list_tasks",
        json!({"projectId": project, "fields": {"Severity": "high"}}),
    )
    .await;
    assert_eq!(hot["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(hot["tasks"][0]["title"], "Hot");
    let bad = call(
        &s,
        "list_tasks",
        json!({"projectId": project, "fields": {"Nope": "x"}}),
    )
    .await;
    assert!(
        bad.error && bad.text.contains("Field not found: Nope"),
        "{}",
        bad.text
    );
}

#[tokio::test]
async fn a_missing_enum_or_untyped_required_argument_is_worded_like_zod() {
    let s = services().await;
    let (agent, _, _) = board(&s).await;
    let o = call(&s, "complete_sprint", json!({"agentId": agent})).await;
    assert!(
        o.text.contains(
            "Invalid arguments for tool complete_sprint: Invalid option: expected one of"
        ) && o.text.ends_with("at openTasks"),
        "{}",
        o.text
    );
}

#[tokio::test]
async fn update_subtask_start_next_and_subtask_ids() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let added = ok(
        &s,
        "add_subtasks",
        json!({"taskId": ids[2], "titles": ["a", "b", "c", "d"], "agentId": agent}),
    )
    .await;
    let sub: Vec<String> = added["subtasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["id"].as_str().unwrap().to_owned())
        .collect();

    // The next todo after the finished one, not the first.
    let r = ok(
        &s,
        "update_subtask",
        json!({"subtaskId": sub[1], "status": "done", "startNext": true, "agentId": agent}),
    )
    .await;
    assert_eq!(r["id"], sub[1].as_str());
    assert_eq!(r["started"]["id"], sub[2].as_str());
    assert_eq!(r["started"]["status"], "in_progress");

    for bad in [
        json!({"subtaskId": sub[0], "status": "blocked", "startNext": true}),
        json!({"subtaskId": sub[0], "subtaskIds": [sub[1]], "status": "done"}),
        json!({"subtaskIds": [sub[0]], "status": "done", "notes": "x"}),
        json!({"subtaskIds": [sub[0], "doesnotexist1"], "status": "done"}),
        json!({"status": "done"}),
    ] {
        let mut args = bad.clone();
        args["agentId"] = json!(agent);
        assert!(call(&s, "update_subtask", args).await.error, "{bad}");
    }
    // A subtask of another task rolls the whole batch back.
    let other = ok(
        &s,
        "add_subtasks",
        json!({"taskId": ids[0], "titles": ["x"], "agentId": agent}),
    )
    .await;
    let mixed = call(
        &s,
        "update_subtask",
        json!({"subtaskIds": [sub[0], other["subtasks"][0]["id"]], "status": "done", "agentId": agent}),
    )
    .await;
    assert!(mixed.text.contains("one task"), "{}", mixed.text);

    // Done on the last ones wraps to the first todo (the failed calls above wrote nothing).
    let r = ok(
        &s,
        "update_subtask",
        json!({"subtaskIds": [sub[2], sub[3]], "status": "done", "startNext": true, "agentId": agent}),
    )
    .await;
    assert_eq!(r["results"].as_array().unwrap().len(), 2);
    assert_eq!(r["started"]["id"], sub[0].as_str());
    // No todo left: nothing extra.
    let r = ok(
        &s,
        "update_subtask",
        json!({"subtaskId": sub[0], "status": "done", "startNext": true, "agentId": agent}),
    )
    .await;
    assert!(r.get("started").is_none());

    let other = ok(
        &s,
        "register_agent",
        json!({"name": "b", "project": "Other Project"}),
    )
    .await;
    let other = other["agentCredential"]
        .as_str()
        .or(other["agentId"].as_str())
        .unwrap();
    let r = call(
        &s,
        "update_subtask",
        json!({"subtaskIds": [sub[0]], "status": "todo", "agentId": other}),
    )
    .await;
    assert!(r.error, "{}", r.text);
}

#[tokio::test]
async fn owner_action_is_set_over_mcp_and_left_out_while_false() {
    let s = services().await;
    let (agent, project, ids) = board(&s).await;
    let one = ok(
        &s,
        "create_task",
        json!({"projectId": project, "title": "Sign", "ownerAction": true, "agentId": agent, "view": "full"}),
    )
    .await;
    assert_eq!(one["ownerAction"], true);
    ok(
        &s,
        "create_tasks",
        json!({"projectId": project, "agentId": agent, "tasks": [{"title": "Pay", "ownerAction": true}]}),
    )
    .await;
    ok(
        &s,
        "update_task",
        json!({"taskId": ids[0], "ownerAction": true, "agentId": agent}),
    )
    .await;
    let brief = |list: Value| -> Vec<(String, Value)> {
        list["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["title"].as_str().unwrap().into(),
                    t["ownerAction"].clone(),
                )
            })
            .collect()
    };
    let got = brief(ok(&s, "list_tasks", json!({"projectId": project})).await);
    for (title, flag) in &got {
        let want = ["Sign", "Pay", "One"].contains(&title.as_str());
        assert_eq!(
            flag,
            &if want { json!(true) } else { Value::Null },
            "{title}"
        );
    }
    assert_eq!(got.len(), 5);
    let off = ok(
        &s,
        "update_task",
        json!({"taskId": ids[0], "ownerAction": false, "agentId": agent, "view": "full"}),
    )
    .await;
    assert_ne!(off["task"]["ownerAction"], true, "{off}");
    let got = brief(ok(&s, "list_tasks", json!({"projectId": project})).await);
    assert_eq!(got.iter().filter(|(_, f)| *f == json!(true)).count(), 2);
}

/// Task `t` with 10 subtasks (the first with long notes and links) and 5 long note entries.
async fn heavy(s: &Arc<Services>, agent: &str, t: &str) {
    let titles: Vec<String> = (0..10).map(|i| format!("Step {i}")).collect();
    ok(
        s,
        "add_subtasks",
        json!({"taskId": t, "subtasks": titles, "agentId": agent}),
    )
    .await;
    let sub = ok(s, "get_task", json!({"taskId": t})).await["subtasks"][0]["id"].clone();
    ok(
        s,
        "update_subtask",
        json!({"subtaskId": sub, "notes": "n".repeat(3000), "agentId": agent}),
    )
    .await;
    ok(
        s,
        "add_links",
        json!({"taskId": t, "subtaskId": sub, "files": ["src/x.ts"], "commits": ["abc1234"], "agentId": agent}),
    )
    .await;
    for _ in 0..5 {
        ok(
            s,
            "add_note",
            json!({"taskId": t, "text": "x".repeat(5000), "agentId": agent}),
        )
        .await;
    }
}

#[tokio::test]
async fn update_task_answers_with_a_status_view_unless_full() {
    let s = services().await;
    let (agent, project, ids) = board(&s).await;
    let t = &ids[2];
    heavy(&s, &agent, t).await;
    ok(&s, "claim_task", json!({"taskId": t, "agentId": agent})).await;
    let done = call(
        &s,
        "update_task",
        json!({"taskId": t, "status": "done", "agentId": agent}),
    )
    .await;
    assert!(!done.error, "{}", done.text);
    assert!(done.text.len() < 1500, "{}: {}", done.text.len(), done.text);
    let task = done.data["task"].as_object().unwrap();
    assert_eq!(
        task.keys().collect::<Vec<_>>(),
        [
            "id",
            "key",
            "projectId",
            "title",
            "status",
            "assignee",
            "subtaskCounts",
            "criteriaCounts",
            "openQuestions",
            "updatedAt"
        ]
    );
    assert_eq!(task["id"], *t);
    assert_eq!(task["projectId"], project);
    assert_eq!(task["status"], "done");
    assert_eq!(task["assignee"], "a");
    assert_eq!(task["subtaskCounts"]["total"], 10);
    assert!(done.data["hint"].is_string());

    let full = ok(
        &s,
        "update_task",
        json!({"taskId": t, "priority": "p1", "view": "full", "agentId": agent}),
    )
    .await;
    // The previous shape: the brief task, as get_task returns it (minus its Definition of Done).
    let mut want = ok(&s, "get_task", json!({"taskId": t})).await;
    want.as_object_mut().unwrap().remove("definitionOfDone");
    assert_eq!(full["task"], want);
    assert_eq!(
        full["task"]["noteEntries"][0]["body"]
            .as_str()
            .unwrap()
            .len(),
        5000
    );
}

#[tokio::test]
async fn claim_task_clips_long_notes_unless_full() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let t = &ids[2];
    heavy(&s, &agent, t).await;
    let brief = ok(&s, "claim_task", json!({"taskId": t, "agentId": agent})).await;
    assert_eq!(brief["subtasks"].as_array().unwrap().len(), 10);
    let notes = brief["noteEntries"].as_array().unwrap();
    assert_eq!(notes.len(), 5);
    for n in notes {
        assert_eq!(n["body"].as_str().unwrap().len(), 500);
        assert_eq!(n["bodyTruncated"], true);
    }
    let sub = &brief["subtasks"][0];
    assert_eq!(sub["notes"].as_str().unwrap().len(), 500);
    assert_eq!(sub["notesTruncated"], true);
    assert!(sub.get("files").is_none() && sub.get("commits").is_none());
    assert!(brief["subtasks"][1].get("notesTruncated").is_none());

    let full = ok(
        &s,
        "claim_task",
        json!({"taskId": t, "view": "full", "agentId": agent}),
    )
    .await;
    assert_eq!(full["noteEntries"][0]["body"].as_str().unwrap().len(), 5000);
    assert!(full["noteEntries"][0].get("bodyTruncated").is_none());
    let sub = &full["subtasks"][0];
    assert_eq!(sub["notes"].as_str().unwrap().len(), 3000);
    assert_eq!(sub["files"], json!(["src/x.ts"]));
    assert_eq!(sub["commits"], json!(["abc1234"]));
    assert!(full["activity"].is_array());
}

#[tokio::test]
async fn create_tools_answer_slim_unless_full() {
    let s = services().await;
    let (agent, project, _) = board(&s).await;
    let tasks: Vec<Value> = (0..5)
        .map(|i| {
            json!({"title": format!("Zanzibar migration part {i}"), "subtasks": [
                {"title": "Move the tables", "model": "sonnet"},
                {"title": "Check the data", "model": "sonnet"},
            ]})
        })
        .collect();
    let many = call(
        &s,
        "create_tasks",
        json!({"agentId": agent, "tasks": tasks}),
    )
    .await;
    assert!(!many.error, "{}", many.text);
    assert!(many.text.len() < 2000, "{}: {}", many.text.len(), many.text);
    for t in many.data["tasks"].as_array().unwrap() {
        assert!(t["id"].is_string() && t["taskKey"].is_string());
        assert_eq!(t["subtaskIds"].as_array().unwrap().len(), 2);
        assert!(t.get("related").is_none());
    }

    let one = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Zanzibar migration plan", "subtasks": ["Step"]}),
    )
    .await;
    assert_eq!(
        one.as_object().unwrap().keys().collect::<Vec<_>>(),
        [
            "id",
            "key",
            "projectId",
            "title",
            "status",
            "subtaskIds",
            "modelWarning"
        ]
    );
    assert_eq!(one["projectId"], project);
    assert_eq!(one["subtaskIds"].as_array().unwrap().len(), 1);

    let full = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "title": "Zanzibar migration again", "subtasks": ["Step"], "view": "full"}),
    )
    .await;
    assert!(full["subtasks"][0]["id"].is_string());
    assert!(full["related"].is_array() && full["modelWarning"].is_string());

    let full = ok(
        &s,
        "create_tasks",
        json!({"agentId": agent, "view": "full", "tasks": [{"title": "Zanzibar migration last"}]}),
    )
    .await;
    assert!(full["tasks"][0]["related"].is_array());
}

#[tokio::test]
async fn list_tasks_and_register_agent_results_are_capped() {
    let s = services().await;
    let (agent, project, _) = board(&s).await;
    let tasks: Vec<Value> = (0..150)
        .map(|i| json!({"title": format!("{i} {}", "t".repeat(250)), "description": "d".repeat(2_000)}))
        .collect();
    for chunk in tasks.chunks(50) {
        ok(
            &s,
            "create_tasks",
            json!({"agentId": agent, "tasks": chunk}),
        )
        .await;
    }

    for compact in [true, false] {
        let mut seen = std::collections::HashSet::new();
        let mut cursor = Value::Null;
        loop {
            let mut args = json!({"projectId": project, "limit": 200, "compact": compact});
            if !cursor.is_null() {
                args["cursor"] = cursor;
            }
            let page = ok(&s, "list_tasks", args).await;
            assert!(page.to_string().len() <= MCP_RESULT_CHARS);
            assert_eq!(page["truncated"], !page["nextCursor"].is_null());
            for t in page["tasks"].as_array().unwrap() {
                assert!(seen.insert(t["id"].as_str().unwrap().to_owned()));
            }
            cursor = page["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
            assert!(page["hint"].as_str().unwrap().contains("cursor=nextCursor"));
        }
        assert_eq!(seen.len(), 153);
    }

    let reg = ok(
        &s,
        "register_agent",
        json!({"name": "a", "project": "Tools Project"}),
    )
    .await;
    assert!(reg.to_string().len() <= MCP_RESULT_CHARS);
    assert_eq!(reg["truncated"], true);
    assert!(reg["hint"].as_str().unwrap().contains("list_tasks"));
    assert!(reg["agentId"].is_string() && reg["gates"].is_object());
    assert!(!reg["claimableTasks"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn finishing_after_an_earlier_handoff_still_reports_what_remains() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let t = &ids[2];
    ok(&s, "claim_task", json!({"taskId": t, "agentId": agent})).await;
    let saved = ok(
        &s,
        "update_task",
        json!({"taskId": t, "summary": {"changed": "x", "remaining": "follow up"}, "agentId": agent}),
    )
    .await;
    assert!(saved["task"].get("summary").is_none());
    let done = ok(
        &s,
        "update_task",
        json!({"taskId": t, "status": "done", "agentId": agent}),
    )
    .await;
    assert_eq!(done["task"]["summary"], json!({"remaining": "follow up"}));
}

#[tokio::test]
async fn dod_not_applicable_items_raise_no_dod_warning() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let task = ok(&s, "get_task", json!({"taskId": ids[2], "agentId": agent})).await;
    let dod: Vec<&str> = task["definitionOfDone"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    let na: Vec<Value> = dod
        .iter()
        .map(|id| json!({"id": id, "reason": "research only"}))
        .collect();
    ok(
        &s,
        "claim_task",
        json!({"taskId": ids[2], "agentId": agent}),
    )
    .await;
    let r = ok(
        &s,
        "update_task",
        json!({"taskId": ids[2], "status": "done", "dodNotApplicable": na, "agentId": agent}),
    )
    .await;
    assert_eq!(r.get("dodWarning"), None, "{r}");
    let after = ok(&s, "get_task", json!({"taskId": ids[2], "agentId": agent})).await;
    assert_eq!(
        after["dodCheck"]["items"][0]["notApplicable"],
        "research only"
    );
}

#[tokio::test]
async fn creating_a_near_identical_title_warns_and_still_creates() {
    let s = services().await;
    let (agent, project, _) = board(&s).await;
    let first = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "projectId": project, "title": "Add export of the task board"}),
    )
    .await;
    assert!(first["duplicateWarning"].is_null(), "{first}");

    let again = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "projectId": project, "title": "feat: add export of task board"}),
    )
    .await;
    let w = again["duplicateWarning"].as_str().unwrap();
    assert!(w.contains("Add export of the task board"), "{w}");

    let bulk = ok(
        &s,
        "create_tasks",
        json!({"agentId": agent, "projectId": project, "tasks": [
            {"title": "Rotate the webhook signing secret"},
            {"title": "Rotate webhook signing secret"}
        ]}),
    )
    .await;
    assert_eq!(bulk["tasks"].as_array().unwrap().len(), 2, "{bulk}");
    let w = bulk["duplicateWarning"].as_str().unwrap();
    assert!(w.contains("Rotate"), "{w}");
    assert!(!w.contains("export"), "older pairs are not reported: {w}");
}

#[tokio::test]
async fn criterion_ids_and_criteria_done() {
    let s = services().await;
    let (agent, _, ids) = board(&s).await;
    let t = &ids[2];
    let add =
        |task: String, texts: Value| json!({"taskId": task, "agentId": agent, "texts": texts});
    let made = ok(&s, "add_criteria", add(t.clone(), json!(["A", "B", "C"]))).await;
    let c: Vec<Value> = made["criteria"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["id"].clone())
        .collect();
    let other = ok(&s, "add_criteria", add(ids[0].clone(), json!(["X"]))).await;
    let x = other["criteria"][0]["id"].clone();

    let r = ok(
        &s,
        "update_criterion",
        json!({"criterionIds": [c[0], c[1], c[0]], "done": true, "agentId": agent}),
    )
    .await;
    assert_eq!(r["taskId"], t.as_str());
    assert_eq!(
        r["criteria"],
        json!([{"id": c[0], "done": true}, {"id": c[1], "done": true}])
    );
    assert_eq!(r["criteriaOpen"], 1);

    for bad in [
        json!({"criterionId": c[0], "criterionIds": [c[1]], "done": false}),
        json!({"criterionIds": [c[0]]}),
        json!({"criterionIds": [], "done": false}),
        json!({"criterionIds": [c[0]], "done": false, "text": "y"}),
        json!({"criterionIds": [c[0], x], "done": false}),
        json!({"criterionIds": [c[0], "doesnotexist1"], "done": false}),
    ] {
        let mut args = bad.clone();
        args["agentId"] = json!(agent);
        assert!(call(&s, "update_criterion", args).await.error, "{bad}");
    }
    let missing = call(&s, "update_criterion", json!({"done": true})).await;
    assert!(
        missing.text.contains(
            "Input validation error: update_criterion: missing required argument \"criterionId\""
        ),
        "{}",
        missing.text
    );

    for bad in [
        json!({"taskId": t, "status": "done", "criteriaDone": [c[2], x]}),
        json!({"taskIds": [t], "status": "done", "criteriaDone": [c[2]]}),
    ] {
        let mut args = bad.clone();
        args["agentId"] = json!(agent);
        assert!(call(&s, "update_task", args).await.error, "{bad}");
    }
    // The failed calls wrote nothing.
    let task = ok(&s, "get_task", json!({"taskId": t, "view": "full"})).await;
    let done: Vec<bool> = task["criteria"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["done"] == true)
        .collect();
    assert_eq!(done, [true, true, false], "{task}");
    assert_eq!(task["status"], "todo");

    let r = ok(
        &s,
        "update_task",
        json!({"taskId": t, "status": "done", "criteriaDone": [c[2]], "agentId": agent}),
    )
    .await;
    assert!(r.get("criteriaWarning").is_none(), "{r}");
    assert_eq!(
        r["task"]["criteriaCounts"],
        json!({"total": 3, "done": 3}),
        "{r}"
    );

    let foreign = ok(
        &s,
        "register_agent",
        json!({"name": "b", "project": "Other Project"}),
    )
    .await;
    let foreign = foreign["agentCredential"]
        .as_str()
        .or(foreign["agentId"].as_str())
        .unwrap();
    for (tool, args) in [
        (
            "update_criterion",
            json!({"criterionIds": [c[0]], "done": false, "agentId": foreign}),
        ),
        (
            "update_task",
            json!({"taskId": t, "criteriaDone": [c[0]], "agentId": foreign}),
        ),
    ] {
        assert!(call(&s, tool, args).await.error, "{tool}");
    }
}

#[tokio::test]
async fn assign_false_creates_unassigned_tasks_in_the_callers_project() {
    let s = services().await;
    let (agent, project, _) = board(&s).await;
    let one = ok(
        &s,
        "create_task",
        json!({"agentId": agent, "assign": false, "title": "Follow-up"}),
    )
    .await;
    let many = ok(
        &s,
        "create_tasks",
        json!({"agentId": agent, "assign": false, "tasks": [{"title": "A"}, {"title": "B"}]}),
    )
    .await;
    for id in [&one["id"], &many["tasks"][0]["id"], &many["tasks"][1]["id"]] {
        let t = ok(&s, "get_task", json!({"taskId": id})).await;
        assert_eq!(t["projectId"], project.as_str());
        assert!(t["assignedAgentId"].is_null(), "{t}");
    }
    ok(
        &s,
        "set_milestone",
        json!({"projectId": project, "name": "v1"}),
    )
    .await;
    let o = call(
        &s,
        "create_tasks",
        json!({"agentId": agent, "assign": false, "tasks": [{"title": "C", "milestone": "nope"}]}),
    )
    .await;
    assert!(
        o.error && o.text.contains("Milestone not found: nope (available: v1)"),
        "{}",
        o.text
    );
}

/// CONTRACT "Workers": an MCP call is an agent's, also without `agentId`: it cannot add a worker's marker label.
#[tokio::test]
async fn a_call_without_an_agent_id_cannot_add_a_marker_label() {
    let s = services().await;
    let (_, project, tasks) = board(&s).await;
    ok(
        &s,
        "set_label",
        json!({"projectId": project, "name": "ready-for-agent"}),
    )
    .await;
    s.get::<awm_core::services::workers::WorkersService>()
        .register(
            serde_json::from_value(json!({"project": project, "host": "h", "slot": 1, "version": "1", "label": "ready-for-agent"}))
                .unwrap(),
        )
        .await
        .unwrap();
    for (tool, args) in [
        (
            "create_task",
            json!({"projectId": project, "title": "x", "labels": ["ready-for-agent"]}),
        ),
        (
            "update_task",
            json!({"taskId": tasks[0], "labels": ["ready-for-agent"]}),
        ),
    ] {
        let o = call(&s, tool, args).await;
        assert!(
            o.error && o.text.contains("is the marker label of a worker"),
            "{tool}: {}",
            o.text
        );
    }
}
