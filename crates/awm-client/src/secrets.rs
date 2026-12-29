//! Agent credentials: `<agentId>.<secret>`, where a secret is stored, and the headers that carry it.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde_json::{Map, Value};

use crate::env::{state_dir, var};
use crate::js;
use crate::state::{creds_dir, read_json, read_names, state_path, subagent_dir};

/// Secrets learnt or looked up in this process, by plain agent id.
static KNOWN: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);
static CURRENT_SESSION: Mutex<String> = Mutex::new(String::new());

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn split(id: &str) -> (&str, &str) {
    match id.split_once('.') {
        Some((plain, secret)) if !plain.is_empty() => (plain, secret),
        _ => (id, ""),
    }
}

/// The agent id without the secret of a compound credential.
pub fn plain_agent_id(id: &str) -> &str {
    split(id).0
}

/// The secret of a compound credential, or `''`.
pub fn secret_of_credential(id: &str) -> &str {
    split(id).1
}

/// Remembers the session of this hook run, so `agent_headers` can look a secret up in its files.
pub fn set_current_session(session_id: &str) {
    *lock(&CURRENT_SESSION) = session_id.to_owned();
}

pub fn remember_secret(agent_id: &str, secret: &str) {
    if !agent_id.is_empty() && !secret.is_empty() {
        lock(&KNOWN).insert(plain_agent_id(agent_id).to_owned(), secret.to_owned());
    }
}

fn secret_from_file(file: &str, plain: &str) -> Option<String> {
    let parsed = read_json(file)?;
    if parsed["agentId"] != *plain {
        return None;
    }
    js::text(&parsed["agentSecret"]).map(str::to_owned)
}

fn secret_from_dir(dir: &str, suffix: &str, plain: &str) -> Option<String> {
    read_names(dir)
        .ok()?
        .iter()
        .filter(|f| f.ends_with(suffix))
        .find_map(|f| secret_from_file(&js::join(&[dir, f]), plain))
}

/// The secret of an agent, `''` when unknown. In this order: the compound id's own, this process's memory, the files
/// of the session (`session_id` or the session of this run), the env of a worker, and without a session (a script
/// outside a hook) every session state.
pub fn agent_secret_for(agent_id: &str, session_id: &str) -> String {
    let (plain, own) = split(agent_id);
    if !own.is_empty() || plain.is_empty() {
        return own.to_owned();
    }
    if let Some(known) = lock(&KNOWN).get(plain) {
        return known.clone();
    }
    let sid = if session_id.is_empty() {
        lock(&CURRENT_SESSION).clone()
    } else {
        session_id.to_owned()
    };
    let in_session = || {
        if sid.is_empty() {
            return None;
        }
        secret_from_file(&state_path(&sid), plain)
            .or_else(|| secret_from_dir(&subagent_dir(&sid), "", plain))
            .or_else(|| secret_from_dir(&creds_dir(&sid), "", plain))
    };
    let of_worker = || {
        let secret = js::trim(&var("AWM_AGENT_SECRET")).to_owned();
        let same = plain_agent_id(js::trim(&var("AWM_AGENT_ID"))) == plain;
        (same && !secret.is_empty()).then_some(secret)
    };
    let in_any_session = || {
        sid.is_empty()
            .then(|| secret_from_dir(&state_dir(), ".json", plain))?
    };
    let found = in_session().or_else(of_worker).or_else(in_any_session);
    if let Some(secret) = &found {
        remember_secret(plain, secret);
    }
    found.unwrap_or_default()
}

/// The credential the model passes as agentId: `<agentId>.<secret>`, or the id alone when no secret is known.
pub fn agent_credential_of(agent_id: &str, session_id: &str) -> String {
    let secret = agent_secret_for(agent_id, session_id);
    if secret.is_empty() {
        agent_id.to_owned()
    } else {
        format!("{}.{secret}", plain_agent_id(agent_id))
    }
}

/// The headers attributing a REST mutation to an agent (CONTRACT "Agent attribution from REST").
pub fn agent_headers(agent_id: &str, session_id: &str) -> Vec<(&'static str, String)> {
    if agent_id.is_empty() {
        return Vec::new();
    }
    let secret = agent_secret_for(agent_id, session_id);
    if secret.is_empty() {
        return vec![("x-awm-agent-id", agent_id.to_owned())];
    }
    vec![
        ("x-awm-agent-id", plain_agent_id(agent_id).to_owned()),
        ("x-awm-agent-secret", secret),
    ]
}

/// The state fields for a register answer: an issued secret; `kept` / `withheld` leave the stored one.
pub fn secret_patch(result: &Value) -> Map<String, Value> {
    let mut patch = Map::new();
    if !matches!(result["credential"].as_str(), Some("kept" | "withheld"))
        && let Some(secret) = js::text(&result["agentSecret"])
    {
        patch.insert("agentSecret".to_owned(), secret.into());
    }
    patch
}
