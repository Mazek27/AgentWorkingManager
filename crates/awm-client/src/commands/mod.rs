//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

mod subagent_lifecycle;

/// Name (the script's without `.mjs`) and entry point.
type Command = (&'static str, fn() -> ExitCode);

/// `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[Command] = &[("subagent-lifecycle", subagent_lifecycle::run)];
