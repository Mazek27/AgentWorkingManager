//! The hook library of the AWM plugin (`plugin/hooks/scripts/lib.mjs`, `settings.mjs`, `outbox.mjs`) in Rust. Until the
//! last script is ported (AWM-918) Node and Rust hooks run side by side on the same `~/.awm` files: keep formats, locks
//! and texts equal. `commands` holds the ported scripts, one module each; the skill commands stand on `cli`, `git` and
//! `gates`. The `plugin/test/client-*.test.mjs` tests compare the two through `examples/probe`.
//! Comments that say "port of x.mjs" name scripts removed in AWM-918, last present in commit 5f14007d.

pub mod agents;
pub mod api;
pub mod cli;
pub mod commands;
pub mod delegate;
pub mod env;
pub mod gates;
pub mod git;
pub mod git_command;
pub mod handoff;
pub mod hook;
pub mod identity;
pub mod js;
pub mod js_regex;
pub mod lock;
pub mod need;
pub mod orchestrate;
pub mod outbox;
pub mod park;
pub mod paths;
pub mod proc;
pub mod quote;
pub mod repo_brief;
pub mod resume;
pub mod review;
pub mod secrets;
pub mod settings;
pub mod signals;
pub mod state;
pub mod statusline;
pub mod steps;
pub mod subagent;
pub mod task_key;
pub mod tasks;
pub mod test_parsers;
pub mod text;
pub mod toast;
pub mod tool_trace;
pub mod transcript;
pub mod transcript_digest;
pub mod version;
