//! Library functions that talk to the board about agents: registration, liveness, control, inbox, answers. An
//! `io::Error` is a state file that could not be written, where the original throws.

use std::fs::{File, FileTimes};
use std::io;
use std::sync::{Mutex, PoisonError};

use serde_json::{Map, Value, json};

use crate::api::{self, Error, Request, api};
use crate::env::{debug, safe_name, var};
use crate::identity::{Identity, find_project, project_identity};
use crate::js;
use crate::secrets::{
    agent_headers, plain_agent_id, remember_secret, secret_of_credential, secret_patch,
};
use crate::state::{agent_name, beats_dir, load_state, mkdir, save_state, spread};
use crate::subagent::ancestor_agent_ids;
use crate::text::{PROTOCOL_VERSION, clip_text, delivered_answers, normalize_control, template};

/// Re-check interval of the pause gate: the board is asked at most this often per agent.
pub const CONTROL_RECHECK_MS: i64 = 5000;
/// Timeout of the pause gate's request: a PreToolUse hook must stay fast.
pub const CONTROL_TIMEOUT_MS: u64 = 1500;
/// How often a subagent's tool calls heartbeat its ancestors' agents.
pub const ANCESTOR_HEARTBEAT_MS: i64 = 3 * 60 * 1000;
const ANCESTOR_HEARTBEAT_TIMEOUT_MS: u64 = 1000;

/// `agentHeaders(...)` as the headers of a request.
pub(crate) fn headers_of(agent_id: &str, session_id: &str) -> Vec<(String, String)> {
    agent_headers(agent_id, session_id)
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect()
}

/// `/api/agents/<id><rest>`, never with the secret of a credential.
fn agent_path(agent_id: &str, rest: &str) -> String {
    let id = js::encode_uri_component(plain_agent_id(agent_id));
    format!("/api/agents/{id}{rest}")
}

// ---------------------------------------------------------------------------
// Heartbeat and control
// ---------------------------------------------------------------------------

/// The outcome of a heartbeat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Liveness {
    Live,
    /// No agent id.
    NoAgent,
    /// The board does not know the agent.
    Unknown,
    /// Another HTTP error, e.g. a server without the route.
    Error,
    /// Network error or timeout.
    Unreachable,
}

/// The agent id and control of the last heartbeat of this process that answered a body.
static LAST_HEARTBEAT: Mutex<Option<(String, Option<Value>)>> = Mutex::new(None);

/// Keeps the agent live on the board; true on success.
pub fn heartbeat(agent_id: &str) -> bool {
    agent_liveness(agent_id) == Liveness::Live
}

pub fn agent_liveness(agent_id: &str) -> Liveness {
    if agent_id.is_empty() {
        return Liveness::NoAgent;
    }
    let request = Request {
        headers: headers_of(agent_id, ""),
        ..Request::default()
    };
    match api("POST", &agent_path(agent_id, "/heartbeat"), request) {
        Ok(body) => {
            // An older server answers 204: control unknown.
            if body.is_object() || body.is_array() {
                *LAST_HEARTBEAT
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner) =
                    Some((agent_id.to_owned(), normalize_control(&body)));
            }
            Liveness::Live
        }
        Err(err) => {
            debug(format_args!("heartbeat failed: {err}"));
            if api::is_unknown_agent(&err) {
                Liveness::Unknown
            } else if err.status().is_some() {
                Liveness::Error
            } else {
                Liveness::Unreachable
            }
        }
    }
}

/// The control the last heartbeat of `agent_id` in this process answered: `None` = unknown, `Some(None)` = working
/// normally.
pub fn heartbeat_control(agent_id: &str) -> Option<Option<Value>> {
    let last = LAST_HEARTBEAT
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    last.as_ref()
        .filter(|(id, _)| id == agent_id)
        .map(|(_, control)| control.clone())
}

/// The control of `agent_id` in the session state when checked within `max_age_ms`: `None` = unknown or too old,
/// `Some(None)` = working normally.
pub fn cached_control(
    state: &Map<String, Value>,
    agent_id: &str,
    now: i64,
    max_age_ms: i64,
) -> Option<Option<Value>> {
    let entry = js::get(state, "agentControls")
        .get(agent_id)
        .filter(|_| !agent_id.is_empty())?;
    let at = js::date_parse(entry["checkedAt"].as_str()?)?;
    (now - at <= max_age_ms).then(|| entry.get("control").filter(|c| !c.is_null()).cloned())
}

/// Stores the control of `agent_id` (`None` = normal) with the check time in the session state.
pub fn remember_control(
    session_id: &str,
    agent_id: &str,
    control: Option<&Value>,
    now: i64,
) -> io::Result<()> {
    if session_id.is_empty() || agent_id.is_empty() {
        return Ok(());
    }
    let mut controls =
        spread(js::get(&load_state(session_id), "agentControls").clone()).unwrap_or_default();
    controls.insert(
        agent_id.to_owned(),
        json!({ "control": control, "checkedAt": js::to_iso(now) }),
    );
    save_state(
        session_id,
        Map::from_iter([("agentControls".to_owned(), controls.into())]),
    )?;
    Ok(())
}

/// The control of `agent_id`: the cached one while fresh, else the board's, which is remembered. `None` also when the
/// board cannot tell (or the answer cannot be stored).
pub fn agent_control_of(
    session_id: &str,
    state: &Map<String, Value>,
    agent_id: &str,
    now: i64,
) -> Option<Value> {
    if agent_id.is_empty() {
        return None;
    }
    if let Some(cached) = cached_control(state, agent_id, now, CONTROL_RECHECK_MS) {
        return cached;
    }
    let request = Request {
        headers: headers_of(agent_id, session_id),
        timeout_ms: CONTROL_TIMEOUT_MS,
        ..Request::default()
    };
    let checked = api("GET", &agent_path(agent_id, ""), request)
        .map_err(|err| err.to_string())
        .and_then(|agent| {
            let control = normalize_control(&agent);
            remember_control(session_id, agent_id, control.as_ref(), now)
                .map_err(|err| err.to_string())?;
            Ok(control)
        });
    checked.unwrap_or_else(|err| {
        debug(format_args!("agent control check failed: {err}"));
        None
    })
}

/// Heartbeats the agents that wait on this subagent, each at most every `ANCESTOR_HEARTBEAT_MS` per session: they make
/// no AWM call of their own meanwhile and would go stale. Returns the agent ids it heartbeated.
pub fn heartbeat_ancestors(input: &Value, state: &Map<String, Value>, now: i64) -> Vec<String> {
    let dir = beats_dir(input["session_id"].as_str().unwrap_or_default());
    let mut due = ancestor_agent_ids(input, state);
    due.retain(|id| {
        let mark = js::join(&[&dir, &safe_name(id)]);
        if js::mtime_ms(&mark).is_some_and(|at| now as f64 - at < ANCESTOR_HEARTBEAT_MS as f64) {
            return false;
        }
        // Marked before the call, so parallel hooks do not all send one.
        let at = js::system_time(now);
        mkdir(&dir, 0o700)
            .and_then(|()| File::create(&mark))
            .and_then(|f| f.set_times(FileTimes::new().set_accessed(at).set_modified(at)))
            .is_ok()
    });
    std::thread::scope(|scope| {
        for id in &due {
            scope.spawn(move || {
                let request = Request {
                    headers: headers_of(id, ""),
                    timeout_ms: ANCESTOR_HEARTBEAT_TIMEOUT_MS,
                    ..Request::default()
                };
                if let Err(err) = api("POST", &agent_path(id, "/heartbeat"), request) {
                    debug(format_args!("ancestor heartbeat {id} failed: {err}"));
                }
            });
        }
    });
    due
}

// ---------------------------------------------------------------------------
// Inbox and answers
// ---------------------------------------------------------------------------

/// `GET /api/agents/:id/inbox`, to be read through `text::inbox_summary`. Marks nothing read.
pub fn inbox(agent_id: &str) -> Result<Value, Error> {
    let request = Request {
        headers: headers_of(agent_id, ""),
        ..Request::default()
    };
    api("GET", &agent_path(agent_id, "/inbox"), request)
}

/// After a broadcast digest of `summary` (`text::inbox_summary`) was shown: remembers its newest broadcast and, when no
/// direct message is unread and the summary is no legacy guess, marks the inbox read up to it.
pub fn settle_broadcasts(session_id: &str, agent_id: &str, summary: &Value) -> io::Result<()> {
    let latest = &summary["latestBroadcast"];
    if !js::truthy(latest) {
        return Ok(());
    }
    let id_as = |key: &str| -> Map<String, Value> {
        let id = latest.get("id");
        id.map(|id| (key.to_owned(), id.clone()))
            .into_iter()
            .collect()
    };
    save_state(session_id, id_as("broadcastDigestId"))?;
    let direct = summary["unreadDirect"].as_f64().unwrap_or_default() > 0.0;
    if js::truthy(&summary["legacy"]) || direct || agent_id.is_empty() {
        return Ok(());
    }
    let request = Request {
        body: Some(id_as("upTo").into()),
        headers: headers_of(agent_id, session_id),
        ..Request::default()
    };
    if let Err(err) = api("POST", &agent_path(agent_id, "/inbox/read"), request) {
        debug(format_args!("marking broadcasts read failed: {err}"));
    }
    Ok(())
}

/// The line about the human's new answers to questions of this session's agent and its subagents, or `''`. The first
/// call only sets the cursor; cursor and delivered ids live in the session state, so no answer is shown twice.
pub fn undelivered_answers(session_id: &str, state: &Map<String, Value>) -> io::Result<String> {
    let agent_id = js::text(js::get(state, "agentId")).unwrap_or_default();
    if session_id.is_empty() || agent_id.is_empty() {
        return Ok(String::new());
    }
    let mut cursor = js::get(state, "answersSeenAt").clone();
    if !js::truthy(&cursor) {
        let now = js::to_iso(js::now_ms());
        save_state(
            session_id,
            Map::from_iter([("answersSeenAt".to_owned(), now.into())]),
        )?;
        return Ok(String::new());
    }
    let since = js::encode_uri_component(&js::string(&cursor));
    let request = Request {
        headers: headers_of(agent_id, session_id),
        ..Request::default()
    };
    let path = agent_path(agent_id, &format!("/answers?since={since}"));
    let rows = match api("GET", &path, request) {
        Ok(rows) => rows,
        Err(err) => {
            debug(format_args!("answers lookup failed: {err}"));
            return Ok(String::new());
        }
    };
    let rows = rows.as_array().map(Vec::as_slice).unwrap_or_default();
    let all: Vec<&Value> = rows.iter().filter(|q| js::truthy(&q["id"])).collect();
    if all.is_empty() {
        return Ok(String::new());
    }
    let delivered = js::get(state, "answersDelivered");
    let done = delivered.as_array().map(Vec::as_slice).unwrap_or_default();
    let fresh: Vec<&Value> = all
        .iter()
        .copied()
        .filter(|q| !done.contains(&q["id"]))
        .collect();
    // Past every row, delivered ones too: the server answers at most 20, so seen rows must not fill the window.
    for q in &all {
        if let (Some(at), Some(last)) = (js::text(&q["answeredAt"]), cursor.as_str())
            && at > last
        {
            cursor = at.into();
        }
    }
    let ids: Vec<Value> = fresh.iter().map(|q| q["id"].clone()).collect();
    let delivered = delivered_answers(&json!({ "answersDelivered": delivered }), &ids);
    save_state(
        session_id,
        Map::from_iter([
            ("answersSeenAt".to_owned(), cursor),
            ("answersDelivered".to_owned(), delivered.into()),
        ]),
    )?;
    if fresh.is_empty() {
        return Ok(String::new());
    }
    let own = plain_agent_id(agent_id);
    let by_subagent = |q: &Value| js::truthy(&q["askedByAgentId"]) && q["askedByAgentId"] != own;
    let items: Vec<String> = fresh
        .iter()
        .map(|q| {
            let asker = if by_subagent(q) {
                let name = Some(&q["askedByName"]).filter(|n| js::truthy(n));
                let name = clip_text(name.unwrap_or(&q["askedByAgentId"]), 60);
                format!("asked by your subagent {name}: ")
            } else {
                String::new()
            };
            let item = format!(
                "questionId {} ({asker}'{}') answered: \"{}\"",
                template(q.get("id")),
                clip_text(&q["question"], 80),
                clip_text(&q["answer"], 600)
            );
            if q["provisional"] == "overturned" {
                let recommended = clip_text(&q["recommended"], 80);
                format!("{item} (overturns your provisional \"{recommended}\")")
            } else {
                item
            }
        })
        .collect();
    let (s, them) = if fresh.len() > 1 {
        ("s", "them")
    } else {
        ("", "it")
    };
    let (whose, relay) = if fresh.iter().any(|q| by_subagent(q)) {
        (
            format!("question{s} of yours or your subagents'"),
            " A subagent that has ended never sees its answer: act on it yourself or pass it on.",
        )
    } else {
        (format!("your question{s}"), "")
    };
    Ok(format!(
        "AWM: the human answered {whose} on the board: {}. No wait_for_answer needed for {them}; act on the answer.{relay}",
        items.join("; ")
    ))
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Kept,
    Registered,
    /// A server without the register route.
    Unsupported,
    /// Another HTTP error or an odd answer.
    Failed,
    Unreachable,
    /// No session id.
    Skipped,
}

/// Registers this session's agent (`agent_name(session_id)`) and stores its ids and secret in the session state.
/// Returns the board's answer, or why there is none. `project_name` as the board gave it, `None` = not sent.
pub fn register_session(
    session_id: &str,
    project_name: Option<&Value>,
    identity: &Identity,
) -> io::Result<Result<Value, Status>> {
    let name = agent_name(session_id);
    let state = load_state(session_id);
    // Presenting the stored secret lets the server answer `kept`.
    let stored = js::text(js::get(&state, "agentSecret")).unwrap_or_default();
    let mut body = Map::from_iter([("name".to_owned(), name.as_str().into())]);
    if let Some(project) = project_name {
        body.insert("project".to_owned(), project.clone());
    }
    if !identity.root_path.is_empty() {
        body.insert("rootPath".to_owned(), identity.root_path.as_str().into());
    }
    if let Some(url) = identity.repo_url.as_deref().filter(|u| !u.is_empty()) {
        body.insert("repoUrl".to_owned(), url.into());
    }
    body.insert("protocolVersion".to_owned(), PROTOCOL_VERSION.into());
    let mut headers = Vec::new();
    if !stored.is_empty() {
        headers.push(("x-awm-agent-secret".to_owned(), stored.to_owned()));
    }
    let request = Request {
        body: Some(body.into()),
        headers,
        ..Request::default()
    };
    let result = match api("POST", "/api/agents/register", request) {
        Ok(result) => result,
        Err(err) => {
            debug(format_args!("register failed: {err}"));
            return Ok(Err(match err.status() {
                None => Status::Unreachable,
                Some(404) => Status::Unsupported,
                Some(_) => Status::Failed,
            }));
        }
    };
    let (Some(agent_id), true) = (result["agentId"].as_str(), result["projectId"].is_string())
    else {
        return Ok(Err(Status::Failed));
    };
    let secret = secret_patch(&result);
    let issued = js::text(js::get(&secret, "agentSecret")).unwrap_or_default();
    let mut patch = Map::from_iter([
        ("agentId".to_owned(), agent_id.into()),
        ("projectId".to_owned(), result["projectId"].clone()),
    ]);
    if let Some(project) = result.get("projectName") {
        patch.insert("projectName".to_owned(), project.clone());
    }
    patch.insert("agentName".to_owned(), name.into());
    // False on older servers, which have no such field.
    patch.insert("toolTrace".to_owned(), (result["toolTrace"] == true).into());
    patch.extend(secret.clone());
    // The model still passes the old credential: the next prompt names the new one.
    if !stored.is_empty() && !issued.is_empty() && issued != stored {
        patch.insert("credentialChanged".to_owned(), true.into());
    }
    save_state(session_id, patch)?;
    remember_secret(agent_id, if issued.is_empty() { stored } else { issued });
    Ok(Ok(result))
}

/// What `ensure_registered` found or did.
#[derive(Clone, Debug)]
pub struct Registration {
    pub status: Status,
    pub identity: Identity,
    /// The board's project of the cwd, when it was looked up.
    pub project: Option<Value>,
    /// `None` when the session has no usable agent.
    pub agent_id: Option<String>,
    pub project_id: Option<String>,
    pub agent_name: Option<String>,
    /// The register answer, with `Status::Registered`.
    pub result: Option<Value>,
    /// The agent `awm worker` registered for this session (`AWM_AGENT_ID`).
    pub adopted: bool,
}

/// Makes sure the session has a live agent in the project of its cwd: keeps the stored one, else registers. `projects`
/// is the answer of `GET /api/projects` when the caller has it (`Null` = it failed), `liveness` the outcome of
/// `agent_liveness` for the stored agent when already asked.
pub fn ensure_registered(
    input: &Value,
    state: &Map<String, Value>,
    projects: Option<&Value>,
    liveness: Option<Liveness>,
) -> io::Result<Registration> {
    let session_id = input["session_id"].as_str().unwrap_or_default();
    let cwd = js::text(&input["cwd"]).map_or_else(
        || {
            std::env::current_dir()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        },
        str::to_owned,
    );
    let none = Registration {
        status: Status::Unreachable,
        identity: project_identity(&cwd),
        project: None,
        agent_id: None,
        project_id: None,
        agent_name: None,
        result: None,
        adopted: false,
    };
    let own = |key: &str| js::text(js::get(state, key));
    let stored_id = own("agentId").unwrap_or_default();

    if let Some(adopted) = adopt_worker_agent(session_id, stored_id, &none)? {
        return Ok(adopted);
    }

    let live = liveness.unwrap_or_else(|| agent_liveness(stored_id));
    if live == Liveness::Unreachable {
        return Ok(none);
    }
    let usable = matches!(live, Liveness::Live | Liveness::Error);
    let fallback = if usable {
        Registration {
            status: Status::Kept,
            agent_id: own("agentId").map(str::to_owned),
            project_id: own("projectId").map(str::to_owned),
            agent_name: own("agentName").map(str::to_owned),
            ..none
        }
    } else {
        none
    };
    if usable {
        let Some(projects) = projects else {
            return Ok(fallback);
        };
        let project = find_project(projects, &fallback.identity, &cwd);
        let same = own("projectId").is_none_or(|id| project.is_some_and(|p| p["id"] == id));
        if same {
            return Ok(Registration {
                project: project.cloned(),
                ..fallback
            });
        }
    }
    if session_id.is_empty() {
        return Ok(Registration {
            status: Status::Skipped,
            ..fallback
        });
    }
    let fetched;
    let list = match projects {
        Some(list) => list,
        None => {
            fetched = api("GET", "/api/projects", Request::default()).unwrap_or_default();
            &fetched
        }
    };
    let project = find_project(list, &fallback.identity, &cwd).cloned();
    let own_name = Value::from(fallback.identity.name.as_str());
    let name = match &project {
        Some(project) => project.get("name"),
        None => Some(&own_name),
    };
    match register_session(session_id, name, &fallback.identity)? {
        Ok(result) => Ok(Registration {
            status: Status::Registered,
            project,
            agent_id: result["agentId"].as_str().map(str::to_owned),
            project_id: result["projectId"].as_str().map(str::to_owned),
            agent_name: Some(agent_name(session_id)),
            result: Some(result),
            ..fallback
        }),
        Err(status) => {
            if live == Liveness::Unknown {
                // Forgotten, so later hooks stop heartbeating a dead id.
                let gone = ["agentId", "projectId", "agentName"];
                save_state(
                    session_id,
                    gone.map(|key| (key.to_owned(), Value::Null))
                        .into_iter()
                        .collect(),
                )?;
            }
            Ok(Registration {
                status,
                project,
                ..fallback
            })
        }
    }
}

/// Worker mode: takes over the agent `awm worker` registered for this session (`AWM_AGENT_ID`, plain or a credential,
/// or with `AWM_AGENT_SECRET`) when the board still knows it.
fn adopt_worker_agent(
    session_id: &str,
    stored_id: &str,
    base: &Registration,
) -> io::Result<Option<Registration>> {
    let env = |name: &str| js::trim(&var(name)).to_owned();
    let raw = env("AWM_AGENT_ID");
    let id = plain_agent_id(&raw);
    if id.is_empty() || stored_id == id || session_id.is_empty() {
        return Ok(None);
    }
    let mut secret = secret_of_credential(&raw).to_owned();
    if secret.is_empty() {
        secret = env("AWM_AGENT_SECRET");
    }
    remember_secret(id, &secret);
    match agent_liveness(id) {
        Liveness::Live | Liveness::Error => {}
        live => {
            if live == Liveness::Unknown {
                debug(format_args!(
                    "AWM_AGENT_ID {id} is unknown to the board: registering normally"
                ));
            }
            return Ok(None);
        }
    }
    let name = Some(env("AWM_AGENT_NAME"))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| id.to_owned());
    let project_id = Some(env("AWM_PROJECT_ID")).filter(|p| !p.is_empty());
    let mut patch = Map::from_iter([
        ("agentId".to_owned(), id.into()),
        ("projectId".to_owned(), project_id.clone().into()),
        ("agentName".to_owned(), name.as_str().into()),
    ]);
    if !secret.is_empty() {
        patch.insert("agentSecret".to_owned(), secret.into());
    }
    save_state(session_id, patch)?;
    Ok(Some(Registration {
        status: Status::Kept,
        agent_id: Some(id.to_owned()),
        project_id,
        agent_name: Some(name),
        adopted: true,
        ..base.clone()
    }))
}
