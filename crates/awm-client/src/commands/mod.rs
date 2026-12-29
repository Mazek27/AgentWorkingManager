//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

mod capture_state;
mod path_guard;
mod pause_gate;
mod precompact_note;
mod pretool_reminder;
mod prompt_context;
mod session_end;
mod session_start;
mod subagent_lifecycle;
mod todo_sync;

/// Name (the script's without `.mjs`) and entry point.
type Command = (&'static str, fn() -> ExitCode);

/// `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[Command] = &[
    ("capture-state", capture_state::run),
    ("path-guard", path_guard::run),
    ("pause-gate", pause_gate::run),
    ("precompact-note", precompact_note::run),
    ("pretool-reminder", pretool_reminder::run),
    ("prompt-context", prompt_context::run),
    ("session-end", session_end::run),
    ("session-start", session_start::run),
    ("subagent-lifecycle", subagent_lifecycle::run),
    ("todo-sync", todo_sync::run),
];
