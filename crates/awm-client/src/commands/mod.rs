//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

mod awm_delegate;
mod awm_doc;
mod awm_handoff;
mod awm_lock;
mod awm_notify;
mod awm_orchestrate;
mod awm_resume;
mod awm_review;
mod awm_status;
mod awm_tasks;

/// Name (the script's without `.mjs`) and entry point.
type Command = (&'static str, fn() -> ExitCode);

/// `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[Command] = &[
    ("awm-delegate", awm_delegate::run),
    ("awm-doc", awm_doc::run),
    ("awm-handoff", awm_handoff::run),
    ("awm-lock", awm_lock::run),
    ("awm-notify", awm_notify::run),
    ("awm-orchestrate", awm_orchestrate::run),
    ("awm-resume", awm_resume::run),
    ("awm-review", awm_review::run),
    ("awm-status", awm_status::run),
    ("awm-tasks", awm_tasks::run),
];
