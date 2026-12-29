//! `session-end.mjs`: the running subtask timers are closed, so the effort of a step never marked done reaches the board.

use std::process::ExitCode;

use crate::env::debug;
use crate::steps::flush_subtask_timers;
use crate::{hook, js};

pub fn run() -> ExitCode {
    hook::run("session-end", |input| {
        let session_id = input["session_id"].as_str().unwrap_or_default();
        if session_id.is_empty() || js::truthy(&input["agent_id"]) {
            return Ok(());
        }
        let transcript = input["transcript_path"].as_str().unwrap_or_default();
        let n = flush_subtask_timers(session_id, transcript, js::now_ms())?;
        if n > 0 {
            debug(format_args!("session end: {n} subtask timer(s) flushed"));
        }
        Ok(())
    })
}
