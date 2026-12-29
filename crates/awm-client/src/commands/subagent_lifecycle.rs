//! Subagents on the board: one subtask and one agentId per subagent of the session's current task.
//! - PreToolUse on Agent / Task: remembers the call in a pending file (SubagentStart carries no prompt).
//! - SubagentStart: claims its pending call, creates (or takes the delegated) subtask, registers the subagent, saves
//!   its mapping and tells it its agentId and step.
//! - PreToolUse on SubagentHandback: keeps the hand-back message as the subagent's report.
//! - SubagentStop: writes the report note and the effort, and closes the step; a parked subagent keeps its mapping.
//!
//! Claude Code writes a subagent's meta and transcript only after SubagentStart returns, so in practice every start
//! guesses its call. A guess is ambiguous when other calls of the same burst could be meant and one of them is
//! delegated: the subagent then reads its task from its own `AWM-Delegate:` line, and `verify_subagent` corrects the
//! mapping on its first hook. plugin/README.md has the full rules.

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, ErrorKind};
use std::process::ExitCode;
use std::time::SystemTime;

use serde_json::{Map, Value, json};

use crate::agents::headers_of;
use crate::api::{Error, Request, api};
use crate::env::debug;
use crate::hook::{self, emit};
use crate::identity::project_identity;
use crate::js;
use crate::outbox::send_or_queue;
use crate::secrets::{
    agent_credential_of, agent_secret_for, plain_agent_id, remember_secret, secret_patch,
};
use crate::settings::hook_enabled;
use crate::state::{
    agent_name, load_state, load_subagent, load_subagent_credential, load_subagent_step, mkdir,
    pending_dir, pending_path, read_names, read_object, remove_subagent, save_subagent,
    save_subagent_credential, save_subagent_step,
};
use crate::steps::{remove_stray_subtask, restore_step_subtask};
use crate::subagent::{
    INBOX_DIGEST_AGENT_TYPE, REVIEWER_AGENT_TYPE, is_delegate_agent_type, is_toolless_agent_type,
    light_agent_type, parent_subagent, parse_delegate_marker, read_subagent_meta, subagent_prompt,
    subtask_title, text_of, verify_subagent, without_agent_prefix,
};
use crate::text::{PROTOCOL_VERSION, template};
use crate::transcript::{TRANSCRIPT_MAX_BYTES, effort_of, transcript_usage};

const PENDING_MAX_AGE_MS: f64 = 10.0 * 60.0 * 1000.0;
/// How long a claimed call (`<toolUseId>.claimed`) still counts for the ambiguity check of a parallel start.
const CLAIMED_KEEP_MS: f64 = 15.0 * 1000.0;
const PROMPT_MAX: usize = 2000;
const REPORT_MAX: usize = 2000;

pub fn run() -> ExitCode {
    hook::run("subagent-lifecycle", |input| {
        if text_of(input, "session_id").is_empty() {
            return Ok(());
        }
        // Repo setting hooks.subagents: false turns the whole hook off.
        if !hook_enabled(&cwd_of(input), "subagents") {
            return Ok(());
        }
        match text_of(input, "hook_event_name") {
            "PreToolUse" if input["tool_name"] == "SubagentHandback" => remember_handback(input),
            "PreToolUse" => remember_call(input),
            "SubagentStart" => subagent_start(input),
            "SubagentStop" => subagent_stop(input),
            _ => Ok(()),
        }
    })
}

/// `input.cwd || process.cwd()`.
fn cwd_of(input: &Value) -> String {
    match text_of(input, "cwd") {
        "" => std::env::current_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_default(),
        cwd => cwd.to_owned(),
    }
}

/// `map[key]` when it is a string, else `''`.
fn field<'a>(map: &'a Map<String, Value>, key: &str) -> &'a str {
    js::get(map, key).as_str().unwrap_or_default()
}

fn or<'a>(a: &'a str, b: &'a str) -> &'a str {
    if a.is_empty() { b } else { a }
}

fn or_null(s: &str) -> Value {
    js::text(&Value::from(s)).into()
}

// ---------------------------------------------------------------------------
// Pending calls
// ---------------------------------------------------------------------------

/// A remembered Agent / Task call.
#[derive(Clone, Default)]
struct Call {
    tool_use_id: String,
    subagent_type: String,
    description: String,
    prompt: String,
    /// The subagent that made the call (a nested spawn).
    caller_agent_id: String,
    at: i64,
}

impl Call {
    fn is_delegated(&self) -> bool {
        parse_delegate_marker(&self.prompt).is_some()
    }

    fn has_type(&self, agent_type: &str) -> bool {
        !agent_type.is_empty() && self.subagent_type.to_lowercase() == agent_type.to_lowercase()
    }
}

/// `None` when the file is missing or corrupt.
fn read_call(file: &str) -> Option<Call> {
    let entry = read_object(file)?;
    let text = |key| field(&entry, key).to_owned();
    Some(Call {
        tool_use_id: text("toolUseId"),
        subagent_type: text("subagentType"),
        description: text("description"),
        prompt: text("prompt"),
        caller_agent_id: text("callerAgentId"),
        at: js::date_parse(field(&entry, "at")).unwrap_or(0),
    })
}

fn age_ms(file: &str) -> Option<f64> {
    Some(js::now_ms() as f64 - js::mtime_ms(file)?)
}

/// Deletes the pending files of calls whose subagent never started, and old claimed ones.
fn prune_pending(dir: &str) {
    for name in read_names(dir).unwrap_or_default() {
        let max_age = if name.ends_with(".json") {
            PENDING_MAX_AGE_MS
        } else if name.ends_with(".claimed") {
            CLAIMED_KEEP_MS
        } else {
            continue;
        };
        let file = js::join(&[dir, &name]);
        if age_ms(&file).is_some_and(|age| age > max_age) {
            let _ = fs::remove_file(&file);
        }
    }
}

/// PreToolUse on Agent / Task: one pending file per call, keyed by tool_use_id.
fn remember_call(input: &Value) -> Result<(), Error> {
    let session_id = text_of(input, "session_id");
    let is_call = matches!(text_of(input, "tool_name"), "Agent" | "Task");
    if !is_call || !js::truthy(&input["tool_use_id"]) {
        return Ok(());
    }
    let args = &input["tool_input"];
    let nested = js::truthy(&input["agent_id"]);
    // A delegated call names its own task, and an agent started inside a subagent may act for that subagent: both are
    // remembered without a current task.
    if !js::truthy(js::get(&load_state(session_id), "taskId"))
        && parse_delegate_marker(text_of(args, "prompt")).is_none()
        && !nested
    {
        return Ok(());
    }
    let dir = pending_dir(session_id);
    prune_pending(&dir);
    mkdir(&dir, 0o777)?;
    let tool_use_id = js::string(&input["tool_use_id"]);
    let mut entry = json!({
        "toolUseId": tool_use_id,
        "subagentType": text_of(args, "subagent_type"),
        "description": text_of(args, "description"),
        "prompt": js::slice(text_of(args, "prompt"), PROMPT_MAX),
        "at": js::to_iso(js::now_ms()),
    });
    if nested {
        entry["callerAgentId"] = js::string(&input["agent_id"]).into();
    }
    fs::write(
        pending_path(session_id, &tool_use_id),
        js::stringify(&entry),
    )?;
    Ok(())
}

/// The `.claimed` name of a pending `.json` file.
fn claimed_file(file: &str) -> String {
    format!("{}.claimed", file.strip_suffix(".json").unwrap_or(file))
}

/// Claims a pending file by an atomic rename to `.claimed`, whose mtime becomes the claim time. False when another
/// start, of this client or of Node, took it first.
fn claim_file(file: &str) -> bool {
    let claimed = claimed_file(file);
    if let Err(err) = fs::rename(file, &claimed) {
        if err.kind() != ErrorKind::NotFound {
            debug(format_args!("pending claim failed: {err}"));
        }
        return false;
    }
    // Pruned meanwhile: the claim still holds.
    let _ = File::options()
        .write(true)
        .open(&claimed)
        .and_then(|f| f.set_modified(SystemTime::now()));
    true
}

/// Claims the pending call of a starting subagent, and whether it is certainly its own: the one its meta names. Else a
/// guess: the oldest call of its type with the meta's description, the oldest of its type, the oldest.
fn claim_pending(
    session_id: &str,
    agent_type: &str,
    meta: Option<&Map<String, Value>>,
) -> Option<(Call, bool)> {
    let of_meta = |key| meta.map(|m| field(m, key)).unwrap_or_default();
    let tool_use_id = of_meta("toolUseId");
    if !tool_use_id.is_empty() {
        let file = pending_path(session_id, tool_use_id);
        if let Some(call) = read_call(&file).filter(|_| claim_file(&file)) {
            return Some((call, true));
        }
    }
    guess_pending(session_id, agent_type, of_meta("description")).map(|call| (call, false))
}

fn guess_pending(session_id: &str, agent_type: &str, description: &str) -> Option<Call> {
    let dir = pending_dir(session_id);
    prune_pending(&dir);
    let mut calls: Vec<(String, Call)> = read_names(&dir)
        .ok()?
        .into_iter()
        .filter(|name| name.ends_with(".json"))
        .filter_map(|name| {
            let call = read_call(&js::join(&[&dir, &name]))?;
            Some((name, call))
        })
        .collect();
    let rank = |call: &Call| match call.has_type(agent_type) {
        true if !description.is_empty() && call.description == description => 0,
        true => 1,
        false => 2,
    };
    // A delegate-type start never takes an unmarked call of another type.
    if is_delegate_agent_type(agent_type) {
        calls.retain(|(_, call)| rank(call) < 2 || call.is_delegated());
    }
    // Lower case: Node breaks a tie of the same millisecond with localeCompare.
    calls.sort_by_cached_key(|(name, call)| (rank(call), call.at, name.to_lowercase()));
    calls
        .into_iter()
        .find(|(name, _)| claim_file(&js::join(&[&dir, name])))
        .map(|(_, call)| call)
}

/// The calls a guessed start may belong to: the pending ones plus those claimed within `CLAIMED_KEEP_MS`, only those of
/// `agent_type` (all when none is).
fn burst_candidates(session_id: &str, agent_type: &str) -> Vec<Call> {
    let dir = pending_dir(session_id);
    let mut seen = BTreeSet::new();
    let mut calls = Vec::new();
    for name in read_names(&dir).unwrap_or_default() {
        let file = js::join(&[&dir, &name]);
        let (key, call) = if let Some(key) = name.strip_suffix(".json") {
            // Claimed between the listing and the read: read as `.claimed`.
            let call = || read_call(&file).or_else(|| read_call(&claimed_file(&file)));
            (key, (!seen.contains(key)).then(call))
        } else if let Some(key) = name.strip_suffix(".claimed") {
            let fresh = !seen.contains(key) && age_ms(&file).is_some_and(|a| a <= CLAIMED_KEEP_MS);
            (key, fresh.then(|| read_call(&file)))
        } else {
            continue;
        };
        if let Some(call) = call.flatten() {
            seen.insert(key.to_owned());
            calls.push(call);
        }
    }
    if calls.iter().any(|call| call.has_type(agent_type)) {
        calls.retain(|call| call.has_type(agent_type));
    }
    calls
}

/// How many delegation targets the calls name; a call without a marker is its own.
fn target_count(calls: &[Call]) -> usize {
    let target = |(i, call): (usize, &Call)| match parse_delegate_marker(&call.prompt) {
        Some(m) => format!("task:{}/{}", m.task_id, m.subtask_id.unwrap_or_default()),
        None if call.tool_use_id.is_empty() => format!("call:{i}"),
        None => format!("call:{}", call.tool_use_id),
    };
    calls
        .iter()
        .enumerate()
        .map(target)
        .collect::<BTreeSet<_>>()
        .len()
}

/// The role every delegated call names, `None` when they differ or name none.
fn shared_role(calls: &[Call]) -> Option<&'static str> {
    let mut roles = calls
        .iter()
        .filter_map(|call| parse_delegate_marker(&call.prompt))
        .map(|marker| marker.role);
    let first = roles.next()?;
    first.filter(|_| roles.all(|role| role == first))
}

// ---------------------------------------------------------------------------
// SubagentStart
// ---------------------------------------------------------------------------

/// How a subagent works from its own `AWM-Delegate:` line (the start hook could not tell its task).
const DELEGATE_LINE_HELP: &str = "With a subtask: use its subtaskId for add_note / add_links. With only a task: \
     claim_task it and work through its subtasks.";

/// The five rules of a subagent's start context, in the variant of what it owns: rules 2 and 5 differ.
fn rules(statuses: &str, handoff: &str) -> String {
    format!(
        "Rules: 1 heartbeat: every AWM call carries your agentId; make one at least every 10 min. 2 update_subtask\
         {statuses}. 3 add_note for blockers (a subtask \"blocked\" plus the note when something external stops you). \
         4 add_links after commits (the plugin links its own). 5 handoff: {handoff}. Everything else: MCP resource \
         awm://guide."
    )
}

fn rules_task() -> String {
    rules(
        " in_progress before, done after each subtask",
        "update_task status \"done\" (\"in_review\" when the project requires review) with summary {changed, files, \
         remaining}",
    )
}

fn rules_step() -> String {
    rules(
        ": leave statuses to the orchestrator",
        "your final message is the step's report",
    )
}

fn rules_either() -> String {
    rules(
        " in_progress/done only for a task you own (a step: leave statuses to the orchestrator)",
        "update_task summary {changed, files, remaining} for a task you own; for a step your final message is the \
         report",
    )
}

/// The whole context of a subagent the board gave no credential: it must not call AWM tools (AWM-545).
const NO_AWM_IDENTITY: &str = "You have no AWM identity in this run: do not call AWM tools (they will fail with 403); \
     report progress and results to your parent in your final message.";

fn emit_context(context: &str) {
    emit(&json!({
        "hookSpecificOutput": { "hookEventName": "SubagentStart", "additionalContext": context },
    }));
}

/// SubagentStart of a light plugin agent: no subtask, no agent. It acts as `agent_id`, the subagent that spawned it or
/// the session's agent; test-runner gets nothing (its result goes back to the parent).
fn light_start(light: &str, agent_id: &str, name: &str, project_id: &Value, session_id: &str) {
    if light == "awm:test-runner" || agent_id.is_empty() {
        return;
    }
    if agent_secret_for(agent_id, session_id).is_empty() {
        emit_context(NO_AWM_IDENTITY);
        return;
    }
    let credential = agent_credential_of(agent_id, session_id);
    let who = match name {
        "" => String::new(),
        name => format!(" \"{name}\""),
    };
    let project = if js::truthy(project_id) {
        format!(" (projectId {})", js::string(project_id))
    } else {
        String::new()
    };
    let what = match light {
        INBOX_DIGEST_AGENT_TYPE => "(read_messages and the like); the inbox belongs to it",
        REVIEWER_AGENT_TYPE => {
            "and pass it as --agent to awm-review.mjs apply; the review subtasks are filed as it"
        }
        _ => "unless your prompt names another agentId; your notes and message are written as it",
    };
    emit_context(&format!(
        "You work on the AWM board as your parent agent{who}: pass its agentId {credential}{project} to every AWM call \
         {what}. Skip register_agent; the AWM plugin creates no subtask for you."
    ));
}

/// The first 8 chars of the agent_id after a leading `agent-` (real ids may all start with it).
fn subagent_suffix(id: &str) -> String {
    let short = js::slice(without_agent_prefix(id), 8);
    if short.is_empty() {
        js::slice(id, 8)
    } else {
        short
    }
}

/// A board identity for the subagent: the register answer, with the secret in hand as `agentSecret`.
struct Registered {
    answer: Value,
    /// The answer names a credential state but leaves no secret in hand (withheld): no usable identity.
    no_credential: bool,
}

/// Registers the subagent; `None` when the board refused it or is down.
fn register(
    session_id: &str,
    subagent_id: &str,
    name: &str,
    mut body: Value,
    parent_agent_id: &str,
) -> Option<Registered> {
    // Claude Code fires SubagentStart again when it resumes a background subagent: presenting the secret of the first
    // start makes the board keep it.
    let prior = load_subagent_credential(session_id, subagent_id).unwrap_or_default();
    let prior_secret = if field(&prior, "agentName") == name {
        field(&prior, "agentSecret")
    } else {
        ""
    };
    let post = |body: &Value| {
        let mut request = Request {
            body: Some(body.clone()),
            ..Request::default()
        };
        if !prior_secret.is_empty() {
            let header = ("x-awm-agent-secret".to_owned(), prior_secret.to_owned());
            request.headers.push(header);
        }
        api("POST", "/api/agents/register", request)
    };
    let without_parent = body.clone();
    if !parent_agent_id.is_empty() {
        body["parentAgentId"] = parent_agent_id.into();
    }
    // A parent the board rejects (400: not an agent of this project) never costs the subagent its identity.
    let result = post(&body).or_else(|err| {
        if parent_agent_id.is_empty() || err.status() != Some(400) {
            return Err(err);
        }
        debug(format_args!(
            "subagent parent {parent_agent_id} rejected: {err}"
        ));
        post(&without_parent)
    });
    let mut answer = match result {
        Ok(answer) => answer,
        Err(err) => {
            debug(format_args!("subagent register failed: {err}"));
            return None;
        }
    };
    let agent_id = answer["agentId"].as_str()?.to_owned();
    let issued = secret_patch(&answer);
    let kept = if field(&prior, "agentId") == agent_id {
        prior_secret
    } else {
        ""
    };
    let secret = or(field(&issued, "agentSecret"), kept).to_owned();
    if !secret.is_empty() {
        answer["agentSecret"] = secret.as_str().into();
    }
    remember_secret(&agent_id, &secret);
    save_subagent_credential(session_id, subagent_id, &agent_id, name, &secret);
    Some(Registered {
        no_credential: js::truthy(&answer["credential"]) && secret.is_empty(),
        answer,
    })
}

/// The wake of a parked subagent: it keeps its mapping and identity; its effort must not count the parked time.
fn wake(session_id: &str, subagent_id: &str, mut mapping: Map<String, Value>) -> Result<(), Error> {
    let at = |key| js::date_parse(field(&mapping, key));
    let (Some(started), Some(parked)) = (at("startedAt"), at("parkedAt")) else {
        return Err(Error::Other("Invalid time value".to_owned()));
    };
    let started_at = js::to_iso(started + js::now_ms() - parked);
    mapping.shift_remove("parkedAt");
    mapping.shift_remove("parkDeadline");
    mapping.insert("startedAt".to_owned(), started_at.into());
    Ok(save_subagent(session_id, subagent_id, &mapping)?)
}

fn subagent_start(input: &Value) -> Result<(), Error> {
    let session_id = text_of(input, "session_id");
    let subagent_id = text_of(input, "agent_id");
    if subagent_id.is_empty() {
        return Ok(());
    }
    if let Some(mapping) = load_subagent(session_id, subagent_id)
        && js::truthy(js::get(&mapping, "parkedAt"))
    {
        return wake(session_id, subagent_id, mapping);
    }
    let state = load_state(session_id);
    let session_agent = field(&state, "agentId");
    let agent_type = text_of(input, "agent_type");
    let meta = read_subagent_meta(input);
    let claimed = claim_pending(session_id, agent_type, meta.as_ref());
    let exact = claimed.as_ref().is_some_and(|(_, exact)| *exact);
    let mut pending = claimed.map(|(call, _)| call).unwrap_or_default();
    let caller_id = pending.caller_agent_id.clone();
    let parent = || parent_subagent(input, meta.as_ref(), &caller_id);
    // Matched by agent_type, else by the type of the call.
    if let Some(light) =
        light_agent_type(agent_type).or_else(|| light_agent_type(&pending.subagent_type))
    {
        let parent = parent().filter(|p| !field(p, "agentId").is_empty());
        let identity = parent.as_ref().unwrap_or(&state);
        light_start(
            light,
            field(identity, "agentId"),
            field(identity, "agentName"),
            js::get(&state, "projectId"),
            session_id,
        );
        return Ok(());
    }
    // The subagent's own prompt, when already written, beats a guessed call: it may be a sibling's, whose description
    // would mistitle this step.
    let own_prompt = if exact { None } else { subagent_prompt(input) };
    let verified = exact || own_prompt.is_some();
    if let Some(prompt) = own_prompt {
        let own = js::slice(&prompt, PROMPT_MAX);
        if pending.prompt != own {
            pending.description.clear();
        }
        pending.prompt = own;
    }
    let toolless = is_toolless_agent_type(agent_type);
    let delegated = parse_delegate_marker(&pending.prompt);
    // A delegate-type agent whose task nothing tells is never a step of the session's task (it may belong to another
    // orchestrator of the same session): it reads its task from its own prompt.
    let unbound = delegated.is_none()
        && !verified
        && (is_delegate_agent_type(agent_type) || is_delegate_agent_type(&pending.subagent_type));
    // Without a marker the subagent becomes a step of its spawner's task, else of the session's.
    let spawner = if delegated.is_some() || unbound {
        None
    } else {
        parent().filter(|p| !field(p, "taskId").is_empty())
    };
    let (owner_task, owner_agent) = match &spawner {
        Some(s) => (field(s, "taskId"), or(field(s, "agentId"), session_agent)),
        None => (field(&state, "taskId"), session_agent),
    };
    let candidates = if verified || unbound {
        Vec::new()
    } else {
        burst_candidates(session_id, agent_type)
    };
    let ambiguous = if delegated.is_some() {
        target_count(&candidates) > 1
    } else {
        candidates.iter().any(Call::is_delegated)
    };
    let has_owner = !owner_task.is_empty() && !owner_agent.is_empty();
    if delegated.is_none() && !unbound && !ambiguous && !has_owner {
        return Ok(());
    }
    // A step of the owner's task; else delegated, or without a task until the subagent's own prompt tells it.
    let is_step = delegated.is_none() && !unbound && has_owner;
    let task_id = match &delegated {
        Some(marker) => marker.task_id.as_str(),
        None if is_step => owner_task,
        None => "",
    };
    let title = subtask_title(&pending.description, &pending.prompt, agent_type);
    let role = if ambiguous {
        shared_role(&candidates)
    } else if unbound {
        Some("implementer")
    } else {
        delegated.as_ref().and_then(|marker| marker.role)
    };
    if ambiguous {
        debug(format_args!(
            "subagent {subagent_id}: ambiguous binding ({} parallel calls), guessed task {}",
            candidates.len(),
            or(task_id, "null"),
        ));
    }

    let mut subtask_id = delegated
        .as_ref()
        .and_then(|marker| marker.subtask_id.clone())
        .unwrap_or_default();
    if is_step {
        // A resumed subagent (SubagentStop closed its step and removed the mapping) reopens its earlier step.
        if let Some(earlier) = load_subagent_step(session_id, subagent_id)
            && field(&earlier, "taskId") == task_id
        {
            subtask_id = field(&earlier, "subtaskId").to_owned();
        }
        if subtask_id.is_empty() {
            let request = Request {
                body: Some(json!({ "titles": [title] })),
                headers: headers_of(owner_agent, ""),
                ..Request::default()
            };
            let path = format!("/api/tasks/{}/subtasks", js::encode_uri_component(task_id));
            match api("POST", &path, request) {
                Ok(created) => {
                    subtask_id = created[0]["id"].as_str().unwrap_or_default().to_owned();
                }
                Err(err) => debug(format_args!("subagent subtask not created: {err}")),
            }
            if subtask_id.is_empty() {
                if !toolless {
                    emit_context(NO_AWM_IDENTITY);
                }
                return Ok(());
            }
            save_subagent_step(session_id, subagent_id, task_id, &subtask_id);
        }
    }

    let session_name = match field(&state, "agentName") {
        "" => agent_name(session_id),
        name => name.to_owned(),
    };
    let name = format!("{session_name}/sub-{}", subagent_suffix(subagent_id));
    // A tool-less agent could not use its agentId: its subtask is written as the parent.
    let registered = if toolless {
        None
    } else {
        let identity = project_identity(&cwd_of(input));
        let project = match js::get(&state, "projectName") {
            name if js::truthy(name) => name.clone(),
            _ => identity.name.as_str().into(),
        };
        let mut body = json!({ "name": name, "project": project });
        if !identity.root_path.is_empty() {
            body["rootPath"] = identity.root_path.as_str().into();
        }
        body["protocolVersion"] = PROTOCOL_VERSION.into();
        if let Some(role) = role {
            body["role"] = role.into();
        }
        // The mapped subagent that spawned this one, else the session's agent; never a credential.
        let parent = parent().unwrap_or_default();
        let parent_id = plain_agent_id(or(field(&parent, "agentId"), session_agent));
        register(session_id, subagent_id, &name, body, parent_id)
    };
    let answer = registered.as_ref().map(|r| &r.answer);

    // Saved before the PATCH: a hook killed during it still leaves a mapping that SubagentStop can close.
    let mut mapping = Map::new();
    let mut set = |key: &str, value: Value| {
        mapping.insert(key.to_owned(), value);
    };
    set("subtaskId", or_null(&subtask_id));
    set("taskId", or_null(task_id));
    set(
        "agentId",
        answer.map(|a| a["agentId"].clone()).unwrap_or_default(),
    );
    if let Some(secret) = answer.map(|a| &a["agentSecret"]).filter(|s| js::truthy(s)) {
        set("agentSecret", secret.clone());
    }
    set("agentName", answer.map(|_| name.as_str()).into());
    set("title", title.as_str().into());
    set("startedAt", js::to_iso(js::now_ms()).into());
    // Its own type, not the claimed call's: verify_subagent decides from it whether a dropped delegation needs a step.
    if !agent_type.is_empty() {
        set("agentType", agent_type.into());
    }
    if let Some(marker) = &delegated {
        set("delegated", true.into());
        set("role", marker.role.into());
    }
    for (key, on) in [
        ("verified", verified),
        ("ambiguous", ambiguous),
        // Created by the hook itself: verify_subagent deletes it when it rebinds the subagent elsewhere.
        ("autoSubtask", is_step),
        ("unbound", unbound),
    ] {
        if on {
            set(key, true.into());
        }
    }
    save_subagent(session_id, subagent_id, &mapping)?;

    if !subtask_id.is_empty() {
        let sent = send_or_queue(
            "PATCH",
            &format!("/api/subtasks/{}", js::encode_uri_component(&subtask_id)),
            json!({ "status": "in_progress" }),
            or(field(&mapping, "agentId"), owner_agent),
            session_id,
        );
        if let Err(err) = sent {
            debug(format_args!("subagent subtask not set in_progress: {err}"));
        }
    }

    // A tool-less agent cannot call AWM: no instruction line.
    if toolless {
        return Ok(());
    }
    let Some(answer) = registered.filter(|r| !r.no_credential).map(|r| r.answer) else {
        emit_context(NO_AWM_IDENTITY);
        return Ok(());
    };
    let with_role = role.map(|r| format!(" with role {r}")).unwrap_or_default();
    let identity_line = format!(
        "You are registered on the AWM board as agent \"{name}\" (agentId {}, projectId {}){with_role} by the AWM \
         plugin: reuse this agentId (pass it to every AWM call) and skip register_agent.",
        agent_credential_of(field(&mapping, "agentId"), ""),
        template(answer.get("projectId")),
    );
    let (task_line, rules) = if ambiguous && delegated.is_none() {
        let own = if subtask_id.is_empty() {
            "Otherwise the plugin records no AWM step for you: just return your report.".to_owned()
        } else {
            format!(
                "Otherwise your step is subtask #{subtask_id} '{title}' of task #{task_id}: use subtaskId {subtask_id} \
                 for add_note / add_links."
            )
        };
        let line = format!(
            "Several subagents started at once, some of them delegated, so the plugin cannot tell which Agent call is \
             yours. If your prompt has an \"AWM-Delegate:\" line at the top, your AWM task (and subtask, if the line \
             names one) is named on the \"AWM-Delegate:\" line at the top of your prompt: {DELEGATE_LINE_HELP} {own}"
        );
        (line, rules_either())
    } else if ambiguous || unbound {
        // No task id: the guess may be another delegate's task.
        let why = if unbound {
            "the plugin could not match you to its Agent call"
        } else {
            "several delegated subagents started at once, so the plugin cannot tell which one is yours"
        };
        let line = format!(
            "Your AWM task (and subtask, if the line names one) is named on the \"AWM-Delegate:\" line at the top of \
             your prompt; {why}. {DELEGATE_LINE_HELP}"
        );
        (line, rules_either())
    } else if delegated.is_some() && subtask_id.is_empty() {
        let line = format!(
            "Your AWM task is #{task_id} (delegated to you): claim_task it and work through its subtasks; the \
             orchestrator reads your handoff. The plugin links your commits to it."
        );
        (line, rules_task())
    } else if delegated.is_some() {
        let line = format!(
            "Your step is subtask #{subtask_id} of task #{task_id} (delegated to you): use subtaskId {subtask_id} for \
             add_note / add_links."
        );
        (line, rules_step())
    } else {
        let line = format!(
            "Your step is subtask #{subtask_id} '{title}' of task #{task_id}. If your prompt assigns you another AWM \
             task or subtask, work on that one instead (this step only records your report). Otherwise use subtaskId \
             {subtask_id} for add_note / add_links. With no AWM tools, just return your report."
        );
        (line, rules_step())
    };
    emit_context(&format!("{identity_line} {task_line} {rules}"));
    Ok(())
}

// ---------------------------------------------------------------------------
// The report and SubagentStop
// ---------------------------------------------------------------------------

/// PreToolUse on SubagentHandback inside a known subagent: keeps the message in its mapping for SubagentStop.
fn remember_handback(input: &Value) -> Result<(), Error> {
    let session_id = text_of(input, "session_id");
    let subagent_id = text_of(input, "agent_id");
    let Some(mut mapping) = load_subagent(session_id, subagent_id) else {
        return Ok(());
    };
    let message = js::trim(text_of(&input["tool_input"], "message"));
    if message.is_empty() {
        return Ok(());
    }
    mapping.insert("handback".to_owned(), js::clip(message, REPORT_MAX).into());
    Ok(save_subagent(session_id, subagent_id, &mapping)?)
}

/// Text of an assistant message's content (string, or the joined text blocks).
fn content_text(content: &Value) -> String {
    let joined;
    let text = match content {
        Value::String(s) => s,
        Value::Array(blocks) => {
            joined = blocks
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            &joined
        }
        _ => "",
    };
    js::trim(text).to_owned()
}

/// What a subagent transcript says of its report, `''` when nothing.
#[derive(Default)]
struct Report {
    /// The message of its last SubagentHandback call.
    handback: String,
    /// Its last non-empty assistant text.
    text: String,
}

impl Report {
    fn read_line(&mut self, line: &str) {
        if !line.contains("\"assistant\"") {
            return;
        }
        let Some(entry) = js::parse(line).filter(|e| e["type"] == "assistant") else {
            return;
        };
        let content = &entry["message"]["content"];
        let text = content_text(content);
        if !text.is_empty() {
            self.text = text;
        }
        for block in content.as_array().into_iter().flatten() {
            if block["type"] == "tool_use" && block["name"] == "SubagentHandback" {
                let message = js::trim(text_of(&block["input"], "message"));
                if !message.is_empty() {
                    self.handback = message.to_owned();
                }
            }
        }
    }
}

/// Empty for a missing or oversized file; an unreadable rest leaves what was found so far.
fn transcript_report(path: &str) -> Report {
    let mut report = Report::default();
    if path.is_empty() || !fs::metadata(path).is_ok_and(|m| m.len() <= TRANSCRIPT_MAX_BYTES) {
        return report;
    }
    let Ok(file) = File::open(path) else {
        return report;
    };
    let mut reader = BufReader::new(file);
    let mut raw = Vec::new();
    while reader.read_until(b'\n', &mut raw).is_ok_and(|n| n > 0) {
        // The line ends of Node's readline: also a lone CR, U+2028 and U+2029.
        for line in String::from_utf8_lossy(&raw).split(['\n', '\r', '\u{2028}', '\u{2029}']) {
            report.read_line(line);
        }
        raw.clear();
    }
    report
}

/// `parked` / `done` / `blocked` of a report whose first non-empty line is `AWM-Result: <value> ...`.
fn result_of(report: &str) -> Option<&'static str> {
    let value = report
        .trim_start_matches(js::is_space)
        .strip_prefix("AWM-Result:")?
        .trim_start_matches([' ', '\t']);
    ["parked", "done", "blocked"].into_iter().find(|result| {
        value.strip_prefix(result).is_some_and(|rest| {
            !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
    })
}

/// The board's park record of the agent on the task. `None` when the board cannot be read: the report's result line
/// then decides alone.
fn park_record(task_id: &str, agent_id: &str) -> Option<Value> {
    if agent_id.is_empty() {
        return None;
    }
    let request = Request {
        headers: headers_of(agent_id, ""),
        ..Request::default()
    };
    let path = format!("/api/tasks/{}", js::encode_uri_component(task_id));
    match api("GET", &path, request) {
        Ok(task) => task["parked"]
            .as_array()?
            .iter()
            .find(|p| p["agentId"] == plain_agent_id(agent_id))
            .cloned(),
        Err(err) => {
            debug(format_args!("park record not read: {err}"));
            None
        }
    }
}

fn subagent_stop(input: &Value) -> Result<(), Error> {
    let session_id = text_of(input, "session_id");
    let subagent_id = text_of(input, "agent_id");
    let Some(loaded) = load_subagent(session_id, subagent_id) else {
        return Ok(());
    };
    // The transcript exists now: an unverified mapping is checked, its stray subtask deleted and a missing step
    // restored here, before the mapping goes and the after-step of the hook no longer finds it.
    let checked = remove_stray_subtask(input, verify_subagent(input, loaded));
    let mut sub = restore_step_subtask(input, checked);
    let task_id = field(&sub, "taskId").to_owned();
    if task_id.is_empty() {
        remove_subagent(session_id, subagent_id);
        return Ok(());
    }
    let transcript = text_of(input, "agent_transcript_path");
    let own_agent = field(&sub, "agentId").to_owned();
    let state = load_state(session_id);
    let agent_id = or(&own_agent, field(&state, "agentId"));
    // The hand-back is the report; last_assistant_message then holds only closing text, if any.
    let saved = js::trim(field(&sub, "handback")).to_owned();
    let read = saved.is_empty().then(|| transcript_report(transcript));
    // The transcript still ends its hand-backs with the parked one when the woken agent answers in plain text.
    let from_transcript = read.as_ref().map_or("", |r| {
        let stale = *js::get(&sub, "parkedHandback") == js::clip(&r.handback, REPORT_MAX);
        if stale { "" } else { &r.handback }
    });
    let last = js::trim(text_of(input, "last_assistant_message"));
    let last_text = read.as_ref().map_or("", |r| &r.text);
    let report = or(or(&saved, from_transcript), or(last, last_text));
    let result = result_of(report);
    // Parked (AWM-679): an interim stop, so the step stays in_progress and the mapping stays for the next one. Only the
    // subagent's own record counts, never that of the session's agent.
    let record = park_record(&task_id, &own_agent);
    if result == Some("parked") || record.is_some() {
        let seen = read.unwrap_or_else(|| transcript_report(transcript));
        let handback = js::clip(or(&seen.handback, &saved), REPORT_MAX);
        sub.shift_remove("handback");
        sub.insert("parkedAt".to_owned(), js::to_iso(js::now_ms()).into());
        // It keeps the mapping past the 24 h prune (prune_subagent_files).
        match record.as_ref().and_then(|r| r.get("deadline")) {
            Some(deadline) => sub.insert("parkDeadline".to_owned(), deadline.clone()),
            None => sub.shift_remove("parkDeadline"),
        };
        sub.insert("parkedHandback".to_owned(), handback.into());
        return Ok(save_subagent(session_id, subagent_id, &sub)?);
    }
    // A subagent with its own task reports through that task's handoff. The task is not released: an orchestrator also
    // stops each time it waits for its background subagents (AWM-816).
    let subtask_id = field(&sub, "subtaskId");
    if subtask_id.is_empty() {
        remove_subagent(session_id, subagent_id);
        return Ok(());
    }
    let agent_type = or(text_of(input, "agent_type"), "subagent");
    let text = if report.is_empty() {
        "Subagent ended without a final report (error or interrupted).".to_owned()
    } else {
        format!(
            "Subagent report ({agent_type}):\n\n{}",
            js::clip(report, REPORT_MAX)
        )
    };
    let send = |method: &str, path: &str, body: Value, failed: &str| {
        if let Err(err) = send_or_queue(method, path, body, agent_id, session_id) {
            debug(format_args!("{failed}: {err}"));
        }
    };
    let notes = format!("/api/tasks/{}/notes", js::encode_uri_component(&task_id));
    send(
        "POST",
        &notes,
        json!({ "text": text, "subtaskId": subtask_id }),
        "subagent report note failed",
    );
    let step = format!("/api/subtasks/{}", js::encode_uri_component(subtask_id));
    if agent_id.is_empty() {
        debug("no agentId for the subagent or its session: subagent effort not sent");
    } else {
        let usage = transcript_usage(transcript, None, None, TRANSCRIPT_MAX_BYTES, true);
        let effort = effort_of(field(&sub, "startedAt"), usage.as_ref(), js::now_ms());
        if let Some(effort) = effort {
            let body = json!({ "effort": effort });
            send("PATCH", &step, body, "subagent effort not sent");
        }
    }
    let closed = !report.is_empty() && result != Some("blocked");
    let status = if closed { "done" } else { "blocked" };
    let body = json!({ "status": status });
    send("PATCH", &step, body, "subagent subtask not closed");
    remove_subagent(session_id, subagent_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn result_line() {
        assert_eq!(result_of("\n AWM-Result:\t parked: x"), Some("parked"));
        assert_eq!(result_of("AWM-Result:done"), Some("done"));
        assert_eq!(result_of("AWM-Result: blocked"), Some("blocked"));
        assert_eq!(result_of("AWM-Result: done-ish"), None);
        assert_eq!(result_of("AWM-Result: doneé"), Some("done"));
        assert_eq!(result_of("Report\nAWM-Result: done"), None);
    }
}
