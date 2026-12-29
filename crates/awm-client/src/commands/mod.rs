//! The commands of `awm-client`, one module each: `<name>.mjs` is `<name>` with `-` as `_`, with `pub fn run() -> ExitCode`.

use std::process::ExitCode;

/// Name (the script's without `.mjs`) and entry point. `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[(&str, fn() -> ExitCode)] = &[];
