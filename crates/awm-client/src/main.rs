//! `awm-client`: what the AWM plugin runs on a client machine in place of its Node scripts. Fetched and started by
//! `plugin/client/awm.sh` / `awm.ps1`. Keep it free of the server crates: it starts on every hook event.

use std::process::ExitCode;

/// The ported commands (the script's name without `.mjs`), printed by `--commands`; the plugin tests ask.
const COMMANDS: &[&str] = &[];

fn main() -> ExitCode {
    // args_os: a non-UTF-8 argument must not panic.
    let command = std::env::args_os().nth(1).unwrap_or_default();
    match command.to_str() {
        Some("--version") => {
            println!("awm-client {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some("--commands") => {
            for name in COMMANDS {
                println!("{name}");
            }
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("awm-client: unknown command {command:?}");
            // Never 2 here: Claude Code reads exit code 2 of a hook as "block the action".
            ExitCode::FAILURE
        }
    }
}
