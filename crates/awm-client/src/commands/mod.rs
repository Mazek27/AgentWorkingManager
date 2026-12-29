//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

use serde_json::Value;

mod awm_gate;
pub mod awm_test;
mod capture_state;
mod interrupted;
mod notify;
mod path_guard;
mod pause_gate;
mod posttool_links;
mod precompact_note;
mod pretool_reminder;
mod prompt_context;
mod push_gate;
mod session_end;
mod session_start;
mod stop_reminder;
mod subagent_lifecycle;
mod test_result;
mod todo_sync;
mod tool_trace;
mod tool_trace_start;

/// Name (the script's without `.mjs`) and entry point.
type Command = (&'static str, fn() -> ExitCode);

/// `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[Command] = &[
    ("awm-gate", awm_gate::run),
    ("awm-test", awm_test::run),
    ("capture-state", capture_state::run),
    ("interrupted", interrupted::run),
    ("notify", notify::run),
    ("path-guard", path_guard::run),
    ("pause-gate", pause_gate::run),
    ("posttool-links", posttool_links::run),
    ("precompact-note", precompact_note::run),
    ("pretool-reminder", pretool_reminder::run),
    ("prompt-context", prompt_context::run),
    ("push-gate", push_gate::run),
    ("session-end", session_end::run),
    ("session-start", session_start::run),
    ("stop-reminder", stop_reminder::run),
    ("subagent-lifecycle", subagent_lifecycle::run),
    ("test-result", test_result::run),
    ("todo-sync", todo_sync::run),
    ("tool-trace", tool_trace::run),
    ("tool-trace-start", tool_trace_start::run),
];

/// `input.cwd || process.cwd()`.
fn cwd_of(input: &Value) -> String {
    match input["cwd"].as_str() {
        Some(cwd) if !cwd.is_empty() => cwd.to_owned(),
        _ => std::env::current_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}
