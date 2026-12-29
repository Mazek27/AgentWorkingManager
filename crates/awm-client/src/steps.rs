//! Subagent steps and subtask effort on the board.

use std::io;

use serde_json::{Map, Value, json};

use crate::agents::headers_of;
use crate::api::{Request, api};
use crate::env::debug;
use crate::js;
use crate::outbox::send_or_queue;
use crate::state::{
    acquire_step_lock, load_state, load_subagent, load_subtask_timers, migrate_legacy_timers,
    save_subagent, start_timer, subagent_subtask_ids, take_timer,
};
use crate::subagent::{parent_subagent, read_subagent_meta, subtask_title};
use crate::transcript::{TRANSCRIPT_MAX_BYTES, effort_of, measured_during_run, transcript_usage};

fn text_of<'a>(map: &'a Map<String, Value>, key: &str) -> &'a str {
    js::text(js::get(map, key)).unwrap_or_default()
}

/// The first of two ids that is set.
fn or<'a>(a: &'a str, b: &'a str) -> &'a str {
    if a.is_empty() { b } else { a }
}

/// Deletes the subtask a rebound mapping left behind (`straySubtaskId`, see `verify_subagent`). Deleted or already gone
/// clears the field; any other failure keeps it for a later hook. Returns the mapping as it is then.
pub fn remove_stray_subtask(input: &Value, sub: Map<String, Value>) -> Map<String, Value> {
    let stray = js::get(&sub, "straySubtaskId");
    if !js::truthy(stray) {
        return sub;
    }
    let stray = js::string(stray);
    let session_id = input["session_id"].as_str().unwrap_or_default();
    let subagent_id = input["agent_id"].as_str().unwrap_or_default();
    let remove = || -> Result<Map<String, Value>, String> {
        let state = load_state(session_id);
        let agent_id = or(text_of(&sub, "agentId"), text_of(&state, "agentId"));
        let request = Request {
            headers: headers_of(agent_id, ""),
            ..Request::default()
        };
        let path = format!("/api/subtasks/{}", js::encode_uri_component(&stray));
        if let Err(err) = api("DELETE", &path, request)
            && err.status() != Some(404)
        {
            return Err(err.to_string());
        }
        let current = load_subagent(session_id, subagent_id);
        let saved = current.is_some();
        let mut rest = current.unwrap_or_else(|| sub.clone());
        rest.shift_remove("straySubtaskId");
        if saved {
            save_subagent(session_id, subagent_id, &rest).map_err(|err| err.to_string())?;
        }
        Ok(rest)
    };
    remove().unwrap_or_else(|err| {
        debug(format_args!("stray subtask {stray} not deleted: {err}"));
        sub
    })
}

/// Creates the step subtask of a mapping flagged `needsStep` (see `verify_subagent`), on the task of the subagent that
/// spawned it, else on the session's; without such a task only the flag goes. One hook at a time per subagent; a failed
/// create keeps the flag for a later hook. Returns the mapping as saved.
pub fn restore_step_subtask(input: &Value, sub: Map<String, Value>) -> Map<String, Value> {
    if !js::truthy(js::get(&sub, "needsStep")) {
        return sub;
    }
    let session_id = input["session_id"].as_str().unwrap_or_default();
    let subagent_id = input["agent_id"].as_str().unwrap_or_default();
    let Some(_lock) = acquire_step_lock(session_id, subagent_id) else {
        return load_subagent(session_id, subagent_id).unwrap_or(sub);
    };
    let current = load_subagent(session_id, subagent_id);
    let saved = current.is_some();
    let base = match current {
        // Another hook created it while this one waited for the lock.
        Some(current) if !js::truthy(js::get(&current, "needsStep")) => return current,
        Some(current) => current,
        None => sub.clone(),
    };
    let restore = || -> Result<Map<String, Value>, String> {
        let state = load_state(session_id);
        let spawner = parent_subagent(input, read_subagent_meta(input).as_ref(), "")
            .filter(|spawner| js::truthy(js::get(spawner, "taskId")));
        let session_agent = text_of(&state, "agentId");
        let (task_id, agent_id) = match &spawner {
            Some(spawner) => (
                text_of(spawner, "taskId"),
                or(text_of(spawner, "agentId"), session_agent),
            ),
            None => (text_of(&state, "taskId"), session_agent),
        };
        let mut next = base.clone();
        next.shift_remove("needsStep");
        let mut created_id = String::new();
        if !task_id.is_empty() && !agent_id.is_empty() {
            let title = match js::get(&base, "title") {
                title if js::truthy(title) => title.clone(),
                _ => subtask_title("", "", input["agent_type"].as_str().unwrap_or_default()).into(),
            };
            let request = Request {
                body: Some(json!({ "titles": [title] })),
                headers: headers_of(agent_id, ""),
                ..Request::default()
            };
            let path = format!("/api/tasks/{}/subtasks", js::encode_uri_component(task_id));
            let created = api("POST", &path, request).map_err(|err| err.to_string())?;
            created_id = js::text(&created[0]["id"])
                .ok_or("no subtask id in the response")?
                .to_owned();
            next.insert("taskId".to_owned(), task_id.into());
            next.insert("subtaskId".to_owned(), created_id.as_str().into());
            next.insert("autoSubtask".to_owned(), true.into());
        }
        if saved {
            save_subagent(session_id, subagent_id, &next).map_err(|err| err.to_string())?;
        }
        if !created_id.is_empty() {
            let sent = send_or_queue(
                "PATCH",
                &format!("/api/subtasks/{}", js::encode_uri_component(&created_id)),
                json!({ "status": "in_progress" }),
                or(text_of(&base, "agentId"), agent_id),
                session_id,
            );
            if let Err(err) = sent {
                debug(format_args!(
                    "restored step subtask not set in_progress: {err}"
                ));
            }
        }
        Ok(next)
    };
    restore().unwrap_or_else(|err| {
        debug(format_args!("step subtask not restored: {err}"));
        sub
    })
}

/// Times the session's subtasks from their status transitions (`{subtaskId, status, effort?}`): `in_progress` starts a
/// timer, `todo` drops it, `done` takes it and sends the effort since its start. Not timed: subtasks of the session's
/// running subagents. Nothing is sent for a step someone else measured during the run, or without a session agent.
/// Returns the number of effort writes attempted; an error is a session state that could not be written.
pub fn track_subtask_transitions(
    session_id: &str,
    transitions: &[Value],
    transcript_path: &str,
    now: i64,
) -> io::Result<usize> {
    if session_id.is_empty() || transitions.is_empty() {
        return Ok(0);
    }
    let state = load_state(session_id);
    migrate_legacy_timers(session_id, &state, now)?;
    let subagent_owned = subagent_subtask_ids(session_id);
    let now_iso = js::to_iso(now);
    let mut finished: Vec<(&str, String)> = Vec::new();
    for transition in transitions {
        let Some(id) =
            js::text(&transition["subtaskId"]).filter(|id| !subagent_owned.contains(*id))
        else {
            continue;
        };
        match transition["status"].as_str() {
            Some("in_progress") => {
                let mut timer = Map::from_iter([("startedAt".to_owned(), now_iso.as_str().into())]);
                if let Some(effort) = transition.get("effort") {
                    let seen = js::text(&effort["measuredAt"]);
                    timer.insert("seenMeasuredAt".to_owned(), seen.into());
                }
                start_timer(session_id, id, &timer);
            }
            Some("todo") => {
                take_timer(session_id, id);
            }
            Some("done") => {
                let timers = load_subtask_timers(session_id, None, now);
                let timer = js::get(&timers, id);
                // Taken before sending: a hook killed mid-request never measures the same step twice.
                if timer.is_null() || !take_timer(session_id, id) {
                    continue;
                }
                if measured_during_run(timer, &transition["effort"]) {
                    debug(format_args!(
                        "subtask {id} was measured since its timer started; no effort sent"
                    ));
                    continue;
                }
                finished.push((id, js::string(&timer["startedAt"])));
            }
            _ => {}
        }
    }
    let agent_id = text_of(&state, "agentId");
    if !finished.is_empty() && agent_id.is_empty() {
        debug("no session agentId: subtask effort not sent");
        return Ok(0);
    }
    for (id, started_at) in &finished {
        let usage = transcript_usage(
            transcript_path,
            Some(started_at),
            Some(&now_iso),
            TRANSCRIPT_MAX_BYTES,
            false,
        );
        let Some(effort) = effort_of(started_at, usage.as_ref(), now) else {
            continue;
        };
        let path = format!("/api/subtasks/{}", js::encode_uri_component(id));
        let body = json!({ "effort": effort });
        if let Err(err) = send_or_queue("PATCH", &path, body, agent_id, session_id) {
            debug(format_args!("subtask effort not sent: {err}"));
        }
    }
    Ok(finished.len())
}

/// SessionEnd: closes every running timer as if its step were done now. Returns the number of timers flushed.
pub fn flush_subtask_timers(
    session_id: &str,
    transcript_path: &str,
    now: i64,
) -> io::Result<usize> {
    let done: Vec<Value> = load_subtask_timers(session_id, None, now)
        .keys()
        .map(|id| json!({ "subtaskId": id, "status": "done" }))
        .collect();
    track_subtask_transitions(session_id, &done, transcript_path, now)
}
