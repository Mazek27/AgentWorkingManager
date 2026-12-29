//! The offline outbox (`outbox.mjs`): board writes that failed because the board was unreachable, replayed in order
//! later with their original timestamp.
//!
//! Node and Rust hooks share the files. Only a holder of `outbox.lock` writes `outbox.jsonl`; a writer that cannot get
//! the lock leaves its entry in an `outbox.pending.*.jsonl` file of its own, which the next holder moves into the
//! outbox. A line that stays queued is kept and compared as the text it is, never serialized again.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Map, Value, json};

use crate::api::{self, API_TIMEOUT_MS, Error, Request};
use crate::env::{awm_home, base_url, debug, read_text};
use crate::js;
use crate::secrets::agent_headers;
use crate::state::read_names;

const ENTRY_MAX_BYTES: usize = 64 * 1024;
const MAX_LINES: usize = 500;
const FAILED_MAX_LINES: usize = 1000;
const MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS: f64 = 30_000.0;
const LOCK_RETRY: Duration = Duration::from_millis(25);
pub const LOCK_WAIT_MS: i64 = 250;
pub const REPLAY_MAX_ENTRIES: usize = 25;
pub const REPLAY_BUDGET_MS: i64 = 2500;

const PENDING_PREFIX: &str = "outbox.pending.";
const PENDING_SUFFIX: &str = ".jsonl";

/// What `send_or_queue` did with a write.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Sent(Value),
    /// `behind` (only waits behind earlier writes) or `offline`.
    Queued(&'static str),
}

/// How a replay ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Replay {
    /// Nothing queued for this board.
    Empty,
    /// Everything for this board was sent or dead-lettered.
    Drained,
    /// A limit was hit, or the lock was busy.
    Partial,
    /// Stopped by the board.
    Offline,
}

static REPLAYED: AtomicBool = AtomicBool::new(false);

/// True once a replay ran in this process: a hook replays at most once.
pub fn outbox_replayed_this_run() -> bool {
    REPLAYED.load(Ordering::Relaxed)
}

fn home_file(name: &str) -> String {
    js::join(&[&awm_home(), name])
}

/// Queued writes, one JSON entry per line.
pub fn outbox_path() -> String {
    home_file("outbox.jsonl")
}

/// Dead letters: expired, overflowed or rejected entries.
pub fn outbox_failed_path() -> String {
    home_file("outbox.failed.jsonl")
}

// ---------------------------------------------------------------------------
// Lock and files
// ---------------------------------------------------------------------------

/// A lock this process took; dropping it releases it.
struct Lock(String);

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn acquire(wait_ms: i64) -> io::Result<Option<Lock>> {
    let file = home_file("outbox.lock");
    let deadline = js::now_ms() + wait_ms;
    let mut took_over = false;
    fs::create_dir_all(awm_home())?;
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(_) => return Ok(Some(Lock(file))),
            Err(e) if e.kind() != ErrorKind::AlreadyExists => return Err(e),
            Err(_) => {}
        }
        let stale = || js::mtime_ms(&file).is_some_and(|m| js::now_ms() as f64 - m > LOCK_STALE_MS);
        if !took_over && stale() {
            took_over = true;
            let _ = fs::remove_file(&file);
            continue;
        }
        if js::now_ms() >= deadline {
            return Ok(None);
        }
        std::thread::sleep(LOCK_RETRY);
    }
}

/// Runs `f(held)` under the outbox lock. Not acquired within `wait_ms`, or a file error: runs `f(false)`, which must
/// then leave `outbox.jsonl` alone.
pub fn with_outbox_lock<T>(wait_ms: i64, f: impl FnOnce(bool) -> T) -> T {
    let lock = acquire(wait_ms).unwrap_or_else(|e| {
        debug(format_args!("outbox lock: {e}"));
        None
    });
    if lock.is_none() {
        debug("outbox lock not acquired");
    }
    f(lock.is_some())
}

/// The non-blank lines of a file, none when it cannot be read.
fn read_lines(file: &str) -> Vec<String> {
    read_text(file)
        .unwrap_or_default()
        .lines()
        .filter(|l| !js::trim(l).is_empty())
        .map(str::to_owned)
        .collect()
}

fn joined(lines: &[String]) -> String {
    lines.iter().flat_map(|l| [l.as_str(), "\n"]).collect()
}

fn write_lines(file: &str, lines: &[String]) -> io::Result<()> {
    let tmp = format!("{file}.{}.tmp", std::process::id());
    fs::write(&tmp, joined(lines))?;
    fs::rename(&tmp, file)
}

fn append_lines(file: &str, lines: &[String]) -> io::Result<()> {
    OpenOptions::new()
        .append(true)
        .create(true)
        .open(file)?
        .write_all(joined(lines).as_bytes())
}

/// The newest `max` lines.
fn newest(lines: &[String], max: usize) -> &[String] {
    &lines[lines.len().saturating_sub(max)..]
}

fn random_hex(bytes: usize) -> io::Result<String> {
    let mut buf = vec![0; bytes];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| io::Error::other("no random bytes"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

// ---------------------------------------------------------------------------
// Dead letters
// ---------------------------------------------------------------------------

fn append_failed(records: &[Value]) -> io::Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    let file = outbox_failed_path();
    let mut lines = read_lines(&file);
    lines.extend(records.iter().map(js::stringify));
    write_lines(&file, newest(&lines, FAILED_MAX_LINES))
}

/// The dead letter of a line: its entry with every key it had, or `{raw}`.
fn failed_record(line: &str, reason: &str, extra: &[(&str, Value)]) -> Value {
    let mut record =
        parse_line(line).unwrap_or_else(|| Map::from_iter([("raw".to_owned(), Value::from(line))]));
    record.insert("failedAt".to_owned(), js::to_iso(js::now_ms()).into());
    record.insert("reason".to_owned(), reason.into());
    for (key, value) in extra {
        record.insert((*key).to_owned(), value.clone());
    }
    Value::Object(record)
}

/// SessionStart line for the dead letters written since the last one shown, `''` when there are none. Marks them shown.
pub fn failed_writes_line() -> String {
    let seen_file = home_file("outbox.failed.seen");
    let seen = read_text(&seen_file).unwrap_or_default();
    let seen = js::trim(&seen);
    let failed = outbox_failed_path();
    let times: Vec<String> = read_lines(&failed)
        .iter()
        .filter_map(|l| js::parse(l)?.get("failedAt")?.as_str().map(str::to_owned))
        .filter(|t| t.as_str() > seen)
        .collect();
    match times.iter().max() {
        Some(last) if fs::write(&seen_file, last).is_ok() => format!(
            "AWM: {} board write(s) of earlier sessions were dropped (expired or rejected): see {failed}",
            times.len()
        ),
        _ => String::new(),
    }
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/// The only writes the outbox queues (docs/CONTRACT.md "Original timestamp (hook outbox)").
fn is_queueable(method: &str, path: &str) -> bool {
    [
        ("POST", "/api/tasks/", "/links"),
        ("POST", "/api/tasks/", "/notes"),
        ("PUT", "/api/tasks/", "/subtasks/sync"),
        ("PATCH", "/api/subtasks/", ""),
    ]
    .iter()
    .any(|(m, prefix, suffix)| {
        *m == method
            && path
                .strip_prefix(prefix)
                .and_then(|p| p.strip_suffix(suffix))
                .is_some_and(|id| !id.is_empty() && !id.contains(['/', '?', '#']))
    })
}

/// A well-formed entry: an object with a queueable write and a parseable `ts`.
fn parse_line(line: &str) -> Option<Map<String, Value>> {
    let Value::Object(entry) = js::parse(line)? else {
        return None;
    };
    let text = |key| js::get(&entry, key).as_str();
    (is_queueable(text("method")?, text("path")?) && js::date_parse(text("ts")?).is_some())
        .then_some(entry)
}

/// Identity of a line: the id of its entry, else the exact text.
fn line_key(line: &str) -> String {
    match parse_line(line)
        .as_ref()
        .and_then(|e| js::text(js::get(e, "id")))
    {
        Some(id) => format!("id:{id}"),
        None => format!("raw:{line}"),
    }
}

/// Queued for another board than the current one (projects can use different boards and share one outbox).
fn is_foreign(entry: &Map<String, Value>) -> bool {
    js::text(js::get(entry, "url")).is_some_and(|url| url != base_url())
}

fn is_expired(entry: &Map<String, Value>) -> bool {
    js::get(entry, "ts")
        .as_str()
        .and_then(js::date_parse)
        .is_some_and(|ts| js::now_ms() - ts > MAX_AGE_MS)
}

/// False when only fresh entries of other boards are queued: a replay then needs neither the lock nor a rewrite.
fn has_local_work(lines: &[String]) -> bool {
    lines
        .iter()
        .any(|l| parse_line(l).is_none_or(|e| !is_foreign(&e) || is_expired(&e)))
}

// ---------------------------------------------------------------------------
// Pending files
// ---------------------------------------------------------------------------

/// Names of the pending files, oldest first.
fn pending_names() -> Vec<String> {
    let mut names = read_names(&awm_home()).unwrap_or_default();
    names.retain(|n| n.starts_with(PENDING_PREFIX) && n.ends_with(PENDING_SUFFIX));
    names
}

/// Queues a line without the lock. The rename keeps a reader from seeing half of it.
fn write_pending(line: String) -> io::Result<()> {
    let name = home_file(&format!(
        "{PENDING_PREFIX}{:013}-{}-{}",
        js::now_ms(),
        std::process::id(),
        random_hex(4)?
    ));
    let tmp = format!("{name}.tmp");
    fs::create_dir_all(awm_home())?;
    fs::write(&tmp, joined(&[line]))?;
    fs::rename(&tmp, format!("{name}{PENDING_SUFFIX}"))
}

/// Under the lock only: moves the pending files into the outbox and returns its lines. An entry already queued is
/// skipped: a crash between the append and the delete must not double it.
fn absorb_pending() -> io::Result<Vec<String>> {
    let file = outbox_path();
    let mut lines = read_lines(&file);
    let names = pending_names();
    if names.is_empty() {
        return Ok(lines);
    }
    let mut keys: HashSet<String> = lines.iter().map(|l| line_key(l)).collect();
    let added: Vec<String> = names
        .iter()
        .flat_map(|n| read_lines(&home_file(n)))
        .filter(|l| keys.insert(line_key(l)))
        .collect();
    if !added.is_empty() {
        append_lines(&file, &added)?;
    }
    for name in &names {
        let _ = fs::remove_file(home_file(name));
    }
    lines.extend(added);
    Ok(lines)
}

/// True when the outbox is non-empty or a pending file exists.
pub fn outbox_has_entries() -> bool {
    fs::metadata(outbox_path()).is_ok_and(|m| m.len() > 0) || !pending_names().is_empty()
}

// ---------------------------------------------------------------------------
// Queue, replay, send
// ---------------------------------------------------------------------------

/// Queues one write: `{method, path, body, agentId, sessionId}`, optionally with its `id`, `ts` and `url`. A key left
/// out of `entry` is JavaScript's undefined. False when it was not queued (over 64 KiB, file error).
pub fn enqueue(entry: &Value) -> bool {
    try_enqueue(entry).unwrap_or_else(|e| {
        debug(format_args!("outbox: enqueue failed: {e}"));
        false
    })
}

fn try_enqueue(entry: &Value) -> io::Result<bool> {
    let given = |key: &str| entry.get(key).filter(|v| js::truthy(v)).cloned();
    let id = match given("id") {
        Some(id) => id,
        None => random_hex(8)?.into(),
    };
    let mut record = Map::new();
    let mut put = |key: &str, value: Value| record.insert(key.to_owned(), value);
    put("v", 1.into());
    put("id", id);
    put(
        "ts",
        given("ts").unwrap_or_else(|| js::to_iso(js::now_ms()).into()),
    );
    put("url", given("url").unwrap_or_else(|| base_url().into()));
    for key in ["method", "path", "body"] {
        if let Some(value) = entry.get(key) {
            put(key, value.clone());
        }
    }
    put("agentId", entry["agentId"].clone());
    put("sessionId", entry["sessionId"].clone());
    let line = js::stringify(&Value::Object(record));
    if line.len() > ENTRY_MAX_BYTES {
        debug(format_args!(
            "outbox: {} {} not queued (over {ENTRY_MAX_BYTES} bytes)",
            js::string(&entry["method"]),
            js::string(&entry["path"])
        ));
        return Ok(false);
    }
    with_outbox_lock(LOCK_WAIT_MS, |held| {
        if !held {
            write_pending(line)?;
            return Ok(true);
        }
        let file = outbox_path();
        let mut lines = absorb_pending()?;
        lines.push(line);
        if lines.len() <= MAX_LINES {
            append_lines(&file, newest(&lines, 1))?;
            return Ok(true);
        }
        let kept = newest(&lines, MAX_LINES);
        let overflow: Vec<Value> = lines[..lines.len() - kept.len()]
            .iter()
            .map(|l| failed_record(l, "overflow", &[]))
            .collect();
        append_failed(&overflow)?;
        write_lines(&file, kept)?;
        Ok(true)
    })
}

/// Network error, timeout, 5xx, 401, 403, 408 or 429: the write stays queued.
fn is_transient(err: &Error) -> bool {
    err.status()
        .is_none_or(|s| s >= 500 || matches!(s, 401 | 403 | 408 | 429))
}

fn headers_of(agent_id: &str) -> Vec<(String, String)> {
    agent_headers(agent_id, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect()
}

/// `replay_outbox_with` the limits of a hook.
pub fn replay_outbox() -> Replay {
    replay_outbox_with(REPLAY_MAX_ENTRIES, REPLAY_BUDGET_MS, js::now_ms)
}

/// Sends the queued writes of the current board in order, under the lock, at most `max_entries` within `budget_ms`.
/// Entries of other boards stay where they are. `clock` measures only the budget.
pub fn replay_outbox_with(max_entries: usize, budget_ms: i64, clock: impl Fn() -> i64) -> Replay {
    REPLAYED.store(true, Ordering::Relaxed);
    let mut queued = read_lines(&outbox_path());
    queued.extend(
        pending_names()
            .iter()
            .flat_map(|n| read_lines(&home_file(n))),
    );
    if !has_local_work(&queued) {
        return Replay::Empty;
    }
    with_outbox_lock(LOCK_WAIT_MS, |held| {
        if !held {
            return Ok(if outbox_has_entries() {
                Replay::Partial
            } else {
                Replay::Empty
            });
        }
        replay_locked(max_entries, budget_ms, clock)
    })
    .unwrap_or_else(|e: io::Error| {
        debug(format_args!("outbox: replay failed: {e}"));
        Replay::Offline
    })
}

fn replay_locked(
    max_entries: usize,
    budget_ms: i64,
    clock: impl Fn() -> i64,
) -> io::Result<Replay> {
    let lines = absorb_pending()?;
    if lines.is_empty() {
        return Ok(Replay::Empty);
    }
    let started = clock();
    let mut failed = Vec::new();
    // How many lines of each key this run sent or dead-lettered.
    let mut done: HashMap<String, usize> = HashMap::new();
    let mut outcome = Replay::Drained;
    let mut attempted = 0;
    for line in &lines {
        match parse_line(line) {
            None => {
                let error = ("error", "malformed outbox line".into());
                failed.push(failed_record(line, "rejected", &[error]));
            }
            Some(entry) if is_expired(&entry) => failed.push(failed_record(line, "expired", &[])),
            Some(entry) if is_foreign(&entry) => continue,
            Some(entry) => {
                let left = budget_ms - (clock() - started);
                if attempted >= max_entries || left <= 0 {
                    outcome = Replay::Partial;
                    break;
                }
                attempted += 1;
                if let Err(e) = send_entry(&entry, left) {
                    if is_transient(&e) {
                        debug(format_args!("outbox: replay stopped: {e}"));
                        outcome = Replay::Offline;
                        break;
                    }
                    let extra = [
                        ("status", json!(e.status())),
                        ("error", e.to_string().into()),
                    ];
                    failed.push(failed_record(line, "rejected", &extra));
                }
            }
        }
        *done.entry(line_key(line)).or_default() += 1;
    }
    if done.is_empty() {
        return Ok(outcome);
    }
    // Dead letters first: a failure in between leaves a duplicate dead letter, never a lost one.
    append_failed(&failed)?;
    // Read again: an older plugin without pending files may have appended meanwhile.
    let file = outbox_path();
    let mut rest = read_lines(&file);
    rest.retain(|l| match done.get_mut(&line_key(l)) {
        Some(n) if *n > 0 => {
            *n -= 1;
            false
        }
        _ => true,
    });
    write_lines(&file, &rest)?;
    Ok(outcome)
}

fn send_entry(entry: &Map<String, Value>, left_ms: i64) -> Result<Value, Error> {
    let text = |key| js::get(entry, key).as_str().unwrap_or_default();
    let agent_id = js::get(entry, "agentId");
    let mut headers = if js::truthy(agent_id) {
        headers_of(&js::string(agent_id))
    } else {
        Vec::new()
    };
    headers.push(("x-awm-original-timestamp".to_owned(), text("ts").to_owned()));
    api::api(
        text("method"),
        text("path"),
        Request {
            body: entry.get("body").cloned(),
            headers,
            timeout_ms: API_TIMEOUT_MS.min(left_ms.unsigned_abs()),
        },
    )
}

/// Sends a write with the agent's headers, or queues it when the board is unreachable. Writes queued earlier go first:
/// when their replay does not finish, this one is queued behind them. A write the outbox does not take (`is_queueable`)
/// is only sent. `Err`: the board refused it, or it could not be queued.
pub fn send_or_queue(
    method: &str,
    path: &str,
    body: Value,
    agent_id: &str,
    session_id: &str,
) -> Result<Outcome, Error> {
    let send = |body| {
        let headers = headers_of(agent_id);
        let request = Request {
            body: Some(body),
            headers,
            ..Request::default()
        };
        api::api(method, path, request).map(Outcome::Sent)
    };
    if !is_queueable(method, path) {
        return send(body);
    }
    let or_null = |id: &str| (!id.is_empty()).then(|| id.to_owned());
    let entry = json!({
        "method": method,
        "path": path,
        "body": body,
        "agentId": or_null(agent_id),
        "sessionId": or_null(session_id),
    });
    if outbox_has_entries() {
        let reason = match replay_outbox() {
            Replay::Empty | Replay::Drained => "",
            Replay::Partial => "behind",
            Replay::Offline => "offline",
        };
        if !reason.is_empty() {
            return if enqueue(&entry) {
                Ok(Outcome::Queued(reason))
            } else {
                Err(Error::Other(format!(
                    "outbox: could not queue {method} {path}"
                )))
            };
        }
    }
    match send(body) {
        Err(e) if is_transient(&e) && enqueue(&entry) => Ok(Outcome::Queued("offline")),
        done => done,
    }
}
