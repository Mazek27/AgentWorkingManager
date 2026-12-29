//! `pause-gate.mjs`: PreToolUse on every tool. While a human has paused this agent or asked it to stop, every tool but
//! the AWM MCP tools is denied (by JSON, fail-open). Inside a subagent it also heartbeats the agents waiting on it.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::agents::{agent_control_of, heartbeat_ancestors};
use crate::hook::{self, emit};
use crate::js;
use crate::settings::hook_enabled;
use crate::state::{load_state, load_subagent};
use crate::subagent::{session_actor, text_of};
use crate::text::{control_deny_reason, is_awm_tool};

/// `input.cwd || process.cwd()`.
pub(super) fn cwd_of(input: &Value) -> String {
    match text_of(input, "cwd") {
        "" => std::env::current_dir()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        cwd => cwd.to_owned(),
    }
}

pub fn run() -> ExitCode {
    hook::run("pause-gate", |input| {
        let session_id = text_of(input, "session_id");
        if session_id.is_empty() {
            return Ok(());
        }
        let cwd = cwd_of(input);
        let state = load_state(session_id);
        let beats = !text_of(input, "agent_id").is_empty() && hook_enabled(&cwd, "subagents");
        // The heartbeats run beside the gate, so a slow one does not hold the deny answer back.
        std::thread::scope(|scope| {
            if beats {
                scope.spawn(|| heartbeat_ancestors(input, &state, js::now_ms()));
            }
            gate(input, session_id, &cwd, &state);
        });
        Ok(())
    })
}

fn gate(input: &Value, session_id: &str, cwd: &str, state: &Map<String, Value>) {
    if is_awm_tool(text_of(input, "tool_name")) || !hook_enabled(cwd, "pauseGate") {
        return;
    }
    // Pause is per agent: a subagent without its own agent is not gated by its parent's pause.
    let subagent = text_of(input, "agent_id");
    if !subagent.is_empty() && load_subagent(session_id, subagent).is_none() {
        return;
    }
    let Some(agent_id) = session_actor(input, state)
        .agent_id
        .filter(|id| !id.is_empty())
    else {
        return;
    };
    if !subagent.is_empty() && js::get(state, "agentId") == agent_id.as_str() {
        return;
    }
    let Some(control) = agent_control_of(session_id, state, &agent_id, js::now_ms()) else {
        return;
    };
    emit(&json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": control_deny_reason(&control),
        },
    }));
}
