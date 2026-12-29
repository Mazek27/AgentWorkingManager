//! `capture-state.mjs`: PostToolUse on AWM MCP tools. Remembers the session's agent, project, gate settings and current
//! task, what a finished handoff left open, and the pause / stop state; times subtasks from their status changes. Inside
//! a subagent the session's current task and identity stay as they are.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::agents::remember_control;
use crate::env::read_text;
use crate::hook;
use crate::js;
use crate::secrets::{plain_agent_id, secret_of_credential, secret_patch};
use crate::state::{load_state, load_subagent, save_state, save_subagent};
use crate::steps::track_subtask_transitions;
use crate::subagent::{session_actor, text_of};
use crate::text::{FINISHED_STATUSES, delivered_answers, normalize_control};
use crate::transcript::synced_transitions;

type Object = Map<String, Value>;

/// Tools whose result is a task.
const TASK_TOOLS: [&str; 6] = [
    "create_task",
    "get_task",
    "update_task",
    "sync_subtasks",
    "claim_task",
    "restore_task",
];
/// Results carry `{questionId, taskId, status}`: asking about / waiting on a task makes it current.
const QUESTION_TOOLS: [&str; 3] = ["ask_human", "wait_for_answer", "cancel_question"];

/// Keys a hook firing inside a subagent never writes: the orchestrator's current task, identity and Stop-hook flags.
const SESSION_ONLY_KEYS: [&str; 12] = [
    "taskId",
    "taskTitle",
    "lastFinishedTask",
    "lastRemindedAt",
    "versionCheckDue",
    "followUpsDue",
    "agentId",
    "agentName",
    "agentSecret",
    "projectId",
    "projectName",
    "gates",
];

const TYPED_LISTS: [&str; 3] = ["followUps", "ownerActions", "notVerified"];
const REMAINING_MAX: usize = 2000;

/// The `<tool>` of `mcp__awm__<tool>` / `mcp__plugin_awm_awm__<tool>`.
fn awm_tool(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("mcp__")?;
    let tool = rest
        .strip_prefix("plugin_awm_")
        .unwrap_or(rest)
        .strip_prefix("awm__")?;
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    (!tool.is_empty() && tool.bytes().all(word)).then_some(tool)
}

fn object(v: Value) -> Option<Object> {
    match v {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn parse_text(text: &str) -> Option<Value> {
    js::parse(text).filter(Value::is_object)
}

fn from_content(blocks: &[Value]) -> Option<Value> {
    blocks
        .iter()
        .filter(|b| b["type"] == "text")
        .find_map(|b| b["text"].as_str().and_then(parse_text))
}

/// `path.resolve(p)`.
fn resolve(p: &str) -> PathBuf {
    let full = if Path::new(p).is_absolute() {
        js::join(&[p])
    } else {
        let cwd = std::env::current_dir().unwrap_or_default();
        js::join(&[&cwd.to_string_lossy(), p])
    };
    // `components` drops a trailing separator.
    Path::new(&full).components().collect()
}

/// The `tool_response` itself, or for an oversized result (a notice instead of it) the parsed content of the saved file.
/// Only a file in a `tool-results` folder next to this session's transcript is read.
fn saved_response(input: &Value) -> Value {
    static SAVED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^Error: result \([^)]*\) exceeds maximum allowed tokens\. Output has been saved to ([^\n\r\x{2028}\x{2029}]+?)\.\r?\n")
            .expect("regex")
    });
    let resp = &input["tool_response"];
    let saved = || {
        let file = resolve(&SAVED.captures(resp.as_str()?)?[1]);
        let transcript = resolve(input["transcript_path"].as_str()?);
        let folder = file.parent()?;
        if !file.starts_with(transcript.parent()?) || folder.file_name()? != "tool-results" {
            return None;
        }
        js::parse(&read_text(&file.to_string_lossy())?)
    };
    saved().unwrap_or_else(|| resp.clone())
}

fn raw_result(resp: Value) -> Option<Value> {
    let resp = match resp {
        Value::String(s) => return parse_text(&s),
        Value::Array(blocks) => return from_content(&blocks),
        Value::Object(map) => map,
        _ => return None,
    };
    if js::truthy(js::get(&resp, "isError")) {
        return None;
    }
    if js::get(&resp, "structuredContent").is_object() {
        return resp.get("structuredContent").cloned();
    }
    if let Some(content) = js::get(&resp, "content").as_array() {
        return from_content(content);
    }
    if let Some(result) = js::get(&resp, "result").as_str() {
        return parse_text(result);
    }
    Some(Value::Object(resp))
}

/// The tool's JSON result. update_task answers `{ok, task, ...warnings}` since protocol 43: the task with the top-level
/// fields folded in, so older (flat) and newer servers read the same.
fn extract_result(resp: Value) -> Option<Object> {
    let mut data = object(raw_result(resp)?)?;
    if js::get(&data, "ok") == &Value::Bool(true) && js::get(&data, "task").is_object() {
        let mut task = data.shift_remove("task").and_then(object)?;
        task.extend(data);
        return Some(task);
    }
    Some(data)
}

/// Whether a `remaining` text means "nothing left" (en, pl, de, es, fr).
// shortcut: lower-cases instead of the `iu` flags, which differ only for letters no language above writes.
fn means_nothing(text: &str) -> bool {
    static NONE: LazyLock<Regex> = LazyLock::new(|| {
        let nothing = [
            r"none|n/a|na|nil|null|no|-+|—|–",
            r"nothing(?: left| to do| remaining)?",
            r"brak|nic(?: do zrobienia| więcej)?|nie dotyczy",
            r"nichts(?: zu tun| offen)?|keine[rs]?",
            r"nada(?: pendiente)?|ninguno|ninguna|no aplica",
            r"rien(?: à faire)?|aucune?|néant|sans objet",
        ]
        .join("|");
        Regex::new(&format!(
            r"^(?:{nothing})\.?(?:[ \t]+[-—–][ \t]+[^\n]{{1,80}})?$"
        ))
        .expect("regex")
    });
    NONE.is_match(&text.to_lowercase())
}

/// What a handoff left to file as board tasks (`{followUps}` or `{remaining}`), if anything. A typed handoff (any of
/// `TYPED_LISTS`, result else call) counts its `followUps` only; an old-style one counts a non-empty `remaining`.
fn handoff_open(result: &Object, args: &Value) -> Option<(&'static str, Value)> {
    let summaries = [js::get(result, "summary"), &args["summary"]];
    let typed = summaries
        .into_iter()
        .find(|s| TYPED_LISTS.iter().any(|k| s[*k].is_array()));
    if let Some(typed) = typed {
        let follow_ups: Vec<&str> = typed["followUps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| f["title"].as_str().map(js::trim))
            .filter(|title| !title.is_empty())
            .collect();
        return (!follow_ups.is_empty()).then(|| ("followUps", json!(follow_ups)));
    }
    let remaining = summaries
        .into_iter()
        .filter_map(|s| s["remaining"].as_str().map(js::trim))
        .find(|text| !text.is_empty())?;
    (!means_nothing(remaining)).then(|| ("remaining", js::slice(remaining, REMAINING_MAX).into()))
}

/// Subtask statuses (with the stored effort) a result reports: the update_subtask Subtask (or `results`) and the step
/// its startNext `started`, or the subtasks of a sync_subtasks TaskDetail that the call's items named.
fn subtask_transitions(tool: &str, result: Option<&Object>, args: &Value) -> Vec<Value> {
    let Some(result) = result else {
        return Vec::new();
    };
    if tool == "sync_subtasks" {
        return synced_transitions(&args["items"], &Value::Object(result.clone()));
    }
    if tool != "update_subtask" {
        return Vec::new();
    }
    let whole = Value::Object(result.clone());
    let rows = match js::get(result, "results").as_array() {
        Some(rows) => rows.iter().collect(),
        None => vec![&whole],
    };
    rows.into_iter()
        .chain([js::get(result, "started")])
        .filter_map(|r| {
            let id = if r["subtaskId"].is_null() {
                &r["id"]
            } else {
                &r["subtaskId"]
            };
            (id.is_string() && js::truthy(&r["status"]))
                .then(|| json!({ "subtaskId": id, "status": r["status"], "effort": r["effort"] }))
        })
        .collect()
}

/// Inside a delegated subagent with its own task (no subtask): a successful claim_task of another task moves the
/// subagent's mapping to it. The session's current task never changes here.
fn rebind_delegated(input: &Value, tool: &str, result: Option<&Object>) -> std::io::Result<()> {
    let id = result.and_then(|r| js::text(js::get(r, "id")));
    let (session_id, agent_id) = (text_of(input, "session_id"), text_of(input, "agent_id"));
    let Some(id) = id.filter(|_| tool == "claim_task") else {
        return Ok(());
    };
    let Some(mut sub) = load_subagent(session_id, agent_id) else {
        return Ok(());
    };
    if !js::truthy(js::get(&sub, "delegated"))
        || js::truthy(js::get(&sub, "subtaskId"))
        || js::get(&sub, "taskId") == id
    {
        return Ok(());
    }
    sub.insert("taskId".to_owned(), id.into());
    save_subagent(session_id, agent_id, &sub)
}

/// True for a get_task read of a task assigned to another agent: a read never makes someone else's task current.
fn foreign_read(tool: &str, result: &Object, state: &Object, patch: &Object) -> bool {
    if tool != "get_task" {
        return false;
    }
    let me = js::text(js::get(patch, "agentId"))
        .or_else(|| js::text(js::get(state, "agentId")).map(plain_agent_id));
    let assigned = js::get(result, "assignedAgentId").as_str();
    me.is_some_and(|me| assigned.is_some_and(|a| a != me))
}

fn put(patch: &mut Object, key: &str, value: impl Into<Value>) {
    patch.insert(key.to_owned(), value.into());
}

/// Takes the current task away.
fn clear_task(patch: &mut Object) {
    for key in ["taskId", "taskTitle", "lastRemindedAt"] {
        put(patch, key, Value::Null);
    }
}

/// What a task result changes. A key left out keeps the stored value, a `Null` deletes it.
fn task_patch(tool: &str, result: &Object, args: &Value, state: &Object, patch: &mut Object) {
    let id = js::get(result, "id");
    let title = js::get(result, "title");
    if js::truthy(js::get(result, "projectId")) {
        put(patch, "projectId", js::get(result, "projectId").clone());
    }
    // done, or in_review (finished, waiting for the human's review).
    let done = js::get(result, "status")
        .as_str()
        .is_some_and(|s| FINISHED_STATUSES.contains(&s));
    if done && (tool == "update_task" || id == js::get(state, "taskId")) {
        clear_task(patch);
        // push-gate falls back to it for a later `gh pr create` / `gh pr merge`.
        put(
            patch,
            "lastFinishedTask",
            json!({ "id": id, "title": title, "at": js::to_iso(js::now_ms()) }),
        );
        if tool != "update_task" {
            return;
        }
        // A task loop ended: the next Stop checks plugin / server versions.
        put(patch, "versionCheckDue", true);
        // Open follow-ups in its handoff: the next Stop asks to file them (once per task).
        let nudged = js::get(state, "followUpsNudged")
            .as_array()
            .is_some_and(|n| n.contains(id));
        if let Some((key, open)) = handoff_open(result, args).filter(|_| !nudged) {
            let mut due = js::get(state, "followUpsDue")
                .as_object()
                .cloned()
                .unwrap_or_default();
            let mut entry = Map::new();
            put(&mut entry, "title", title.clone());
            put(&mut entry, key, open);
            due.insert(js::string(id), entry.into());
            put(patch, "followUpsDue", due);
        }
    } else if !done && !foreign_read(tool, result, state, patch) {
        if id != js::get(state, "taskId") {
            put(patch, "lastRemindedAt", Value::Null);
        }
        put(patch, "taskId", id.clone());
        put(patch, "taskTitle", title.clone());
    }
}

pub fn run() -> ExitCode {
    hook::run("capture-state", |input| {
        let session_id = text_of(input, "session_id");
        let Some(tool) = awm_tool(text_of(input, "tool_name")) else {
            return Ok(());
        };
        if session_id.is_empty() {
            return Ok(());
        }
        let args = &input["tool_input"];
        let result = extract_result(saved_response(input));
        let state = load_state(session_id);
        let mut patch = Map::new();
        let arg_agent = args["agentId"].as_str().filter(|a| !a.is_empty());
        let field = |key: &str| result.as_ref().and_then(|r| r.get(key));

        // The model passes its credential `<agentId>.<secret>` as agentId: the state keeps the two apart.
        if let Some(credential) = arg_agent
            && !js::truthy(js::get(&state, "agentId"))
        {
            put(&mut patch, "agentId", plain_agent_id(credential));
            let secret = secret_of_credential(credential);
            if !secret.is_empty() {
                put(&mut patch, "agentSecret", secret);
            }
        }

        // The pause gate's cache: register_agent's flags, else the result's agentControl (absent = normal).
        if let Some(r) = &result {
            let registered = field("agentId").and_then(Value::as_str);
            if let Some(agent_id) = registered
                && tool == "register_agent"
                && r.contains_key("paused")
            {
                let control = normalize_control(&Value::Object(r.clone()));
                remember_control(session_id, agent_id, control.as_ref(), js::now_ms())?;
            } else if let Some(credential) = arg_agent {
                let control = normalize_control(js::get(r, "agentControl"));
                remember_control(
                    session_id,
                    plain_agent_id(credential),
                    control.as_ref(),
                    js::now_ms(),
                )?;
            }
        }

        // The model has this answer: the prompt / Stop hooks must not deliver it again. A pending provisional one is
        // the agent's own advice: the owner's confirm / overturn under the same id must still arrive.
        if tool == "wait_for_answer"
            && field("status").is_some_and(|s| s == "answered")
            && field("provisional").is_none_or(|p| p != "pending")
            && let Some(question) = field("questionId").filter(|q| js::truthy(q))
        {
            let delivered = delivered_answers(
                &Value::Object(state.clone()),
                std::slice::from_ref(question),
            );
            put(&mut patch, "answersDelivered", delivered);
        }

        let has = |key| field(key).is_some_and(js::truthy);
        if tool == "register_agent" && has("agentId") {
            let r = result.as_ref().expect("has a result");
            put(&mut patch, "agentId", r["agentId"].clone());
            patch.extend(secret_patch(&Value::Object(r.clone())));
            for key in ["projectId", "projectName"] {
                if let Some(value) = r.get(key) {
                    put(&mut patch, key, value.clone());
                }
            }
            // The project's gate settings (push-gate's fallback); older servers send none.
            if let Some(gates) = r.get("gates").filter(|g| g.is_object()) {
                put(&mut patch, "gates", gates.clone());
            }
            // Tool-call trace opt-in: the tool-trace hook sends nothing unless it is true.
            put(
                &mut patch,
                "toolTrace",
                field("toolTrace") == Some(&Value::Bool(true)),
            );
        } else if TASK_TOOLS.contains(&tool) && has("id") && has("title") {
            let r = result.as_ref().expect("has a result");
            task_patch(tool, r, args, &state, &mut patch);
        } else if tool == "release_task" {
            // Handed back: no longer current (only if it was the current one).
            if result.is_some()
                && js::truthy(&args["taskId"])
                && &args["taskId"] == js::get(&state, "taskId")
            {
                clear_task(&mut patch);
            }
        } else if matches!(
            tool,
            "update_subtask" | "add_subtasks" | "add_links" | "add_note" | "update_criterion"
        ) || QUESTION_TOOLS.contains(&tool)
        {
            // The result is a Subtask (or {subtasks}, an ack or a question result) carrying taskId: its task becomes
            // current. An older server's add_note answered the task (no taskId): args.taskId.
            let of_result = if tool == "add_subtasks" {
                field("subtasks").and_then(|s| s.as_array()?.first()?.get("taskId"))
            } else {
                field("taskId")
            };
            // A failed question call (no result) must not switch tasks, e.g. ask_human on a done task.
            let fallback = (!QUESTION_TOOLS.contains(&tool)).then_some(&args["taskId"]);
            let task_id = of_result.filter(|t| js::truthy(t)).or(fallback);
            if let Some(task_id) = task_id.filter(|t| js::truthy(t))
                && task_id != js::get(&state, "taskId")
            {
                clear_task(&mut patch);
                put(&mut patch, "taskId", task_id.clone());
            }
        }

        let in_subagent = session_actor(input, &state).in_subagent;
        if in_subagent {
            for key in SESSION_ONLY_KEYS {
                patch.shift_remove(key);
            }
            rebind_delegated(input, tool, result.as_ref())?;
        }
        if !patch.is_empty() {
            save_state(session_id, patch)?;
        }
        if !in_subagent {
            track_subtask_transitions(
                session_id,
                &subtask_transitions(tool, result.as_ref(), args),
                text_of(input, "transcript_path"),
                js::now_ms(),
            )?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::means_nothing;

    #[test]
    fn remaining_that_means_nothing() {
        for text in [
            "None.",
            "-",
            "n/a",
            "NIC WIĘCEJ",
            "brak - wszystko zrobione",
        ] {
            assert!(means_nothing(text), "{text}");
        }
        for text in ["Brak testów", "none\n- add tests", "nothing but the docs"] {
            assert!(!means_nothing(text), "{text}");
        }
    }
}
