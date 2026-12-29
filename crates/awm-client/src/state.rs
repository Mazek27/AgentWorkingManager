//! Session, subagent, credential and step files under `$AWM_HOME/sessions`, and their pruning.

use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, RandomState};
use std::io::{self, ErrorKind, Write};
use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::env::{awm_home, debug, lock_dir, read_text, safe_name, state_dir};
use crate::js;

const DEFAULT_AGENT_NAME: &str = "claude-code";
const LOCK_MAX_AGE_MS: i64 = 60 * 60 * 1000;
const SUBAGENT_FILES_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const SUBTASK_TIMER_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const SESSION_STATE_MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How long a hook waits for another hook of the same subagent that is creating its step subtask.
const STEP_LOCK_WAIT_MS: i64 = 2000;
/// A step lock older than this is left over from a killed hook and is taken over.
const STEP_LOCK_STALE_MS: i64 = 30 * 1000;

/// Directory mode where the Node hooks give none (the umask applies).
const DEFAULT_DIR: u32 = 0o777;
pub(crate) const PRIVATE_DIR: u32 = 0o700;

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/// `readdirSync(dir)`: the names, sorted as libuv does.
pub(crate) fn read_names(dir: &str) -> io::Result<Vec<String>> {
    let mut names = fs::read_dir(dir)?
        .map(|e| Ok(e?.file_name().to_string_lossy().into_owned()))
        .collect::<io::Result<Vec<_>>>()?;
    names.sort_unstable();
    Ok(names)
}

/// `JSON.parse(readFileSync(path, 'utf8'))`.
pub(crate) fn read_json(path: &str) -> Option<Value> {
    js::parse(&read_text(path)?)
}

pub(crate) fn read_object(path: &str) -> Option<Map<String, Value>> {
    match read_json(path)? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// The entries of an object or array (`{...v}`), `None` for a primitive.
pub(crate) fn spread(v: Value) -> Option<Map<String, Value>> {
    match v {
        Value::Object(map) => Some(map),
        Value::Array(list) => Some(
            list.into_iter()
                .enumerate()
                .map(|(i, v)| (i.to_string(), v))
                .collect(),
        ),
        _ => None,
    }
}

/// `mkdirSync(dir, { recursive: true, mode })`.
pub(crate) fn mkdir(dir: &str, mode: u32) -> io::Result<()> {
    make_dir(&awm_home(), PRIVATE_DIR)?;
    make_dir(dir, mode)
}

fn make_dir(dir: &str, mode: u32) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, mode);
    #[cfg(not(unix))]
    let _ = mode;
    builder.create(dir)
}

fn is_busy(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    ) || (cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33))) // sharing / lock violation
}

/// Runs `f`, retrying while Windows refuses it because another process has the file at that moment (parallel hooks).
/// Gives up after 10 attempts (under 0.5 s of waiting); other errors are returned at once.
pub fn retry_busy<T>(mut f: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut attempt = 1;
    loop {
        match f() {
            Err(err) if attempt < 10 && is_busy(&err) => {
                // Random, so hooks that collided once do not collide again in step.
                let wait = RandomState::new().hash_one(attempt) % (attempt * 10) + 1;
                std::thread::sleep(Duration::from_millis(wait));
                attempt += 1;
            }
            done => return done,
        }
    }
}

/// Writes `path` (0600) through a temporary file and a rename, after creating its directory with `dir_mode`.
pub fn write_atomic(path: &str, text: &str, dir_mode: u32) -> io::Result<()> {
    if let Some(dir) = Path::new(path).parent() {
        mkdir(&dir.to_string_lossy(), dir_mode)?;
    }
    let tmp = format!("{path}.{}.tmp", std::process::id());
    open_private(OpenOptions::new().write(true).truncate(true), &tmp)?
        .write_all(text.as_bytes())?;
    retry_busy(|| fs::rename(&tmp, path))
}

/// Opens a file for writing, created with 0600 or tightened to it (best effort: a failed chmod changes nothing).
pub(crate) fn open_private(options: &mut OpenOptions, path: &str) -> io::Result<fs::File> {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    let file = options.create(true).open(path)?;
    #[cfg(unix)]
    let _ = file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600));
    Ok(file)
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

pub fn state_path(session_id: &str) -> String {
    js::join(&[&state_dir(), &format!("{}.json", safe_name(session_id))])
}

/// The state of a session, empty when missing or corrupt.
pub fn load_state(session_id: &str) -> Map<String, Value> {
    if session_id.is_empty() {
        return Map::new();
    }
    read_json(&state_path(session_id))
        .and_then(spread)
        .unwrap_or_default()
}

/// Merges `patch` into the stored state and returns the result. A `Null` in `patch` deletes the key; leave a key out
/// to keep it.
pub fn save_state(session_id: &str, patch: Map<String, Value>) -> io::Result<Map<String, Value>> {
    if session_id.is_empty() {
        return Ok(Map::new());
    }
    let mut next = load_state(session_id);
    for (key, value) in patch {
        if value.is_null() {
            // Not remove(): it moves the last key into the gap.
            next.shift_remove(&key);
        } else {
            next.insert(key, value);
        }
    }
    next.insert("updatedAt".to_owned(), js::to_iso(js::now_ms()).into());
    let next = Value::Object(next);
    write_atomic(
        &state_path(session_id),
        &js::stringify_pretty(&next),
        PRIVATE_DIR,
    )?;
    Ok(spread(next).unwrap_or_default())
}

/// `claude-code-<first 6 chars of session_id>`: the board merges agents with the same name per project.
pub fn agent_name(session_id: &str) -> String {
    let short = js::slice(js::trim(session_id), 6);
    if short.is_empty() {
        DEFAULT_AGENT_NAME.to_owned()
    } else {
        format!("{DEFAULT_AGENT_NAME}-{short}")
    }
}

// ---------------------------------------------------------------------------
// Subagent files
// ---------------------------------------------------------------------------

fn session_dir(session_id: &str, suffix: &str) -> String {
    js::join(&[&state_dir(), &format!("{}.{suffix}", safe_name(session_id))])
}

fn id_file(dir: &str, id: &str, suffix: &str) -> String {
    js::join(&[dir, &format!("{}{suffix}", safe_name(id))])
}

/// The session's subagent files (one `<agent_id>.json` per running subagent).
pub fn subagent_dir(session_id: &str) -> String {
    session_dir(session_id, "subagents")
}

/// The session's pending Agent / Task calls (`<tool_use_id>.json`, written at PreToolUse).
pub fn pending_dir(session_id: &str) -> String {
    session_dir(session_id, "pending")
}

pub fn pending_path(session_id: &str, tool_use_id: &str) -> String {
    id_file(&pending_dir(session_id), tool_use_id, ".json")
}

/// The session's ancestor heartbeat marks (`<agentId>`, mtime = the last heartbeat).
pub fn beats_dir(session_id: &str) -> String {
    session_dir(session_id, "beats")
}

fn subagent_path(session_id: &str, agent_id: &str) -> String {
    id_file(&subagent_dir(session_id), agent_id, ".json")
}

/// The saved mapping of a subagent, `None` when there is none or it is unreadable.
pub fn load_subagent(session_id: &str, agent_id: &str) -> Option<Map<String, Value>> {
    if session_id.is_empty() || agent_id.is_empty() {
        return None;
    }
    read_object(&subagent_path(session_id, agent_id))
}

pub fn save_subagent(session_id: &str, agent_id: &str, obj: &Map<String, Value>) -> io::Result<()> {
    if session_id.is_empty() || agent_id.is_empty() {
        return Ok(());
    }
    write_atomic(
        &subagent_path(session_id, agent_id),
        &js::stringify_pretty(&Value::Object(obj.clone())),
        DEFAULT_DIR,
    )
}

pub fn remove_subagent(session_id: &str, agent_id: &str) {
    if !session_id.is_empty() && !agent_id.is_empty() {
        let _ = fs::remove_file(subagent_path(session_id, agent_id));
    }
}

/// The session's subagent credentials and steps. They outlive SubagentStop: a background subagent starts again with
/// the same agent id and must present its secret (AWM-534).
pub fn creds_dir(session_id: &str) -> String {
    session_dir(session_id, "creds")
}

/// `{agentId, agentName, agentSecret}` of a subagent.
pub fn load_subagent_credential(session_id: &str, subagent_id: &str) -> Option<Map<String, Value>> {
    if session_id.is_empty() || subagent_id.is_empty() {
        return None;
    }
    read_object(&id_file(&creds_dir(session_id), subagent_id, ".json")).filter(|c| {
        js::text(js::get(c, "agentSecret")).is_some() && js::get(c, "agentId").is_string()
    })
}

/// No-op without an agent id and a secret; `agent_name` `''` is stored as null.
pub fn save_subagent_credential(
    session_id: &str,
    subagent_id: &str,
    agent_id: &str,
    agent_name: &str,
    agent_secret: &str,
) {
    if [session_id, subagent_id, agent_id, agent_secret].contains(&"") {
        return;
    }
    let name = Some(agent_name).filter(|n| !n.is_empty());
    let text = js::stringify(
        &json!({ "agentId": agent_id, "agentName": name, "agentSecret": agent_secret }),
    );
    let file = id_file(&creds_dir(session_id), subagent_id, ".json");
    if let Err(err) = write_atomic(&file, &text, PRIVATE_DIR) {
        debug(format_args!("subagent credential not saved: {err}"));
    }
}

/// `{taskId, subtaskId}`: the step subtask the hook created for a subagent.
pub fn load_subagent_step(session_id: &str, subagent_id: &str) -> Option<Map<String, Value>> {
    if session_id.is_empty() || subagent_id.is_empty() {
        return None;
    }
    read_object(&id_file(&creds_dir(session_id), subagent_id, ".step.json"))
        .filter(|s| js::get(s, "taskId").is_string() && js::get(s, "subtaskId").is_string())
}

pub fn save_subagent_step(session_id: &str, subagent_id: &str, task_id: &str, subtask_id: &str) {
    if [session_id, subagent_id, task_id, subtask_id].contains(&"") {
        return;
    }
    let text = js::stringify(&json!({ "taskId": task_id, "subtaskId": subtask_id }));
    let file = id_file(&creds_dir(session_id), subagent_id, ".step.json");
    if let Err(err) = write_atomic(&file, &text, PRIVATE_DIR) {
        debug(format_args!("subagent step not saved: {err}"));
    }
}

/// The step lock of one subagent; dropping it releases it.
#[must_use]
pub struct StepLock(String);

impl Drop for StepLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Takes the step lock of a subagent, waiting up to 2 s for another hook that holds it; `None` when it stays held.
pub fn acquire_step_lock(session_id: &str, agent_id: &str) -> Option<StepLock> {
    let dir = subagent_dir(session_id);
    let file = id_file(&dir, agent_id, ".step.lock");
    let until = js::now_ms() + STEP_LOCK_WAIT_MS;
    loop {
        mkdir(&dir, DEFAULT_DIR).ok()?;
        match OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(_) => return Some(StepLock(file)),
            Err(err) if err.kind() != ErrorKind::AlreadyExists => return None,
            Err(_) => {}
        }
        match js::mtime_ms(&file) {
            None => continue, // released meanwhile
            Some(at) if js::now_ms() as f64 - at > STEP_LOCK_STALE_MS as f64 => {
                let _ = fs::remove_file(&file);
                continue;
            }
            Some(_) => {}
        }
        if js::now_ms() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Subtask ids of the session's running subagents.
pub fn subagent_subtask_ids(session_id: &str) -> BTreeSet<String> {
    if session_id.is_empty() {
        return BTreeSet::new();
    }
    let dir = subagent_dir(session_id);
    read_names(&dir)
        .unwrap_or_default()
        .iter()
        .filter(|name| name.ends_with(".json"))
        .filter_map(|name| read_object(&js::join(&[&dir, name])))
        .filter_map(|sub| js::text(js::get(&sub, "subtaskId")).map(str::to_owned))
        .collect()
}

// ---------------------------------------------------------------------------
// Subtask timers
// ---------------------------------------------------------------------------

/// The session's subtask timers (one `<subtaskId>.json` per timed step).
pub fn timer_dir(session_id: &str) -> String {
    session_dir(session_id, "timers")
}

/// Starts a timer (`{startedAt, seenMeasuredAt?}`) unless one runs: exclusive create, so two hooks at once never
/// reset it.
pub fn start_timer(session_id: &str, subtask_id: &str, timer: &Map<String, Value>) {
    let dir = timer_dir(session_id);
    let mut body = Map::from_iter([("subtaskId".to_owned(), subtask_id.into())]);
    body.extend(timer.clone());
    let text = js::stringify(&Value::Object(body));
    // An error = already running or unwritable.
    let _ = retry_busy(|| {
        mkdir(&dir, DEFAULT_DIR)?;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(id_file(&dir, subtask_id, ".json"))?
            .write_all(text.as_bytes())
    });
}

/// Removes a timer; true only for the caller that took it (a parallel hook gets false).
pub fn take_timer(session_id: &str, subtask_id: &str) -> bool {
    fs::remove_file(id_file(&timer_dir(session_id), subtask_id, ".json")).is_ok()
}

/// Moves the legacy state key `subtaskTimers` (plugin <= 0.42) into timer files and clears it.
pub fn migrate_legacy_timers(
    session_id: &str,
    state: &Map<String, Value>,
    now: i64,
) -> io::Result<()> {
    let legacy = js::get(state, "subtaskTimers");
    if !legacy.is_object() && !legacy.is_array() {
        return Ok(());
    }
    for (id, timer) in load_subtask_timers(session_id, Some(state), now) {
        if let Value::Object(timer) = timer {
            start_timer(session_id, &id, &timer);
        }
    }
    save_state(
        session_id,
        Map::from_iter([("subtaskTimers".to_owned(), Value::Null)]),
    )?;
    Ok(())
}

/// The running timers, `{<subtaskId>: {startedAt, seenMeasuredAt?}}`: the timer files plus the legacy key of `state`.
/// Timer files older than 7 days are deleted.
pub fn load_subtask_timers(
    session_id: &str,
    state: Option<&Map<String, Value>>,
    now: i64,
) -> Map<String, Value> {
    let mut timers = Map::new();
    if session_id.is_empty() {
        return timers;
    }
    let fresh = |timer: &Value| {
        timer["startedAt"]
            .as_str()
            .and_then(js::date_parse)
            .is_some_and(|at| now - at <= SUBTASK_TIMER_MAX_AGE_MS)
    };
    let legacy = state.and_then(|s| spread(js::get(s, "subtaskTimers").clone()));
    for (id, timer) in legacy.unwrap_or_default() {
        if fresh(&timer) {
            timers.insert(id, json!({ "startedAt": timer["startedAt"] }));
        }
    }
    let dir = timer_dir(session_id);
    for name in read_names(&dir).unwrap_or_default() {
        if !name.ends_with(".json") {
            continue;
        }
        let file = js::join(&[&dir, &name]);
        let Some(timer) = read_json(&file) else {
            continue;
        };
        let Some(id) = timer["subtaskId"].as_str() else {
            continue;
        };
        if !fresh(&timer) {
            let _ = fs::remove_file(&file);
            continue;
        }
        let mut kept = json!({ "startedAt": timer["startedAt"] });
        if let Some(seen) = timer.get("seenMeasuredAt") {
            kept["seenMeasuredAt"] = seen.clone();
        }
        timers.insert(id.to_owned(), kept);
    }
    timers
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

fn older_than(path: &str, max_age: i64, now: i64) -> bool {
    js::mtime_ms(path).is_some_and(|at| now as f64 - at > max_age as f64)
}

/// Deletes the files of `dir` that `wanted(name)` accepts and that are older than `max_age`.
fn prune_old(dir: &str, wanted: impl Fn(&str) -> bool, max_age: i64, now: i64) {
    for name in read_names(dir).unwrap_or_default() {
        let file = js::join(&[dir, &name]);
        if wanted(&name) && older_than(&file, max_age, now) {
            let _ = fs::remove_file(file);
        }
    }
}

/// Deletes dedupe locks and the statusline's per-session cache files older than an hour.
pub fn prune_locks(now: i64) {
    prune_old(&lock_dir(), |n| n.ends_with(".lock"), LOCK_MAX_AGE_MS, now);
    prune_old(
        &js::join(&[&awm_home(), "statusline"]),
        |n| n.ends_with(".json") || n.ends_with(".tmp"),
        LOCK_MAX_AGE_MS,
        now,
    );
}

/// Deletes subagent, pending and heartbeat files older than 24 h (a parked subagent's: 24 h after its park deadline),
/// timers and credentials older than 7 days. A directory goes once it is empty and itself that old, so a session that
/// is using it is never raced.
pub fn prune_subagent_files(now: i64) {
    for name in read_names(&state_dir()).unwrap_or_default() {
        let max_age = match name.rsplit_once('.').map(|(_, suffix)| suffix) {
            Some("subagents" | "pending" | "beats") => SUBAGENT_FILES_MAX_AGE_MS,
            Some("timers" | "creds") => SUBTASK_TIMER_MAX_AGE_MS,
            _ => continue,
        };
        let dir = js::join(&[&state_dir(), &name]);
        for file in read_names(&dir).unwrap_or_default() {
            let path = js::join(&[&dir, &file]);
            let park_running = || {
                read_json(&path)
                    .and_then(|v| js::date_parse(v["parkDeadline"].as_str()?))
                    .is_some_and(|at| now - at <= max_age)
            };
            if older_than(&path, max_age, now) && !(name.ends_with(".subagents") && park_running())
            {
                let _ = fs::remove_file(&path);
            }
        }
        if read_names(&dir).is_ok_and(|left| left.is_empty()) && older_than(&dir, max_age, now) {
            let _ = fs::remove_dir(&dir);
        }
    }
}

/// Deletes session state files not touched for 30 days.
pub fn prune_session_state(now: i64) {
    prune_old(
        &state_dir(),
        |n| n.ends_with(".json"),
        SESSION_STATE_MAX_AGE_MS,
        now,
    );
}
