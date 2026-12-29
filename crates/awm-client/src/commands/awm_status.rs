//! The statusline segment (`plugin/statusline/awm-status.mjs`). Runs every few seconds: no dedupe, no outbox, never an
//! error on screen, always exit 0. The task is cached for 10 s per session in `$AWM_HOME/statusline/<session>.json`.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::api::{self, Request};
use crate::state::{PRIVATE_DIR, load_state, write_atomic};
use crate::statusline::format_segment;
use crate::{cli, env, hook, js, secrets};

const CACHE_TTL_MS: f64 = 10_000.0;
const API_TIMEOUT_MS: u64 = 800;

fn cache_file(session_id: &str) -> String {
    let name = format!("{}.json", env::safe_name(session_id));
    js::join(&[&env::awm_home(), "statusline", &name])
}

/// The cached entry when it is fresh and for `task_id`.
fn read_cache(file: &str, task_id: &Value, now: i64) -> Option<Value> {
    let entry = js::parse(&env::read_text(file)?)?;
    let age = now as f64 - entry["fetchedAt"].as_f64()?;
    let fresh = (0.0..CACHE_TTL_MS).contains(&age) && &entry["taskId"] == task_id;
    fresh.then_some(entry)
}

/// The fields the segment needs; an absent one stays absent, as `JSON.stringify` drops `undefined`.
fn reduce_task(task: &Value) -> Value {
    let pick = |from: &Value, keys: &[&str]| -> Map<String, Value> {
        keys.iter()
            .filter_map(|&k| Some((k.to_owned(), from.get(k)?.clone())))
            .collect()
    };
    let mut out = pick(
        task,
        &["id", "title", "status", "subtaskCounts", "openQuestions"],
    );
    let agent = &task["assignedAgent"];
    let agent = if js::truthy(agent) {
        let mut reduced = pick(agent, &["id", "name", "lastSeenAt"]);
        reduced.insert("staleAt".to_owned(), agent["staleAt"].clone());
        Value::Object(reduced)
    } else {
        Value::Null
    };
    out.insert("assignedAgent".to_owned(), agent);
    Value::Object(out)
}

/// The line to show, or nothing.
fn segment() -> Option<String> {
    let input = hook::read_stdin().ok()?;
    let session = &input["session_id"];
    if !js::truthy(session) {
        return None;
    }
    let session = js::string(session);
    secrets::set_current_session(&session);
    let state = load_state(&session);
    let agent_id = js::get(&state, "agentId");
    if !js::truthy(agent_id) {
        return None;
    }
    let task_id = Some(js::get(&state, "taskId"))
        .filter(|id| js::truthy(id))
        .cloned()
        .unwrap_or_default();
    let now = js::now_ms();

    let file = cache_file(&session);
    let entry = read_cache(&file, &task_id, now).unwrap_or_else(|| {
        let (mut task, mut down) = (Value::Null, false);
        if !task_id.is_null() {
            let id = js::encode_uri_component(&js::string(&task_id));
            let req = Request {
                timeout_ms: API_TIMEOUT_MS,
                ..Request::default()
            };
            match api::api("GET", &format!("/api/tasks/{id}?activityLimit=0"), req) {
                Ok(t) if t.is_object() || t.is_array() => task = reduce_task(&t),
                Ok(_) => {}
                Err(e) if e.status() == Some(404) => {}
                Err(_) => down = true,
            }
        }
        let entry = json!({ "fetchedAt": now, "taskId": task_id, "task": task, "down": down });
        // A missing cache only costs a request.
        let _ = write_atomic(&file, &js::stringify(&entry), PRIVATE_DIR);
        entry
    });
    if js::truthy(&entry["down"]) {
        return None;
    }
    let ascii = env::var("AWM_STATUSLINE_ASCII") == "1";
    Some(format_segment(
        &entry["task"],
        agent_id,
        js::now_ms(),
        ascii,
    ))
}

pub fn run() -> ExitCode {
    // The release profile aborts on panic: leave quietly instead.
    std::panic::set_hook(Box::new(|info| {
        env::debug(info);
        std::process::exit(0);
    }));
    if let Some(line) = segment() {
        cli::out(&format!("{line}\n"));
    }
    ExitCode::SUCCESS
}
