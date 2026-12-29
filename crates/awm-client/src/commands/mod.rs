//! The commands of `awm-client`, one module each, named as the Node script they replace.

use std::process::ExitCode;

/// Name (the script's without `.mjs`) and entry point. `--commands` prints the names; the plugin tests ask.
pub const COMMANDS: &[(&str, fn() -> ExitCode)] = &[];
