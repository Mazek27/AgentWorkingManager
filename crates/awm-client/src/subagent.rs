//! Subagents: their types (`agent-types.mjs`), the delegation marker (`delegate-marker.mjs`), Claude Code's files of a
//! subagent, and who a hook acts as.

use std::io::Read;

use serde_json::{Map, Value};

use crate::env::{debug, read_text, safe_name};
use crate::js;
use crate::secrets::plain_agent_id;
use crate::state::{load_subagent, load_subagent_credential, save_subagent};

// ---------------------------------------------------------------------------
// Agent types
// ---------------------------------------------------------------------------

/// Plugin agents that get no subtask and no board identity: they work as their parent, or not on the board at all.
pub const LIGHT_AGENT_TYPES: [&str; 4] = [
    INBOX_DIGEST_AGENT_TYPE,
    "awm:test-runner",
    BOARD_REVIEW_AGENT_TYPE,
    REVIEWER_AGENT_TYPE,
];
/// Agents always started with an `AWM-Delegate:` line: SubagentStart must not invent a subtask for them.
pub const DELEGATE_AGENT_TYPES: [&str; 3] =
    ["awm:implementer", "awm:orchestrator", "awm:researcher"];
pub const INBOX_DIGEST_AGENT_TYPE: &str = "awm:inbox-digest";
pub const BOARD_REVIEW_AGENT_TYPE: &str = "awm:board-review";
pub const REVIEWER_AGENT_TYPE: &str = "awm:reviewer";
/// Built-in agents without MCP tools: they get no AWM instruction line.
pub const TOOLLESS_AGENT_TYPES: [&str; 2] = ["claude-code-guide", "statusline-setup"];
pub const INBOX_DIGEST_DEFAULT_MIN: i64 = 10;

fn type_segments(agent_type: &str) -> Vec<String> {
    agent_type
        .to_lowercase()
        .split(':')
        .map(|p| js::trim(p).to_owned())
        .filter(|p| !p.is_empty())
        .collect()
}

/// True when `agent_type` names the plugin agent `canonical` (`awm:<name>`), with or without the prefix, in any case;
/// never another plugin's agent.
pub fn same_agent_type(agent_type: &str, canonical: &str) -> bool {
    let (a, b) = (type_segments(agent_type), type_segments(canonical));
    let (Some((a_name, a_prefix)), Some((b_name, b_prefix))) = (a.split_last(), b.split_last())
    else {
        return false;
    };
    a_name == b_name
        && (a_prefix.is_empty() || b_prefix.iter().all(|segment| a_prefix.contains(segment)))
}

/// The canonical light agent type that `agent_type` names.
pub fn light_agent_type(agent_type: &str) -> Option<&'static str> {
    LIGHT_AGENT_TYPES
        .into_iter()
        .find(|t| same_agent_type(agent_type, t))
}

pub fn is_delegate_agent_type(agent_type: &str) -> bool {
    DELEGATE_AGENT_TYPES
        .iter()
        .any(|t| same_agent_type(agent_type, t))
}

/// Exact built-in name, in any case.
pub fn is_toolless_agent_type(agent_type: &str) -> bool {
    TOOLLESS_AGENT_TYPES.contains(&js::trim(agent_type).to_lowercase().as_str())
}

/// What to do about `unread` messages: read them (`kind`: the read_messages filter to name, `''` = none), or above
/// `threshold` (0 = never) and with a current task, spawn the digest subagent.
pub fn inbox_advice(unread: i64, threshold: i64, task_id: &str, kind: &str) -> String {
    if task_id.is_empty() || threshold <= 0 || unread <= threshold {
        return if kind.is_empty() {
            "Call read_messages and act on them".to_owned()
        } else {
            format!("Call read_messages with kind \"{kind}\" and act on them")
        };
    }
    format!(
        "Do not read them yourself: spawn the {INBOX_DIGEST_AGENT_TYPE} subagent (Agent tool, subagent_type \
         \"{INBOX_DIGEST_AGENT_TYPE}\") with current task #{task_id} (plus branch and key paths) in the prompt (no \
         agentId or credential: the hook supplies your identity), then act on its digest (it marks your whole inbox read)"
    )
}

// ---------------------------------------------------------------------------
// Delegation marker
// ---------------------------------------------------------------------------

/// Roles the server accepts on register_agent.
pub const AGENT_ROLES: [&str; 4] = ["planner", "implementer", "reviewer", "other"];

fn is_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A known role, trimmed and in lower case; `researcher` registers as `other`.
pub fn normalize_role(value: &str) -> Option<&'static str> {
    let role = js::trim(value).to_lowercase();
    if role == "researcher" {
        return Some("other");
    }
    AGENT_ROLES.into_iter().find(|r| *r == role)
}

/// The fields after `AWM-Delegate:` on the first marker line of `text`.
fn marker_fields(text: &str) -> Option<&str> {
    const MARKER: &str = "AWM-Delegate:";
    // The line ends of a JavaScript regular expression.
    text.split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .find_map(|line| {
            let line = line.trim_start_matches([' ', '\t', '>', '*', '-']);
            let (head, rest) = line.split_at_checked(MARKER.len())?;
            head.eq_ignore_ascii_case(MARKER).then_some(rest)
        })
}

pub fn is_delegate_marker_line(line: &str) -> bool {
    marker_fields(line).is_some()
}

/// The marker line for a task; `subtask_id` and `role` may be `''`. An invalid id or role is a usage error.
pub fn delegate_marker(task_id: &str, subtask_id: &str, role: &str) -> Result<String, String> {
    if !is_id(task_id) {
        return Err(format!("invalid task id: {task_id}"));
    }
    let mut line = format!("AWM-Delegate: task={task_id}");
    if !subtask_id.is_empty() {
        if !is_id(subtask_id) {
            return Err(format!("invalid subtask id: {subtask_id}"));
        }
        line.push_str(&format!(" subtask={subtask_id}"));
    }
    if !role.is_empty() {
        let known = normalize_role(role)
            .ok_or_else(|| format!("invalid role: {role} (one of {})", AGENT_ROLES.join(", ")))?;
        line.push_str(&format!(" role={known}"));
    }
    Ok(line)
}

#[derive(Clone, Debug, PartialEq)]
pub struct DelegateMarker {
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub role: Option<&'static str>,
}

/// The first marker line of `text`; `None` without one or when it names no valid task id.
pub fn parse_delegate_marker(text: &str) -> Option<DelegateMarker> {
    let fields = marker_fields(text)?;
    let field = |name: &str| {
        fields
            .split(js::is_space)
            .filter_map(|token| token.split_once('='))
            .find(|(key, _)| key.to_lowercase() == name)
            .map(|(_, v)| v.trim_end_matches(['`', '\'', '"', '.', ',', ';']))
    };
    Some(DelegateMarker {
        task_id: field("task").filter(|id| is_id(id))?.to_owned(),
        subtask_id: field("subtask").filter(|id| is_id(id)).map(str::to_owned),
        role: field("role").and_then(normalize_role),
    })
}

// ---------------------------------------------------------------------------
// Claude Code's files of a subagent
// ---------------------------------------------------------------------------

fn is_path_sep(c: char) -> bool {
    c == '/' || c == std::path::MAIN_SEPARATOR
}

/// `path.basename(p)`.
fn basename(p: &str) -> &str {
    p.trim_end_matches(is_path_sep)
        .rsplit(is_path_sep)
        .next()
        .unwrap_or("")
}

/// `path.dirname(p)`, good enough for `js::join` (which normalizes it).
fn dirname(p: &str) -> &str {
    let p = p.trim_end_matches(is_path_sep);
    match p.rfind(is_path_sep) {
        Some(0) => &p[..1],
        Some(at) => &p[..at],
        None => ".",
    }
}

/// `id.replace(/^agent-/i, '')`.
pub(crate) fn without_agent_prefix(id: &str) -> &str {
    match id.split_at_checked(6) {
        Some((head, rest)) if head.eq_ignore_ascii_case("agent-") => rest,
        _ => id,
    }
}

fn is_file_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

pub(crate) fn text_of<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or("")
}

pub struct SubagentFiles {
    pub transcript: String,
    pub meta: String,
}

/// `<session dir>/subagents/agent-<id>.jsonl` / `.meta.json` next to the session transcript, or the subagent's own
/// transcript when the hook input names it. `None` without a transcript path.
pub fn subagent_files(input: &Value) -> Option<SubagentFiles> {
    let id = without_agent_prefix(text_of(input, "agent_id"));
    if !is_file_id(id) {
        return None;
    }
    let name = format!("agent-{id}.jsonl");
    let session_transcript = text_of(input, "transcript_path");
    let session_id = text_of(input, "session_id");
    let transcript = [text_of(input, "agent_transcript_path"), session_transcript]
        .into_iter()
        .find(|p| basename(p) == name)
        .map(str::to_owned)
        .or_else(|| {
            (!session_transcript.is_empty() && !session_id.is_empty()).then(|| {
                js::join(&[
                    dirname(session_transcript),
                    &safe_name(session_id),
                    "subagents",
                    &name,
                ])
            })
        })?;
    let meta = match transcript.strip_suffix(".jsonl") {
        Some(stem) => format!("{stem}.meta.json"),
        None => transcript.clone(),
    };
    Some(SubagentFiles { transcript, meta })
}

/// The subagent's `.meta.json` (`{agentType, description, toolUseId, parentAgentId?, ...}`).
pub fn read_subagent_meta(input: &Value) -> Option<Map<String, Value>> {
    match js::parse(&read_text(&subagent_files(input)?.meta)?)? {
        Value::Object(meta) => Some(meta),
        _ => None,
    }
}

const PROMPT_READ_MAX: u64 = 1024 * 1024;

/// The subagent's prompt: the text of the first user entry in the first 1 MB of its transcript. `None` when the
/// transcript is missing or that entry is not complete yet.
pub fn subagent_prompt(input: &Value) -> Option<String> {
    let mut bytes = Vec::new();
    std::fs::File::open(subagent_files(input)?.transcript)
        .and_then(|f| f.take(PROMPT_READ_MAX).read_to_end(&mut bytes))
        .ok()?;
    let text = String::from_utf8_lossy(&bytes);
    // The last piece may be cut off: only complete lines count.
    let (complete, _) = text.rsplit_once('\n')?;
    let entry = complete
        .split('\n')
        .filter_map(js::parse)
        .find(|e| e["type"] == "user" && js::truthy(&e["message"]))?;
    Some(match &entry["message"]["content"] {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    })
}

const SUBTASK_TITLE_MAX: usize = 120;

/// Title of a subagent's step subtask, at most 120 chars on one line: the description of its Agent call plus the agent
/// type, else the first line of the prompt that is not a delegation marker, else `Subagent (<type>)`.
pub fn subtask_title(description: &str, prompt: &str, agent_type: &str) -> String {
    let description = js::trim(description);
    let typed = if agent_type.is_empty() {
        String::new()
    } else {
        format!(" ({agent_type})")
    };
    let first_line = prompt
        .split('\n')
        .map(js::trim)
        .find(|l| !l.is_empty() && !is_delegate_marker_line(l));
    let (raw, suffix) = match first_line {
        _ if !description.is_empty() => (js::flat(description), typed.as_str()),
        Some(line) => (js::flat(line), ""),
        None => (js::flat(&format!("Subagent{typed}")), ""),
    };
    let max = SUBTASK_TITLE_MAX.saturating_sub(js::len(suffix));
    js::clip(&raw, max) + suffix
}

// ---------------------------------------------------------------------------
// Mappings
// ---------------------------------------------------------------------------

/// Checks a saved mapping against the subagent's real prompt, once: parallel subagents that start at the same moment
/// can claim each other's pending call. A marker in the prompt rebinds the mapping to its task (`straySubtaskId`: the
/// subtask the start hook made for the wrong one); a delegated mapping without a marker drops its task and, unless of
/// a delegate type, asks for its own step (`needsStep`). The result is saved with `verified: true`; an unreadable
/// transcript leaves the mapping as it is.
pub fn verify_subagent(input: &Value, sub: Map<String, Value>) -> Map<String, Value> {
    if js::truthy(js::get(&sub, "verified")) {
        return sub;
    }
    let Some(prompt) = subagent_prompt(input) else {
        return sub;
    };
    let (session_id, agent_id) = (text_of(input, "session_id"), text_of(input, "agent_id"));
    let delegated = js::truthy(js::get(&sub, "delegated"));
    let task = js::string(js::get(&sub, "taskId"));
    let old_subtask = Some(js::get(&sub, "subtaskId"))
        .filter(|v| js::truthy(v))
        .cloned()
        .unwrap_or_default();
    let mut next = sub.clone();
    let mut set = |key: &str, value: Value| {
        next.insert(key.to_owned(), value);
    };
    set("verified", true.into());
    if let Some(marker) = parse_delegate_marker(&prompt) {
        let subtask = Value::from(marker.subtask_id);
        let same = delegated
            && js::get(&sub, "taskId") == marker.task_id.as_str()
            && old_subtask == subtask;
        if !same {
            debug(format_args!(
                "subagent {agent_id}: rebound from task {task} to {} (AWM-Delegate marker of its prompt)",
                marker.task_id
            ));
            set("taskId", marker.task_id.into());
            set("subtaskId", subtask.clone());
            set("delegated", true.into());
            set("role", marker.role.into());
            if js::truthy(js::get(&sub, "autoSubtask")) {
                next.shift_remove("autoSubtask");
                if !old_subtask.is_null() && old_subtask != subtask {
                    next.insert("straySubtaskId".to_owned(), old_subtask);
                }
            }
        }
    } else if delegated {
        debug(format_args!(
            "subagent {agent_id}: its prompt has no AWM-Delegate marker; task {task} dropped"
        ));
        set("taskId", Value::Null);
        set("subtaskId", Value::Null);
        set("delegated", false.into());
        set("role", Value::Null);
        let own_type = js::get(&sub, "agentType");
        let agent_type = if js::truthy(own_type) {
            js::string(own_type)
        } else {
            text_of(input, "agent_type").to_owned()
        };
        if !is_delegate_agent_type(&agent_type) {
            set("needsStep", true.into());
            set("title", subtask_title("", &prompt, &agent_type).into());
        }
    }
    if let Err(err) = save_subagent(session_id, agent_id, &next) {
        debug(format_args!("subagent mapping not saved: {err}"));
    }
    next
}

/// The agent_id of the subagent that spawned this one: `parentAgentId` of its meta (only a nested subagent has it),
/// else `fallback_id` (recorded with its Agent call; `''` = none).
pub fn parent_subagent_id(
    input: &Value,
    meta: Option<&Map<String, Value>>,
    fallback_id: &str,
) -> Option<String> {
    let id = meta
        .and_then(|m| js::text(js::get(m, "parentAgentId")))
        .unwrap_or(fallback_id);
    let id = without_agent_prefix(js::trim(id));
    let own = without_agent_prefix(text_of(input, "agent_id"));
    (id != own && is_file_id(id)).then(|| id.to_owned())
}

fn parent_input(input: &Value, parent_id: &str) -> Value {
    serde_json::json!({
        "session_id": input["session_id"],
        "transcript_path": input["transcript_path"],
        "agent_id": parent_id,
    })
}

/// The verified mapping of the subagent that spawned this one, `None` for a top-level spawn or an unmapped parent.
/// `meta` is this subagent's (`read_subagent_meta`).
pub fn parent_subagent(
    input: &Value,
    meta: Option<&Map<String, Value>>,
    fallback_id: &str,
) -> Option<Map<String, Value>> {
    let parent_id = parent_subagent_id(input, meta, fallback_id)?;
    let loaded = load_subagent(text_of(input, "session_id"), &parent_id)?;
    Some(verify_subagent(&parent_input(input, &parent_id), loaded))
}

const ANCESTOR_DEPTH_MAX: usize = 4;

/// The AWM agents waiting on this subagent: those of its ancestor subagents (at most 4 levels), then the session's.
/// Empty outside a subagent.
pub fn ancestor_agent_ids(input: &Value, state: &Map<String, Value>) -> Vec<String> {
    let (session_id, agent_id) = (text_of(input, "session_id"), text_of(input, "agent_id"));
    let mut ids: Vec<String> = Vec::new();
    if session_id.is_empty() || agent_id.is_empty() {
        return ids;
    }
    let mut add = |id: Option<&str>| {
        let id = id.map(plain_agent_id).unwrap_or_default();
        if !id.is_empty() && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    };
    let mut seen = vec![without_agent_prefix(agent_id).to_owned()];
    let mut current = input.clone();
    for _ in 0..ANCESTOR_DEPTH_MAX {
        let meta = read_subagent_meta(&current);
        let Some(parent_id) =
            parent_subagent_id(&current, meta.as_ref(), "").filter(|id| !seen.contains(id))
        else {
            break;
        };
        let agent_of = |saved: Option<Map<String, Value>>| {
            js::text(js::get(&saved?, "agentId")).map(str::to_owned)
        };
        let agent = agent_of(load_subagent(session_id, &parent_id))
            .or_else(|| agent_of(load_subagent_credential(session_id, &parent_id)));
        add(agent.as_deref());
        current = parent_input(input, &parent_id);
        seen.push(parent_id);
    }
    add(js::text(js::get(state, "agentId")));
    ids
}

/// Who a hook acts as.
#[derive(Clone, Debug, PartialEq)]
pub struct Actor {
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    /// Such a hook must not move the session (current task, identity).
    pub in_subagent: bool,
}

/// Inside a subagent: its mapping, or without one that of the subagent that spawned it, each value falling back to the
/// session's; otherwise the session's values.
pub fn session_actor(input: &Value, state: &Map<String, Value>) -> Actor {
    let owned = |v: &Value| v.as_str().map(str::to_owned);
    let mut actor = Actor {
        agent_id: owned(js::get(state, "agentId")),
        task_id: owned(js::get(state, "taskId")),
        subtask_id: None,
        in_subagent: false,
    };
    let subagent_id = text_of(input, "agent_id");
    if subagent_id.is_empty() {
        return actor;
    }
    actor.in_subagent = true;
    let sub = match load_subagent(text_of(input, "session_id"), subagent_id) {
        Some(own) => Some(verify_subagent(input, own)),
        None => parent_subagent(input, read_subagent_meta(input).as_ref(), ""),
    };
    if let Some(sub) = sub {
        let field = |key| js::text(js::get(&sub, key)).map(str::to_owned);
        actor.agent_id = field("agentId").or(actor.agent_id);
        actor.task_id = field("taskId").or(actor.task_id);
        actor.subtask_id = field("subtaskId");
    }
    actor
}
