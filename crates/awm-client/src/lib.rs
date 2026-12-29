//! The hook library of the AWM plugin (`plugin/hooks/scripts/lib.mjs`, `settings.mjs`, `outbox.mjs`) in Rust. Until the
//! last script is ported (AWM-918) Node and Rust hooks run side by side on the same `~/.awm` files: keep formats, locks
//! and texts equal. `commands` holds the ported scripts, one module each; the skill commands stand on `cli`, `git` and
//! `gates`. The `plugin/test/client-*.test.mjs` tests compare the two through `examples/probe`.

pub mod agents;
pub mod api;
pub mod cli;
pub mod commands;
pub mod env;
pub mod gates;
pub mod git;
pub mod git_command;
pub mod hook;
pub mod identity;
pub mod js;
pub mod outbox;
pub mod paths;
pub mod secrets;
pub mod settings;
pub mod state;
pub mod steps;
pub mod subagent;
pub mod task_key;
pub mod test_parsers;
pub mod text;
pub mod toast;
pub mod tool_trace;
pub mod transcript;
pub mod transcript_digest;
pub mod version;
