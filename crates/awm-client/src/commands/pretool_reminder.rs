//! `pretool-reminder.mjs`: PreToolUse reminder before a `git commit`, and a one-time tip at the first file edit without
//! a task. No network, never blocks: the output is only `additionalContext`.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use super::pause_gate::cwd_of;
use crate::agents::cached_control;
use crate::api::Error;
use crate::git_command::is_git_commit;
use crate::hook::{self, emit};
use crate::js;
use crate::settings::hook_enabled;
use crate::state::{load_state, load_subagent, save_state, save_subagent};
use crate::subagent::{session_actor, text_of};

const EDIT_TOOLS: [&str; 4] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

fn context(text: String) {
    emit(
        &json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "additionalContext": text } }),
    );
}

fn controlled(input: &Value, state: &Map<String, Value>) -> bool {
    let agent_id = session_actor(input, state).agent_id.unwrap_or_default();
    cached_control(state, &agent_id, js::now_ms(), i64::MAX)
        .flatten()
        .is_some()
}

fn save(session_id: &str, key: &str, value: Value) -> Result<(), Error> {
    save_state(session_id, Map::from_iter([(key.to_owned(), value)]))?;
    Ok(())
}

pub fn run() -> ExitCode {
    hook::run("pretool-reminder", |input| {
        let session_id = text_of(input, "session_id");
        if session_id.is_empty() {
            return Ok(());
        }
        let subagent = text_of(input, "agent_id");
        if EDIT_TOOLS.contains(&text_of(input, "tool_name")) {
            if !subagent.is_empty() {
                return Ok(());
            }
            let state = load_state(session_id);
            let has = |key| js::truthy(js::get(&state, key));
            if has("taskId") || !has("agentId") || has("editTipShown") || controlled(input, &state)
            {
                return Ok(());
            }
            save(session_id, "editTipShown", true.into())?;
            context(
                "AWM: no task claimed — claim_task or create_task (/awm:awm-plan) before changing code."
                    .to_owned(),
            );
            return Ok(());
        }
        if !hook_enabled(&cwd_of(input), "commitReminder") {
            return Ok(());
        }
        if !input["tool_input"]["command"]
            .as_str()
            .is_some_and(is_git_commit)
        {
            return Ok(());
        }
        let state = load_state(session_id);
        if controlled(input, &state) {
            return Ok(());
        }

        if !subagent.is_empty() {
            let actor = session_actor(input, &state);
            let mapping = load_subagent(session_id, subagent);
            let reminded = mapping
                .as_ref()
                .is_some_and(|m| js::truthy(js::get(m, "commitReminded")));
            if let (Some(subtask), Some(task)) = (actor.subtask_id, actor.task_id)
                && !subtask.is_empty()
                && !task.is_empty()
                && !reminded
            {
                if let Some(mut mapping) = mapping {
                    mapping.insert("commitReminded".to_owned(), true.into());
                    save_subagent(session_id, subagent, &mapping)?;
                }
                context(format!(
                    "AWM: the plugin links this commit to subtask #{subtask} of task #{task} unless your prompt gave you another AWM task (then put [awm:<thatTaskId>] in the commit message); record progress with add_note (subtaskId {subtask} for this step) and leave this task's status to the orchestrator."
                ));
            }
            return Ok(());
        }

        let has = |key| js::truthy(js::get(&state, key));
        if has("taskId") {
            if has("lastCommitRemindedAt") {
                return Ok(());
            }
            save(
                session_id,
                "lastCommitRemindedAt",
                js::to_iso(js::now_ms()).into(),
            )?;
            let task = js::string(js::get(&state, "taskId"));
            let title = if has("taskTitle") {
                format!(" '{}'", js::string(js::get(&state, "taskTitle")))
            } else {
                String::new()
            };
            context(format!(
                "AWM: before this commit, update task #{task}{title}: update_subtask done for the finished steps \
                 (or update_task status \"done\" + summary {{changed, files, remaining}} if the task is finished; status \"in_review\" instead of \"done\" when the project requires review). \
                 After the commit the AWM hook links its SHA and files to this task (put [awm:<taskId>] in the message to link another task), so no add_links is needed for it."
            ));
            return Ok(());
        }
        if has("agentId") && !has("tipShown") {
            save(session_id, "tipShown", true.into())?;
            context(
                "AWM: no current AWM task, so this commit will not be linked to one; claim_task or create_task first \
                 (or put [awm:<taskId>] in the commit message)."
                    .to_owned(),
            );
        }
        Ok(())
    })
}
