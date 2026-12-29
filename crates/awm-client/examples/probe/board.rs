//! agents.rs, steps.rs and the reservations of paths.rs that call the board. Arguments as in JavaScript.

use awm_client::agents::{self, Liveness, Registration, Status};
use awm_client::identity::Identity;
use awm_client::{js, paths, steps};
use serde_json::{Map, Value, json};

use crate::Outcome;
use crate::state::{identity_json, io, object};

const LIVENESS: [(&str, Liveness); 5] = [
    ("live", Liveness::Live),
    ("none", Liveness::NoAgent),
    ("unknown", Liveness::Unknown),
    ("error", Liveness::Error),
    ("unreachable", Liveness::Unreachable),
];

fn status_text(status: Status) -> &'static str {
    match status {
        Status::Kept => "kept",
        Status::Registered => "registered",
        Status::Unsupported => "unsupported",
        Status::Failed => "failed",
        Status::Unreachable => "unreachable",
        Status::Skipped => "skipped",
    }
}

fn registration_json(r: Registration) -> Value {
    let mut out = Map::from_iter([
        ("status".to_owned(), status_text(r.status).into()),
        ("identity".to_owned(), identity_json(&r.identity)),
    ]);
    let mut set = |key: &str, value: Option<Value>| {
        out.extend(value.map(|v| (key.to_owned(), v)));
    };
    set("project", r.project);
    set("agentId", r.agent_id.map(Value::from));
    let project_id = r.project_id.map(Value::from);
    // null in Node, not undefined.
    set("projectId", project_id.or(r.adopted.then_some(Value::Null)));
    set("agentName", r.agent_name.map(Value::from));
    set("result", r.result);
    set("adopted", r.adopted.then_some(true.into()));
    out.into()
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let s = |i: usize| arg(i).as_str().unwrap_or("");
    let map = |i: usize| object(arg(i));
    let now = |v: &Value| v.as_i64().unwrap_or_else(js::now_ms);
    let value: Value = match name {
        "heartbeat" => agents::heartbeat(s(0)).into(),
        "agentLiveness" => {
            let live = agents::agent_liveness(s(0));
            LIVENESS.iter().find(|(_, l)| *l == live)?.0.into()
        }
        "heartbeatControl" => {
            return Some(Ok(agents::heartbeat_control(s(0)).map(Into::into)));
        }
        "cachedControl" => {
            let max_age = arg(3).as_i64().unwrap_or(agents::CONTROL_RECHECK_MS);
            let cached = agents::cached_control(&map(0), s(1), now(arg(2)), max_age);
            return Some(Ok(cached.map(Into::into)));
        }
        "rememberControl" => {
            let control = args.get(2).filter(|c| !c.is_null());
            let done = agents::remember_control(s(0), s(1), control, now(arg(3)));
            return Some(io(done, |()| None));
        }
        "agentControlOf" => agents::agent_control_of(s(0), &map(1), s(2), now(arg(3))).into(),
        "heartbeatAncestors" => agents::heartbeat_ancestors(arg(0), &map(1), now(arg(2))).into(),
        "inbox" => {
            return Some(agents::inbox(s(0)).map(Some).map_err(|e| e.to_string()));
        }
        "settleBroadcasts" => {
            return Some(io(agents::settle_broadcasts(s(0), s(1), arg(2)), |()| None));
        }
        "undeliveredAnswers" => {
            return Some(io(agents::undelivered_answers(s(0), &map(1)), |line| {
                Some(line.into())
            }));
        }
        "registerSession" => {
            let identity = Identity {
                name: String::new(),
                root_path: arg(2)["rootPath"].as_str().unwrap_or("").to_owned(),
                repo_url: arg(2)["repoUrl"].as_str().map(str::to_owned),
                from_settings: false,
            };
            let done = agents::register_session(s(0), args.get(1), &identity);
            return Some(io(done, |r| {
                Some(match r {
                    Ok(result) => json!({ "status": "registered", "result": result }),
                    Err(status) => json!({ "status": status_text(status) }),
                })
            }));
        }
        "ensureRegistered" => {
            let liveness = LIVENESS.iter().find(|(l, _)| arg(2)["liveness"] == *l);
            let done = agents::ensure_registered(
                arg(0),
                &map(1),
                arg(2).get("projects"),
                liveness.map(|(_, l)| *l),
            );
            return Some(io(done, |r| Some(registration_json(r))));
        }

        "removeStraySubtask" => steps::remove_stray_subtask(arg(0), map(1)).into(),
        "restoreStepSubtask" => steps::restore_step_subtask(arg(0), map(1)).into(),
        "trackSubtaskTransitions" => {
            let list = arg(1).as_array().map(Vec::as_slice).unwrap_or_default();
            let sent = steps::track_subtask_transitions(s(0), list, s(2), now(&arg(3)["now"]));
            return Some(io(sent, |n| Some(n.into())));
        }
        "flushSubtaskTimers" => {
            let sent = steps::flush_subtask_timers(s(0), s(1), now(&arg(2)["now"]));
            return Some(io(sent, |n| Some(n.into())));
        }

        "fetchReservations" => paths::fetch_reservations(s(0)).into(),
        "cachedReservations" => paths::cached_reservations(s(0), s(1), now(arg(2))).into(),
        _ => return None,
    };
    Some(Ok(Some(value)))
}
