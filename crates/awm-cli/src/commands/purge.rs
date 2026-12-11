//! `awm purge` (AWM-765). Replace `Args` with the clap definition of this command (flags, subcommands, help as
//! in the Node CLI) and fill `run`; this file is the only one the ticket needs to edit
//! (recipe: docs/plans/rust-cli-commands.md).

use crate::client::CliContext;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Permanently remove trashed (soft-deleted) tasks and subtasks; reads the database directly. Activity entries are kept without links"
)]
pub struct Args {
    /// not ported yet: the arguments are accepted and ignored
    #[arg(trailing_var_arg = true, allow_hyphen_values = true, hide = true)]
    pub rest: Vec<String>,
}

pub async fn run(_args: Args, ctx: &CliContext) -> ExitCode {
    super::not_ported(ctx, "purge")
}
