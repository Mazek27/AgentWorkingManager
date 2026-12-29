//! `path-guard.mjs`: PostToolUse on file edits. Advisory warning when the edited file lies under a path reserved by
//! another open task of the project. Never blocks, fail-open.

use std::io::Write;
use std::process::ExitCode;

use serde_json::json;

use crate::hook::{self, emit};
use crate::js;
use crate::paths::{cached_reservations, find_conflict, repo_relative_path};
use crate::state::load_state;
use crate::subagent::{session_actor, text_of};
use crate::text::template;

pub fn run() -> ExitCode {
    hook::run("path-guard", |input| {
        let session_id = text_of(input, "session_id");
        if session_id.is_empty() {
            return Ok(());
        }
        let tool_input = &input["tool_input"];
        let file = [&tool_input["file_path"], &tool_input["notebook_path"]]
            .into_iter()
            .find(|v| js::truthy(v))
            .and_then(|v| v.as_str());
        let state = load_state(session_id);
        let project = js::get(&state, "projectId");
        let Some(file) = file.filter(|_| js::truthy(project)) else {
            return Ok(());
        };
        let Some(rel) = repo_relative_path(file, text_of(input, "cwd")) else {
            return Ok(());
        };
        let own = session_actor(input, &state).task_id.unwrap_or_default();
        let list = cached_reservations(session_id, &js::string(project), js::now_ms());
        let Some(hit) = find_conflict(&rel, &list, &own) else {
            return Ok(());
        };
        let key = if js::truthy(&hit["taskKey"]) {
            &hit["taskKey"]
        } else {
            &hit["taskId"]
        };
        let text = format!(
            "AWM: {rel} is reserved by {} ({}); coordinate before editing.",
            template(Some(key)),
            template(hit.get("pattern")),
        );
        // Not eprintln!: it panics when stderr is closed.
        let _ = writeln!(std::io::stderr(), "{text}");
        emit(
            &json!({ "hookSpecificOutput": { "hookEventName": "PostToolUse", "additionalContext": text } }),
        );
        Ok(())
    })
}
