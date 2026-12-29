//! `awm-client`: what the AWM plugin runs on a client machine in place of its Node scripts. Fetched and started by
//! `plugin/client/awm.sh` / `awm.ps1`. Keep it free of the server crates: it starts on every hook event.

use std::process::ExitCode;

/// A script's name without `.mjs` and what runs it.
type Command = (&'static str, fn() -> ExitCode);

/// The ported commands (one line each), printed by `--commands`; the plugin tests ask.
const COMMANDS: &[Command] = &[
    ("awm-delegate", awm_client::commands::awm_delegate::run),
    ("awm-doc", awm_client::commands::awm_doc::run),
    ("awm-handoff", awm_client::commands::awm_handoff::run),
    ("awm-notify", awm_client::commands::awm_notify::run),
    (
        "awm-orchestrate",
        awm_client::commands::awm_orchestrate::run,
    ),
    ("awm-resume", awm_client::commands::awm_resume::run),
    ("awm-review", awm_client::commands::awm_review::run),
    ("awm-status", awm_client::commands::awm_status::run),
    ("awm-tasks", awm_client::commands::awm_tasks::run),
];

fn main() -> ExitCode {
    // args_os: a non-UTF-8 argument must not panic.
    let command = std::env::args_os().nth(1).unwrap_or_default();
    match command.to_str() {
        Some("--version") => {
            println!("awm-client {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some("--commands") => {
            for (name, _) in COMMANDS {
                println!("{name}");
            }
            ExitCode::SUCCESS
        }
        name => {
            if let Some((_, run)) = COMMANDS.iter().find(|(n, _)| Some(*n) == name) {
                return run();
            }
            eprintln!("awm-client: unknown command {command:?}");
            // Never 2 here: Claude Code reads exit code 2 of a hook as "block the action".
            ExitCode::FAILURE
        }
    }
}
