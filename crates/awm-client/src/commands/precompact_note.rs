//! `precompact-note.mjs`: a note with the latest TodoWrite snapshot on the current task before a compaction.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::env::{debug, read_text};
use crate::outbox::send_or_queue;
use crate::state::{load_state, load_subagent};
use crate::subagent::{session_actor, subagent_files};
use crate::{hook, js};

const MAX_TODOS: usize = 60;
/// AddNoteInput.text max is 20000.
const MAX_TEXT: usize = 19000;

/// `input.todos` of the last TodoWrite tool_use in a JSONL transcript.
fn last_todos(path: &str) -> Option<Vec<Value>> {
    if path.is_empty() {
        return None;
    }
    let Some(raw) = read_text(path) else {
        debug("transcript unreadable");
        return None;
    };
    for line in raw.split('\n').rev() {
        if !line.contains("\"TodoWrite\"") {
            continue;
        }
        let Some(entry) = js::parse(line) else {
            continue;
        };
        let Some(content) = entry["message"]["content"].as_array() else {
            continue;
        };
        let todos = content.iter().rev().find_map(|block| {
            (block["type"] == "tool_use" && block["name"] == "TodoWrite")
                .then(|| block["input"]["todos"].as_array())
                .flatten()
        });
        if todos.is_some() {
            return todos.cloned();
        }
    }
    None
}

/// The TaskCreate / TaskUpdate titles and statuses todo-sync tracked, in task number order.
fn tracked_todos(state: &Map<String, Value>) -> Vec<Value> {
    let Some(titles) = js::get(state, "claudeTasks").as_object() else {
        return Vec::new();
    };
    let statuses = js::get(state, "claudeTaskStatus");
    let mut ids: Vec<&String> = titles.keys().collect();
    ids.sort_by(|a, b| {
        let number = |s: &str| s.parse::<f64>().unwrap_or(f64::MAX);
        number(a).total_cmp(&number(b))
    });
    ids.into_iter()
        .map(|id| {
            let status = statuses.get(id).filter(|s| js::truthy(s)).cloned();
            json!({"content": titles[id], "status": status.unwrap_or_else(|| "pending".into())})
        })
        .collect()
}

fn todo_line(todo: &Value) -> String {
    let mark = match todo["status"].as_str() {
        Some("completed") => "[x]",
        Some("in_progress") => "[~]",
        _ => "[ ]",
    };
    let content = &todo["content"];
    let content = if js::truthy(content) {
        js::string(content)
    } else {
        String::new()
    };
    format!("- {mark} {}", js::trim(&content))
}

pub fn run() -> ExitCode {
    hook::run("precompact-note", |input| {
        let session_id = input["session_id"].as_str().unwrap_or_default();
        let state = load_state(session_id);
        let agent_id = input["agent_id"].as_str().unwrap_or_default();
        if js::truthy(&input["agent_id"]) && load_subagent(session_id, agent_id).is_none() {
            return Ok(());
        }
        let actor = session_actor(input, &state);
        let Some(task_id) = actor.task_id.filter(|id| !id.is_empty()) else {
            return Ok(());
        };

        // The tracked titles are the main session's: not used inside a subagent.
        let transcript = if actor.in_subagent {
            subagent_files(input)
                .map(|f| f.transcript)
                .unwrap_or_default()
        } else {
            input["transcript_path"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        };
        let mut todos = last_todos(&transcript).unwrap_or_default();
        if !actor.in_subagent && todos.is_empty() {
            todos = tracked_todos(&state);
        }
        let trigger = if js::truthy(&input["trigger"]) {
            js::string(&input["trigger"])
        } else {
            "auto".to_owned()
        };
        let at = js::to_iso(js::now_ms());
        let mut text = format!("Context compaction ({trigger}) at {at}.");
        if !todos.is_empty() {
            let list: Vec<String> = todos.iter().take(MAX_TODOS).map(todo_line).collect();
            text = format!("{text}\nTodo snapshot:\n{}", list.join("\n"));
            if todos.len() > MAX_TODOS {
                text = format!("{text}\n- … {} more", todos.len() - MAX_TODOS);
            }
        }

        let mut body = Map::from_iter([("text".to_owned(), js::slice(&text, MAX_TEXT).into())]);
        if let Some(subtask) = actor.subtask_id.filter(|id| !id.is_empty()) {
            body.insert("subtaskId".to_owned(), subtask.into());
        }
        send_or_queue(
            "POST",
            &format!("/api/tasks/{}/notes", js::encode_uri_component(&task_id)),
            body.into(),
            actor.agent_id.as_deref().unwrap_or_default(),
            session_id,
        )?;
        Ok(())
    })
}
