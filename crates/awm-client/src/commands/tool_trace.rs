//! `tool-trace.mjs` (PostToolUse / PostToolUseFailure on every tool): buffers the finished call and sends the buffer
//! when due, at once when the call has a `tool_use_id`.

use std::process::ExitCode;

use serde_json::Value;

use crate::state::load_state;
use crate::subagent::session_actor;
use crate::{hook, js, tool_trace};

pub fn run() -> ExitCode {
    hook::run("tool-trace", |input| {
        let session_id = input["session_id"].as_str().unwrap_or_default();
        if session_id.is_empty() || !js::truthy(&input["tool_name"]) {
            return Ok(());
        }
        let state = load_state(session_id);
        if js::get(&state, "toolTrace") != &Value::Bool(true) {
            return Ok(());
        }
        let Some(agent_id) = session_actor(input, &state)
            .agent_id
            .filter(|a| !a.is_empty())
        else {
            return Ok(());
        };
        let Some(record) = tool_trace::trace_record(input) else {
            return Ok(());
        };
        if tool_trace::append_record(session_id, &agent_id, &record) {
            let force = record.get("toolUseId").is_some();
            tool_trace::flush_buffer(session_id, &agent_id, force);
        }
        Ok(())
    })
}
