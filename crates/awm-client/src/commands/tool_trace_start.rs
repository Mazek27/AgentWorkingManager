//! `tool-trace-start.mjs` (PreToolUse on every tool): tells the board a call has started. Never blocks the tool.

use std::process::ExitCode;

use crate::state::load_state;
use crate::subagent::session_actor;
use crate::{hook, js, tool_trace};

pub fn run() -> ExitCode {
    hook::run("tool-trace-start", |input| {
        let session_id = input["session_id"].as_str().unwrap_or_default();
        if session_id.is_empty() || !js::truthy(&input["tool_name"]) {
            return Ok(());
        }
        let state = load_state(session_id);
        if !tool_trace::trace_enabled(session_id, &state) {
            return Ok(());
        }
        let Some(agent_id) = session_actor(input, &state)
            .agent_id
            .filter(|a| !a.is_empty())
        else {
            return Ok(());
        };
        if let Some(record) = tool_trace::start_record(input) {
            tool_trace::send_start(session_id, &agent_id, record);
        }
        Ok(())
    })
}
