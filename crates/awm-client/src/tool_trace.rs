//! The live tool-call trace (`hooks/scripts/lib/tool-trace.mjs`, CONTRACT "Tool-call trace", opt-in per project): the
//! records, the per-agent buffer file shared with Node and the calls to the board. Only `{tool, summary, ms, status,
//! at}` is ever written, never arguments or results. Nothing here fails.

use std::fs::OpenOptions;
use std::io::Write;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::agents::headers_of;
use crate::api::{Request, api};
use crate::env::{debug, read_text, safe_name, state_dir};
use crate::js;
use crate::state::{mkdir, save_state};

const FLUSH_COUNT: usize = 20;
const FLUSH_AGE_MS: i64 = 5000;
const SUMMARY_MAX: usize = 120;
/// Max calls per POST (server limit); a buffer that grew past it keeps only the newest.
const BATCH_MAX: usize = 50;
const START_TIMEOUT_MS: u64 = 1000;
/// How often a session with the trace off asks whether the project has switched it on.
const RECHECK_MS: i64 = 50_000;

const SUBCOMMAND_TOOLS: [&str; 11] = [
    "git", "gh", "pnpm", "npm", "npx", "yarn", "docker", "kubectl", "cargo", "go", "uv",
];
const FILE_TOOLS: [&str; 6] = [
    "Read",
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
    "NotebookRead",
];
/// Its PostToolUse fires after SubagentStop removed the subagent's mapping, so the end lands on the parent.
const UNTRACED_TOOL: &str = "SubagentHandback";

fn clip(s: &str, max: usize) -> String {
    js::clip(&js::flat(s), max)
}

/// `String(v || '')`.
fn string_or_empty(v: &Value) -> String {
    if js::truthy(v) {
        js::string(v)
    } else {
        String::new()
    }
}

/// Basename of a path (either separator).
fn file_name(v: &Value) -> String {
    let path = v.as_str().unwrap_or_default().replace('\\', "/");
    let path = path.trim_end_matches('/');
    path.rsplit('/').next().unwrap_or_default().to_owned()
}

/// The first word of a shell command that is not an env assignment (could carry a secret), as a basename, plus the
/// subcommand of git / gh / pnpm / ... Nothing else of the command.
pub fn command_verb(command: &str) -> String {
    static ENV: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*=").expect("regex"));
    static VERB: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.+-]{1,40}$").expect("regex"));
    static SUB: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9:-]{0,24}$").expect("regex"));
    let mut words = command
        .split(js::is_space)
        .filter(|w| !w.is_empty())
        .skip_while(|w| ENV.is_match(w));
    let Some(first) = words.next() else {
        return String::new();
    };
    let first = first
        .trim_start_matches(['"', '\'', '&', '('])
        .trim_end_matches(['"', '\'', ';', ')']);
    let verb = file_name(&first.into());
    if !VERB.is_match(&verb) {
        return String::new();
    }
    let stem = match verb.len().checked_sub(4) {
        Some(at) if verb[at..].eq_ignore_ascii_case(".exe") => &verb[..at],
        _ => &verb,
    };
    match words.next() {
        Some(sub) if SUBCOMMAND_TOOLS.contains(&stem) && SUB.is_match(sub) => {
            format!("{verb} {sub}")
        }
        _ => verb,
    }
}

/// `new URL(url).hostname`, `''` for a URL without one or that does not parse.
// shortcut: not the whole WHATWG parser: a non-ASCII host stays as typed (Node gives punycode), a percent-encoded one
// gives '', IPv4 shorthands are not expanded. It is only a display hint; take the `url` crate if it has to be exact.
fn url_hostname(url: &str) -> String {
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([A-Za-z][A-Za-z0-9+.-]*):").expect("regex"));
    let url: String = url
        .trim_matches(|c: char| c <= ' ')
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let Some(scheme) = SCHEME.captures(&url) else {
        return String::new();
    };
    let special = ["http", "https", "ws", "wss", "ftp", "file"]
        .iter()
        .any(|s| scheme[1].eq_ignore_ascii_case(s));
    let rest = &url[scheme[0].len()..];
    let slash = |c: char| c == '/' || (special && c == '\\');
    let rest = if special {
        rest.trim_start_matches(slash)
    } else if let Some(rest) = rest.strip_prefix("//") {
        rest
    } else {
        return String::new();
    };
    let authority = rest
        .split(|c| slash(c) || c == '?' || c == '#')
        .next()
        .unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    let (host, port) = match host.rfind(':') {
        Some(at) if !host[at..].contains(']') => (&host[..at], &host[at + 1..]),
        _ => (host, ""),
    };
    let port_ok = port.is_empty() || port.parse::<u16>().is_ok();
    if !port_ok || host.contains(|c: char| c <= ' ' || "<>^|%\\".contains(c)) {
        return String::new();
    }
    if special {
        host.to_lowercase()
    } else {
        host.to_owned()
    }
}

/// The short safe hint for one call; `''` when the tool has none.
pub fn summarize(tool: &str, input: &Value) -> String {
    static MCP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^mcp__(.+?)__(.+)$").expect("regex"));
    static PLUGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^plugin_[^_]+_").expect("regex"));
    let text = |key: &str| input[key].as_str().unwrap_or_default().to_owned();
    let hint = if FILE_TOOLS.contains(&tool) {
        let path = &input["file_path"];
        file_name(if js::truthy(path) {
            path
        } else {
            &input["notebook_path"]
        })
    } else if tool == "Bash" || tool == "PowerShell" {
        command_verb(&string_or_empty(&input["command"]))
    } else if tool == "Agent" || tool == "Task" {
        text("subagent_type")
    } else if tool == "Skill" {
        text("skill")
    } else if tool == "WebFetch" {
        url_hostname(&text("url"))
    } else if let Some(mcp) = MCP.captures(tool) {
        format!("{}: {}", PLUGIN.replace(&mcp[1], ""), &mcp[2])
    } else {
        String::new()
    };
    clip(&hint, SUMMARY_MAX)
}

/// The call's duration in ms when Claude Code provides one.
fn duration_of(input: &Value) -> Value {
    let response = &input["tool_response"];
    [
        &input["duration_ms"],
        &input["tool_duration_ms"],
        &response["duration_ms"],
        &response["durationMs"],
    ]
    .iter()
    .find_map(|v| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0))
    .map_or(Value::Null, |f| ((f + 0.5).floor() as i64).into())
}

fn status_of(input: &Value) -> &'static str {
    let response = &input["tool_response"];
    let flagged = ["is_error", "isError", "interrupted"]
        .iter()
        .any(|key| response[*key] == true);
    if input["hook_event_name"] == "PostToolUseFailure" || flagged {
        "error"
    } else {
        "ok"
    }
}

/// Claude Code's id of the call, when the hook input has a usable one.
fn tool_use_id_of(input: &Value) -> Option<&str> {
    js::text(&input["tool_use_id"]).filter(|id| js::len(id) <= 200)
}

fn tool_name(input: &Value) -> String {
    let name = clip(&string_or_empty(&input["tool_name"]), 200);
    if name.is_empty() {
        "unknown".to_owned()
    } else {
        name
    }
}

fn summary_of(input: &Value) -> String {
    summarize(&string_or_empty(&input["tool_name"]), &input["tool_input"])
}

/// The trace record of a finished call; `None` for an untraced tool.
pub fn trace_record(input: &Value) -> Option<Value> {
    if input["tool_name"] == UNTRACED_TOOL {
        return None;
    }
    let mut record = json!({
        "tool": tool_name(input),
        "summary": summary_of(input),
        "ms": duration_of(input),
        "status": status_of(input),
        "at": js::to_iso(js::now_ms()),
    });
    if let Some(id) = tool_use_id_of(input) {
        record["toolUseId"] = id.into();
    }
    Some(record)
}

/// What a PreToolUse hook sends; `None` for an untraced tool or a call whose end could never be paired.
pub fn start_record(input: &Value) -> Option<Value> {
    // `notes_names_*` (memory_list / memory_read at subagent start) never gets a PostToolUse.
    let id = tool_use_id_of(input).filter(|id| !id.starts_with("notes_names_"))?;
    if input["tool_name"] == UNTRACED_TOOL {
        return None;
    }
    Some(json!({
        "toolUseId": id,
        "tool": tool_name(input),
        "summary": summary_of(input),
        "at": js::to_iso(js::now_ms()),
    }))
}

fn set_trace(session_id: &str, key: &str, value: Value) {
    if let Err(err) = save_state(session_id, Map::from_iter([(key.to_owned(), value)])) {
        debug(format_args!("tool-trace: state not saved: {err}"));
    }
}

/// Whether the session's project has the trace on now: with the flag off, the project is read at most every
/// `RECHECK_MS`. Switching off needs no poll (`enabled: false`).
pub fn trace_enabled(session_id: &str, state: &Map<String, Value>) -> bool {
    if js::get(state, "toolTrace") == &Value::Bool(true) {
        return true;
    }
    let project = js::get(state, "projectId");
    let now = js::now_ms();
    let checked = js::get(state, "toolTraceCheckedAt")
        .as_str()
        .and_then(js::date_parse)
        .unwrap_or(0);
    if !js::truthy(project) || now - checked < RECHECK_MS {
        return false;
    }
    // Stamped before the request: an unreachable board costs one timeout per interval, not one per call.
    set_trace(session_id, "toolTraceCheckedAt", js::to_iso(now).into());
    let agent = js::get(state, "agentId").as_str().unwrap_or_default();
    let request = Request {
        headers: headers_of(agent, session_id),
        timeout_ms: START_TIMEOUT_MS,
        ..Request::default()
    };
    let path = format!(
        "/api/projects/{}",
        js::encode_uri_component(&js::string(project))
    );
    match api("GET", &path, request) {
        Ok(project) if project["toolTrace"] == true => {
            set_trace(session_id, "toolTrace", true.into());
            true
        }
        Ok(_) => false,
        Err(err) => {
            debug(format_args!("tool-trace: flag check failed: {err}"));
            false
        }
    }
}

fn agent_path(agent_id: &str, rest: &str) -> String {
    let id = js::encode_uri_component(agent_id);
    format!("/api/agents/{id}/tool-calls{rest}")
}

/// An answer `enabled: false` (the project turned the trace off) clears `toolTrace`.
fn post(session_id: &str, agent_id: &str, path: &str, body: Value, timeout_ms: u64) -> bool {
    let request = Request {
        body: Some(body),
        headers: headers_of(agent_id, session_id),
        timeout_ms,
    };
    match api("POST", path, request) {
        Ok(answer) => {
            if answer["enabled"] == false {
                set_trace(session_id, "toolTrace", false.into());
            }
            true
        }
        Err(err) => {
            debug(format_args!("tool-trace: dropped: {err}"));
            false
        }
    }
}

/// Tells the server a call has started. The tool waits for this hook: a slow board costs a missing bubble.
pub fn send_start(session_id: &str, agent_id: &str, record: Value) {
    let path = agent_path(agent_id, "/start");
    post(session_id, agent_id, &path, record, START_TIMEOUT_MS);
}

/// Tells the server none of the agent's calls is running any more (Stop hook).
pub fn clear_running(session_id: &str, agent_id: &str) {
    let request = Request {
        headers: headers_of(agent_id, session_id),
        ..Request::default()
    };
    if let Err(err) = api("DELETE", &agent_path(agent_id, "/running"), request) {
        debug(format_args!("tool-trace: clear dropped: {err}"));
    }
}

fn buffer_prefix(session_id: &str) -> String {
    format!("{}.trace.", safe_name(session_id))
}

/// `<stateDir>/<sid>.trace.<agentId>.jsonl`.
fn buffer_path(session_id: &str, agent_id: &str) -> String {
    let name = format!("{}{}.jsonl", buffer_prefix(session_id), safe_name(agent_id));
    js::join(&[&state_dir(), &name])
}

/// Appends one record to the agent's buffer. False on an fs error.
pub fn append_record(session_id: &str, agent_id: &str, record: &Value) -> bool {
    let append = || {
        mkdir(&state_dir(), 0o700)?;
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        // One write: parallel hooks append to the same file.
        options
            .open(buffer_path(session_id, agent_id))?
            .write_all(format!("{}\n", js::stringify(record)).as_bytes())
    };
    append()
        .map_err(|err: std::io::Error| debug(format_args!("tool-trace: append failed: {err}")))
        .is_ok()
}

fn read_records(file: &str) -> Vec<Value> {
    read_text(file)
        .unwrap_or_default()
        .split('\n')
        .filter_map(js::parse)
        // A torn line is skipped.
        .filter(|r| r["tool"].is_string() && r["at"].is_string())
        .collect()
}

pub fn is_due(records: &[Value]) -> bool {
    let Some(first) = records.first() else {
        return false;
    };
    records.len() >= FLUSH_COUNT
        || first["at"]
            .as_str()
            .and_then(js::date_parse)
            .is_some_and(|at| js::now_ms() - at >= FLUSH_AGE_MS)
}

/// Sends the agent's buffer when due (or always with `force`). The file is claimed by a rename, so parallel hooks
/// never send the same calls twice. A failed send drops the batch.
pub fn flush_buffer(session_id: &str, agent_id: &str, force: bool) {
    let file = buffer_path(session_id, agent_id);
    if !force && !is_due(&read_records(&file)) {
        return;
    }
    let claimed = format!("{file}.{}.{}.sending", std::process::id(), js::now_ms());
    if std::fs::rename(&file, &claimed).is_err() {
        return; // nothing buffered, or another hook claimed it first
    }
    let mut calls = read_records(&claimed);
    let _ = std::fs::remove_file(&claimed);
    if calls.is_empty() {
        return;
    }
    calls.drain(..calls.len().saturating_sub(BATCH_MAX));
    let body = json!({ "calls": calls });
    let path = agent_path(agent_id, "");
    post(
        session_id,
        agent_id,
        &path,
        body,
        crate::api::API_TIMEOUT_MS,
    );
}

/// Sends every buffer of the session (Stop hook).
pub fn flush_all(session_id: &str) {
    let prefix = buffer_prefix(session_id);
    let Ok(dir) = std::fs::read_dir(state_dir()) else {
        return;
    };
    let mut agents: Vec<String> = dir
        .filter_map(|e| {
            let name = e.ok()?.file_name().into_string().ok()?;
            let agent = name.strip_prefix(&prefix)?.strip_suffix(".jsonl")?;
            Some(agent.to_owned())
        })
        .collect();
    agents.sort();
    for agent in agents {
        flush_buffer(session_id, &agent, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostnames() {
        assert_eq!(
            url_hostname("https://u:p@Example.COM:8443/a?b"),
            "example.com"
        );
        assert_eq!(url_hostname("http://[::1]:80/"), "[::1]");
        assert_eq!(url_hostname("https:\\\\host\\path"), "host");
        assert_eq!(url_hostname("mailto:a@b.c"), "");
        assert_eq!(url_hostname("not a url"), "");
    }
}
