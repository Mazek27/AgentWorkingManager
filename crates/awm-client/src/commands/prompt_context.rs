//! `prompt-context.mjs` (UserPromptSubmit): one compact line saying which agent this is and what its task and step are.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::agents::{
    Status, agent_liveness, ensure_registered, heartbeat_control, inbox, remember_control,
    settle_broadcasts, undelivered_answers,
};
use crate::api::{Request, api};
use crate::secrets::agent_credential_of;
use crate::settings::inbox_digest_min;
use crate::state::{load_state, save_state};
use crate::subagent::inbox_advice;
use crate::text::{FINISHED_STATUSES, broadcast_digest, control_line, inbox_summary};
use crate::{hook, js};

const TITLE_MAX: usize = 80;
const STEP_MAX: usize = 60;

fn clip(v: &Value, max: usize) -> String {
    let text = if v.is_null() {
        String::new()
    } else {
        js::string(v)
    };
    js::clip(&js::flat(&text), max)
}

/// The answer to `GET /api/tasks/<id>`.
enum Fetched {
    Gone,
    /// `Null` when unreadable (server hiccup).
    Task(Value),
}

/// The current task when it is still open and not held by another agent; forgets a deleted or finished one.
fn current_task(
    session_id: &str,
    state: &Map<String, Value>,
    fetched: Fetched,
    agent_id: &str,
) -> std::io::Result<Option<Value>> {
    let finished = |t: &Value| {
        t["status"]
            .as_str()
            .is_some_and(|s| FINISHED_STATUSES.contains(&s))
    };
    let task = match fetched {
        Fetched::Task(task) if !finished(&task) => task,
        _ => {
            let gone = ["taskId", "taskTitle", "lastRemindedAt"];
            save_state(
                session_id,
                gone.map(|key| (key.to_owned(), Value::Null))
                    .into_iter()
                    .collect(),
            )?;
            return Ok(None);
        }
    };
    if !js::truthy(&task) {
        let id = js::get(state, "taskId");
        let title = js::get(state, "taskTitle");
        return Ok(js::truthy(id).then(|| {
            let title = if js::truthy(title) {
                title.clone()
            } else {
                "".into()
            };
            json!({"id": id, "title": title})
        }));
    }
    let assigned = &task["assignedAgentId"];
    if js::truthy(&task["archivedAt"]) || (js::truthy(assigned) && assigned != agent_id) {
        return Ok(None);
    }
    Ok(Some(task))
}

fn subtasks(task: &Value) -> &[Value] {
    task["subtasks"].as_array().map_or(&[], Vec::as_slice)
}

fn step_of(task: &Value) -> Option<&Value> {
    subtasks(task).iter().find(|s| s["status"] == "in_progress")
}

/// `Current task #T '<title>' [status]; step in progress: '<subtask>'. ...`
fn task_sentence(task: &Value) -> String {
    let mut title = String::new();
    if js::truthy(&task["title"]) {
        title = format!(" '{}'", clip(&task["title"], TITLE_MAX));
    }
    let mut status = String::new();
    if js::truthy(&task["status"]) {
        status = format!(" [{}]", js::string(&task["status"]));
    }
    let waiting = |s: &Value| s["status"] == "todo" || s["status"] == "blocked";
    let step = match step_of(task) {
        Some(step) => format!("; step in progress: '{}'", clip(&step["title"], STEP_MAX)),
        None if subtasks(task).iter().any(waiting) => "; no step in progress".to_owned(),
        None => String::new(),
    };
    let id = js::string(&task["id"]);
    format!("Current task #{id}{title}{status}{step}. Keep subtask statuses current.")
}

fn add_line(text: &mut String, line: &str) {
    if !text.is_empty() {
        text.push('\n');
    }
    text.push_str(line);
}

pub fn run() -> ExitCode {
    hook::run("prompt-context", |input| {
        let session_id = input["session_id"].as_str().unwrap_or_default();
        if session_id.is_empty() {
            return Ok(());
        }
        let state = load_state(session_id);
        let own = |key: &str| js::text(js::get(&state, key)).unwrap_or_default();
        let state_agent = own("agentId");
        let task_id = js::get(&state, "taskId");
        // In parallel, as the Promise.all of the original.
        let (live, fetched, inbox_box) = std::thread::scope(|scope| {
            let task = scope.spawn(|| {
                if !js::truthy(task_id) {
                    return Fetched::Task(Value::Null);
                }
                let id = js::encode_uri_component(&js::string(task_id));
                match api("GET", &format!("/api/tasks/{id}"), Request::default()) {
                    Ok(task) => Fetched::Task(task),
                    Err(err) if err.status() == Some(404) => Fetched::Gone,
                    Err(_) => Fetched::Task(Value::Null),
                }
            });
            let messages = scope.spawn(|| {
                (!state_agent.is_empty())
                    .then(|| inbox(state_agent).ok())
                    .flatten()
                    .unwrap_or_default()
            });
            let live = agent_liveness(state_agent);
            // The release profile aborts on a panic, so a join cannot fail.
            (
                live,
                task.join().unwrap_or(Fetched::Task(Value::Null)),
                messages.join().unwrap_or_default(),
            )
        });
        let reg = ensure_registered(input, &state, None, Some(live))?;
        let Some(agent_id) = reg.agent_id.as_deref().filter(|id| !id.is_empty()) else {
            return Ok(());
        };
        if reg.status == Status::Unreachable {
            return Ok(());
        }

        let who = match reg.agent_name.as_deref().filter(|n| !n.is_empty()) {
            Some(name) => format!("agent \"{name}\""),
            None => "agent".to_owned(),
        };
        let project = match reg.project_id.as_deref().filter(|p| !p.is_empty()) {
            Some(id) => format!(", projectId {id}"),
            None => String::new(),
        };
        let current = current_task(session_id, &state, fetched, agent_id)?;
        let id_of = |v: Option<&Value>| {
            v.map(|v| &v["id"])
                .filter(|id| !id.is_null())
                .map(js::string)
                .unwrap_or_default()
        };
        let identity_key = format!(
            "{agent_id}|{}|{}",
            id_of(current.as_ref()),
            id_of(current.as_ref().and_then(step_of))
        );
        let changed = js::get(&state, "identityShown") != identity_key.as_str();
        if changed {
            let patch = Map::from_iter([("identityShown".to_owned(), identity_key.into())]);
            save_state(session_id, patch)?;
        }
        let mut text = match &current {
            Some(task) if changed => format!(
                "AWM: you are {who} (agentId {agent_id}). {}",
                task_sentence(task)
            ),
            None if changed => format!("AWM: you are {who} (agentId {agent_id}{project})."),
            Some(task) => format!("AWM: {}", task_sentence(task)),
            None => String::new(),
        };

        // Direct messages get the read_messages advice; agent broadcasts only a digest.
        let same_agent = agent_id == state_agent;
        let sum = (reg.result.is_none() && same_agent)
            .then(|| inbox_summary(&inbox_box))
            .flatten();
        let unread = match &reg.result {
            Some(result) => result["unreadMessages"].clone(),
            None => sum
                .as_ref()
                .map_or(Value::Null, |s| s["unreadDirect"].clone()),
        };
        let count = unread.as_f64().unwrap_or_default();
        if count > 0.0 {
            let kind = match &sum {
                Some(s) if !js::truthy(&s["legacy"]) => "direct",
                _ => "",
            };
            let cwd = js::text(&input["cwd"]).map_or_else(
                || {
                    std::env::current_dir()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned()
                },
                str::to_owned,
            );
            let current_id = id_of(current.as_ref());
            let advice = inbox_advice(count as i64, inbox_digest_min(&cwd), &current_id, kind);
            let unread = js::string(&unread);
            let what = if kind.is_empty() {
                "unread AWM message(s)"
            } else {
                "unread direct AWM message(s)"
            };
            let note = if advice.starts_with("Call") {
                let filter = if kind.is_empty() {
                    String::new()
                } else {
                    format!(" kind \"{kind}\"")
                };
                format!("{unread} {what}: read_messages{filter}.")
            } else {
                format!("{unread} {what}. {advice}.")
            };
            text = if text.is_empty() {
                format!("AWM: {note}")
            } else {
                format!("{text} {note}")
            };
        }
        // Once per newest broadcast.
        if let Some(sum) = &sum {
            let digest = broadcast_digest(sum);
            if !digest.is_empty() {
                if sum["latestBroadcast"].get("id") != state.get("broadcastDigestId") {
                    add_line(&mut text, &format!("AWM: {digest}"));
                }
                settle_broadcasts(session_id, state_agent, sum)?;
            }
        }

        // Answers of the human to this agent's questions, once.
        if same_agent {
            let answers = undelivered_answers(session_id, &state)?;
            if !answers.is_empty() {
                add_line(&mut text, &answers);
            }
        }

        // A hook's register call got a new secret: the model still holds the old credential.
        if js::truthy(js::get(&load_state(session_id), "credentialChanged")) {
            let credential = agent_credential_of(agent_id, "");
            let mut changed = format!(
                "AWM: your agent credential changed (the board issued a new secret; the old one no longer works): pass agentId {credential} in every AWM call from now on and never share it."
            );
            if !text.is_empty() {
                changed = format!("{changed}\n{text}");
            }
            text = changed;
            let patch = Map::from_iter([("credentialChanged".to_owned(), Value::Null)]);
            save_state(session_id, patch)?;
        }

        if same_agent && let Some(control) = heartbeat_control(state_agent) {
            remember_control(session_id, state_agent, control.as_ref(), js::now_ms())?;
            if let Some(control) = control {
                let line = control_line(&control);
                text = if text.is_empty() {
                    line
                } else {
                    format!("{line}\n{text}")
                };
            }
        }

        if text.is_empty() {
            return Ok(());
        }
        let mut out = json!({
            "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}
        });
        if let (Status::Registered, Some(result)) = (reg.status, &reg.result) {
            let name = reg.agent_name.as_deref().unwrap_or("undefined");
            let project = crate::text::template(result.get("projectName"));
            out["systemMessage"] = format!("AWM: registered as {name} · project {project}").into();
        }
        hook::emit(&out);
        Ok(())
    })
}
