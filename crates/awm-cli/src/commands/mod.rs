//! One file per command group; `cli.rs` names every group's `Args` and `main.rs` calls its `run`. A command ticket
//! edits only its own file (docs/plans/rust-cli-commands.md). `serve` and `health` live in `main.rs` (boot code
//! other tickets extend).

use crate::client::CliContext;
use std::process::ExitCode;

pub mod backfill_links;
pub mod backup;
pub mod backup_prune;
pub mod export;
pub mod import;
pub mod init;
pub mod migrate;
pub mod purge;
pub mod status;
pub mod task;
pub mod user;
pub mod worker;

/// Placeholder of a group whose ticket is not merged yet.
pub fn not_ported(ctx: &CliContext, name: &str) -> ExitCode {
    ctx.err(&format!("awm {name}: not available in the Rust CLI yet\n"));
    ExitCode::from(1)
}
