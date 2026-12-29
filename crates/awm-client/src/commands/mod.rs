//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

mod precompact_note;
mod prompt_context;
mod session_end;
mod session_start;
mod subagent_lifecycle;

/// Name (the script's without `.mjs`) and entry point.
type Command = (&'static str, fn() -> ExitCode);

/// `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[Command] = &[
    ("precompact-note", precompact_note::run),
    ("prompt-context", prompt_context::run),
    ("session-end", session_end::run),
    ("session-start", session_start::run),
    ("subagent-lifecycle", subagent_lifecycle::run),
];
