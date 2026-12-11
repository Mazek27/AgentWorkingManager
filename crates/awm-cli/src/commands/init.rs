//! `awm init` (AWM-764). Replace `Args` with the clap definition of this command (flags, subcommands, help as
//! in the Node CLI) and fill `run`; this file is the only one the ticket needs to edit
//! (recipe: docs/plans/rust-cli-commands.md).

use crate::client::CliContext;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Configure a project for AWM: merge .mcp.json, add/upgrade the agent protocol block in CLAUDE.md and (with --hooks) Claude Code hooks in .claude/settings.local.json"
)]
pub struct Args {
    /// not ported yet: the arguments are accepted and ignored
    #[arg(trailing_var_arg = true, allow_hyphen_values = true, hide = true)]
    pub rest: Vec<String>,
}

pub async fn run(_args: Args, ctx: &CliContext) -> ExitCode {
    super::not_ported(ctx, "init")
}
