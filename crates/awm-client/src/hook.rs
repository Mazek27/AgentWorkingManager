//! What every hook command runs inside (`lib.mjs`: readStdin, emit, dedupeWindowMs, acquireOnce, main).

use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, IsTerminal, Read, Write};
use std::process::ExitCode;
use std::time::SystemTime;

use serde_json::{Value, json};

use crate::api::{Error, server_responded};
use crate::env::{self, debug};
use crate::outbox::{outbox_has_entries, outbox_replayed_this_run, replay_outbox};
use crate::state::{load_subagent, mkdir};
use crate::steps::{remove_stray_subtask, restore_step_subtask};
use crate::{js, secrets};

pub const DEDUPE_MS: f64 = 5000.0;

/// The hook payload on stdin; `{}` when there is none or it is not a JSON object.
pub fn read_stdin() -> Result<Value, Error> {
    let mut stdin = std::io::stdin();
    if stdin.is_terminal() {
        return Ok(json!({}));
    }
    let mut raw = Vec::new();
    stdin
        .read_to_end(&mut raw)
        .map_err(|e| Error::Other(e.to_string()))?;
    Ok(js::parse(js::trim(&String::from_utf8_lossy(&raw)))
        // An array is an object to the JavaScript, but has none of the fields a hook reads.
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({})))
}

/// The hook's answer on stdout: the JSON, no newline. A closed stdout is ignored.
pub fn emit(obj: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = out
        .write_all(js::stringify(obj).as_bytes())
        .and_then(|()| out.flush());
}

/// `Number(s)` of a non-blank string; `None` = NaN.
pub(crate) fn js_number(s: &str) -> Option<f64> {
    let s = js::trim(s);
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = s
            .strip_prefix(prefix)
            .or_else(|| s.strip_prefix(&prefix.to_ascii_uppercase()))
        {
            if digits.starts_with('+') {
                return None;
            }
            return u64::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    s.parse().ok()
}

/// `AWM_DEDUPE_MS`, default 5 s; 0 switches the dedupe off.
pub fn dedupe_window_ms() -> f64 {
    let raw = env::var("AWM_DEDUPE_MS");
    if js::trim(&raw).is_empty() {
        return DEDUPE_MS;
    }
    js_number(&raw)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .unwrap_or(DEDUPE_MS)
}

/// The lock file name of one invocation of `<command>.mjs`, as Node names it.
fn lock_name(command: &str, input: &Value) -> String {
    let mut parts = vec![
        Value::from(format!("{command}.mjs")),
        input.get("session_id").cloned().unwrap_or_default(),
    ];
    for key in [
        "hook_event_name",
        "tool_use_id",
        "source",
        "trigger",
        "stop_hook_active",
        "prompt",
        "agent_id",
        "notification_type",
    ] {
        parts.push(match input.get(key) {
            None | Some(Value::Null) => Value::from(""),
            Some(v) => v.clone(),
        });
    }
    // shortcut: a lone surrogate reads as U+FFFD (`js::parse`), so for such a payload the key differs from Node's and
    // both copies of a doubly installed hook run.
    let text = js::stringify(&Value::Array(parts));
    let hash = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, text.as_bytes());
    let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}.lock")
}

/// "First runner wins": false when this invocation, run by Node or by this client, already has a fresh lock. Fails
/// open.
pub fn acquire_once(command: &str, input: &Value) -> bool {
    let window = dedupe_window_ms();
    if window == 0.0 || !input.get("session_id").is_some_and(js::truthy) {
        return true;
    }
    let dir = env::lock_dir();
    let file = js::join(&[&dir, &lock_name(command, input)]);
    if mkdir(&dir, 0o777).is_err() {
        return true;
    }
    match OpenOptions::new().write(true).create_new(true).open(&file) {
        Ok(_) => return true,
        Err(e) if e.kind() != ErrorKind::AlreadyExists => return true,
        Err(_) => {}
    }
    if let Some(mtime) = js::mtime_ms(&file) {
        if (js::now_ms() as f64) - mtime < window {
            return false;
        }
        let _ = File::options()
            .write(true)
            .open(&file)
            .and_then(|f| f.set_modified(SystemTime::now()));
    }
    true
}

/// `main()`: runs a hook body unless a second copy of the invocation already does, and always ends with exit code 0
/// (Claude Code reads 2 as "block the action").
pub fn run(command: &str, body: impl FnOnce(&Value) -> Result<(), Error>) -> ExitCode {
    // The release profile aborts on panic, so the hook itself has to leave.
    std::panic::set_hook(Box::new(|info| {
        debug(info);
        std::process::exit(0);
    }));
    let outcome = read_stdin().and_then(|input| {
        secrets::set_current_session(input["session_id"].as_str().unwrap_or_default());
        if !acquire_once(command, &input) {
            debug("duplicate hook invocation skipped");
            return Ok(());
        }
        body(&input)?;
        let text = |key: &str| input[key].as_str().unwrap_or_default();
        if let Some(mapping) = load_subagent(text("session_id"), text("agent_id")) {
            restore_step_subtask(&input, remove_stray_subtask(&input, mapping));
        }
        // Not in PreToolUse: the tool call waits for that hook, and a replay must not push its answer past the timeout.
        if server_responded()
            && !outbox_replayed_this_run()
            && text("hook_event_name") != "PreToolUse"
            && outbox_has_entries()
        {
            replay_outbox();
        }
        Ok(())
    });
    if let Err(e) = outcome {
        debug(e);
    }
    ExitCode::SUCCESS
}
