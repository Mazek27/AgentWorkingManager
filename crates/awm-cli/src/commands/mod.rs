//! One file per command group; `cli.rs` names every group's `Args` and `main.rs` calls its `run`. A command ticket
//! edits only its own file (docs/plans/rust-cli-commands.md). `serve` and `health` live in `main.rs` (boot code
//! other tickets extend).

pub mod backfill_links;
pub mod backup;
pub mod backup_prune;
pub mod export;
pub mod import;
pub mod init;
pub mod migrate;
pub mod migrate_db;
pub mod purge;
pub mod status;
pub mod task;
pub mod task_import;
pub mod user;
pub mod worker;
