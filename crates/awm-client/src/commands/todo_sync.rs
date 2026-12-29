//! `todo-sync.mjs`: PostToolUse on TodoWrite / TaskCreate / TaskUpdate. Mirrors Claude's own task list onto the current
//! AWM task's subtasks; an unreachable board queues the sync in the outbox. Skipped inside a subagent.

use std::process::ExitCode;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use super::pause_gate::cwd_of;
use crate::api::Error;
use crate::hook::{self, emit};
use crate::js;
use crate::outbox::{Outcome, send_or_queue};
use crate::settings::hook_enabled;
use crate::state::{load_state, save_state, spread};
use crate::steps::track_subtask_transitions;
use crate::subagent::text_of;
use crate::transcript::synced_transitions;

const MAX_ITEMS: usize = 100;
const MAX_TITLE: usize = 300;

/// `STATUS_MAP[status] || 'todo'`.
fn board_status(status: &Value) -> &'static str {
    match status.as_str() {
        Some("in_progress") => "in_progress",
        Some("completed") => "done",
        _ => "todo",
    }
}

fn title(v: &Value) -> String {
    if !js::truthy(v) {
        return String::new();
    }
    js::slice(js::trim(&js::string(v)), MAX_TITLE)
}

/// Claude's numeric task id from a TaskCreate response (a "Task #3 created ..." text or a structured object).
fn created_task_id(resp: &Value) -> Option<String> {
    static DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new("#([0-9]+)").expect("regex"));
    if resp.is_object() || resp.is_array() {
        let task = &resp["task"];
        let t = if task.is_object() || task.is_array() {
            task
        } else {
            resp
        };
        if !t["id"].is_null() {
            let id = js::string(&t["id"]);
            if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
                return Some(id);
            }
        }
    }
    let text = match resp {
        Value::String(s) => s.clone(),
        Value::Null => "\"\"".to_owned(),
        other => js::stringify(other),
    };
    DIGITS.captures(&text).map(|c| c[1].to_owned())
}

fn map_of(state: &Map<String, Value>, key: &str) -> Map<String, Value> {
    spread(js::get(state, key).clone()).unwrap_or_default()
}

/// Records Claude's task `n` in the state.
fn remember(
    session_id: &str,
    state: &Map<String, Value>,
    n: &str,
    subject: &str,
    status: Value,
) -> Result<(), Error> {
    let mut tasks = map_of(state, "claudeTasks");
    tasks.insert(n.to_owned(), subject.into());
    let mut statuses = map_of(state, "claudeTaskStatus");
    statuses.insert(n.to_owned(), status);
    save_state(
        session_id,
        Map::from_iter([
            ("claudeTasks".to_owned(), tasks.into()),
            ("claudeTaskStatus".to_owned(), statuses.into()),
        ]),
    )?;
    Ok(())
}

/// The sync items of this tool call, recording Claude task titles / statuses in state. Empty = nothing to sync.
fn items_for(input: &Value, session_id: &str) -> Result<Vec<Value>, Error> {
    let state = load_state(session_id);
    let args = &input["tool_input"];
    let item = |title: String, status: &str| json!({ "title": title, "status": status });
    match text_of(input, "tool_name") {
        "TaskCreate" => {
            let subject = title(&args["subject"]);
            if subject.is_empty() {
                return Ok(Vec::new());
            }
            if let Some(n) = created_task_id(&input["tool_response"]) {
                remember(session_id, &state, &n, &subject, "pending".into())?;
            }
            Ok(vec![item(subject, "todo")])
        }
        "TaskUpdate" => {
            let n = match &args["taskId"] {
                Value::Null => String::new(),
                id => js::string(id),
            };
            let mut tasks = map_of(&state, "claudeTasks");
            let mut statuses = map_of(&state, "claudeTaskStatus");
            if args["status"] == "deleted" {
                // No board change; just drop it from the snapshot precompact-note uses.
                if !n.is_empty() && tasks.shift_remove(&n).is_some() {
                    statuses.shift_remove(&n);
                    save_state(
                        session_id,
                        Map::from_iter([
                            ("claudeTasks".to_owned(), tasks.into()),
                            ("claudeTaskStatus".to_owned(), statuses.into()),
                        ]),
                    )?;
                }
                return Ok(Vec::new());
            }
            let mut subject = title(&args["subject"]);
            if subject.is_empty() {
                subject = title(js::get(&tasks, &n));
            }
            if subject.is_empty() {
                return Ok(Vec::new());
            }
            let status = [&args["status"], js::get(&statuses, &n)]
                .into_iter()
                .find(|v| js::truthy(v))
                .cloned()
                .unwrap_or_else(|| "pending".into());
            let mapped = board_status(&status);
            if !n.is_empty() {
                remember(session_id, &state, &n, &subject, status)?;
            }
            Ok(vec![item(subject, mapped)])
        }
        // TodoWrite: the full list.
        _ => Ok(args["todos"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|t| (title(&t["content"]), board_status(&t["status"])))
            .filter(|(title, _)| !title.is_empty())
            .take(MAX_ITEMS)
            .map(|(title, status)| item(title, status))
            .collect()),
    }
}

fn context(text: String) {
    emit(
        &json!({ "hookSpecificOutput": { "hookEventName": "PostToolUse", "additionalContext": text } }),
    );
}

pub fn run() -> ExitCode {
    hook::run("todo-sync", |input| {
        if !hook_enabled(&cwd_of(input), "todoSync") {
            return Ok(());
        }
        let session_id = text_of(input, "session_id");
        if session_id.is_empty() || js::truthy(&input["agent_id"]) {
            return Ok(());
        }
        let items = items_for(input, session_id)?;
        let state = load_state(session_id); // re-read: items_for may have saved

        let task = js::get(&state, "taskId");
        if !js::truthy(task) {
            if !js::truthy(js::get(&state, "tipShown")) {
                save_state(
                    session_id,
                    Map::from_iter([("tipShown".to_owned(), true.into())]),
                )?;
                context(
                    "Tip: create an AWM task (create_task) so your todos are mirrored to the board."
                        .to_owned(),
                );
            }
            return Ok(());
        }
        if items.is_empty() {
            return Ok(());
        }

        let task = js::string(task);
        let items = Value::Array(items);
        let sent = send_or_queue(
            "PUT",
            &format!(
                "/api/tasks/{}/subtasks/sync",
                js::encode_uri_component(&task)
            ),
            json!({ "items": items }),
            js::get(&state, "agentId").as_str().unwrap_or_default(),
            session_id,
        );
        match sent {
            Ok(Outcome::Sent(result)) => {
                track_subtask_transitions(
                    session_id,
                    &synced_transitions(&items, &result),
                    text_of(input, "transcript_path"),
                    js::now_ms(),
                )?;
            }
            Ok(Outcome::Queued(_)) => {}
            Err(err) => {
                // Task deleted on the board: forget it so we stop syncing into the void.
                if err.status() == Some(404) {
                    save_state(
                        session_id,
                        Map::from_iter([
                            ("taskId".to_owned(), Value::Null),
                            ("taskTitle".to_owned(), Value::Null),
                        ]),
                    )?;
                }
                // Task not ready (a blockedBy task is not done): tell the agent once per task; keep the task.
                if err.status() != Some(409) {
                    return Err(err);
                }
                if js::get(&state, "waitWarnedTaskId") != js::get(&state, "taskId") {
                    save_state(
                        session_id,
                        Map::from_iter([(
                            "waitWarnedTaskId".to_owned(),
                            js::get(&state, "taskId").clone(),
                        )]),
                    )?;
                    context(format!(
                        "AWM: task #{task} is waiting on unfinished dependencies; subtasks were not synced. Finish the blocking tasks or pick a ready one."
                    ));
                }
            }
        }
        Ok(())
    })
}
