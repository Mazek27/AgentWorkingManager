//! The commands of `awm-client`, one module each, named as the Node script they replace.

use std::process::ExitCode;

mod precompact_note;
mod prompt_context;
mod session_end;
mod session_start;

/// Name (the script's without `.mjs`) and entry point. `--commands` prints the names; the plugin tests ask.
#[allow(clippy::type_complexity)]
pub const COMMANDS: &[(&str, fn() -> ExitCode)] = &[
    ("precompact-note", precompact_note::run),
    ("prompt-context", prompt_context::run),
    ("session-end", session_end::run),
    ("session-start", session_start::run),
];
