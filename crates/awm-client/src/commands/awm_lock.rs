//! `awm-lock` (`plugin/scripts/awm-lock.mjs`, whose head describes both protocols): the merge + deploy lock as a server
//! project lease, or as a `flock` file where no board answered; `need` and `hold`.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{Duration, SystemTime};

use serde_json::{Map, Value, json};

use crate::api::{Error, Request, api};
use crate::cli::{Args, CliError, argv, err, out, parse_args};
use crate::env::{awm_home, plugin_root, read_text, var};
use crate::lock::*;
use crate::need::{Need, lease_need};
use crate::outbox::random_hex;
use crate::park::{Park, ParkRecord, collapse, find_agent, live_wait, park};
use crate::proc::{detach, pid_alive, terminate_group};
use crate::secrets::{agent_headers, plain_agent_id};
use crate::state::read_names;
use crate::text::template;
use crate::{js, signals};

const USAGE: &str = "usage: node awm-lock.mjs acquire [--agent <agentId>] [--name <lease>] [--task <id|key>] [--owner <label>] [--wait <sec>] [--ttl <sec>] [--local] [--if-needed] [--json]
       node awm-lock.mjs need [--base <ref>] [--json]
       node awm-lock.mjs renew --token <token> [--ttl <sec>] [--agent <agentId>] [--json]
       node awm-lock.mjs hold --token <token> --pid <pid> [--agent <agentId>] [--json]
       node awm-lock.mjs release --token <token> [--agent <agentId>] [--json]
       node awm-lock.mjs status [--agent <agentId>] [--name <lease>] [--owner <label>] [--local] [--json]
  lease mode: agent = --agent or env AWM_AGENT_ID, no --local (server lease --name, default merge-deploy).
  --wait up to 86400 s (above ~590 s run it as a background call). hold: lease tokens only, releases when <pid> exits.
  file mode otherwise: acquire also takes --lock <file> --park <sec>; release and status take --lock <file>.";

#[derive(Debug)]
enum Fail {
    /// Exit code 1, with the usage.
    Usage(String),
    /// Exit code 3.
    NotHeld(String),
    /// The board cannot be used for a lease right now (it never answered, or has no lease endpoints): file mode.
    Fallback(String),
    /// A transient error after the board had answered in this run: never a file lock.
    BoardTransient(String),
    Api(Error),
    Other(String),
}

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fail::Usage(m)
            | Fail::NotHeld(m)
            | Fail::Fallback(m)
            | Fail::BoardTransient(m)
            | Fail::Other(m) => f.write_str(m),
            Fail::Api(e) => e.fmt(f),
        }
    }
}

impl From<Error> for Fail {
    fn from(e: Error) -> Self {
        Fail::Api(e)
    }
}

impl From<std::io::Error> for Fail {
    fn from(e: std::io::Error) -> Self {
        Fail::Other(e.to_string())
    }
}

impl From<CliError> for Fail {
    fn from(e: CliError) -> Self {
        match e {
            CliError::Usage(m) => Fail::Usage(m),
            CliError::Git(m) | CliError::Other(m) => Fail::Other(m),
        }
    }
}

type Outcome<T = Value> = Result<T, Fail>;

fn usage<T>(msg: impl Into<String>) -> Outcome<T> {
    Err(Fail::Usage(msg.into()))
}

fn sleep(ms: i64) {
    std::thread::sleep(Duration::from_millis(ms.max(0) as u64));
}

fn int_arg(args: &Args, name: &str, min: i64, max: i64) -> Outcome<Option<i64>> {
    let Some(value) = args.get(name) else {
        return Ok(None);
    };
    let n = js_number(value);
    if n.fract() != 0.0 || n < min as f64 || n > max as f64 {
        return usage(format!("--{name} must be an integer {min}..{max}"));
    }
    Ok(Some(n as i64))
}

/// `basename(process.cwd())`.
fn cwd_name() -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    cwd.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn script_path() -> String {
    js::join(&[&plugin_root(), "scripts", "awm-lock.mjs"])
}

fn remove(path: &str) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

// --- File mode ---

fn read_owner(lock: &str) -> Option<Owner> {
    parse_owner(&read_text(&owner_path(lock))?)
}

fn flock_works(args: &[&str]) -> bool {
    Command::new("flock")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn require_flock() -> Outcome<()> {
    if flock_works(&["--version"]) {
        return Ok(());
    }
    usage("the `flock` command (util-linux) is required and was not found")
}

/// True when nobody holds the lock right now.
fn is_free(lock: &str) -> bool {
    flock_works(&["-n", lock, "true"])
}

/// The live tickets in order. `prune`: also removes the dead ones.
fn read_queue(lock: &str, prune: bool) -> std::io::Result<Vec<Entry>> {
    let dir = queue_dir(lock);
    let now = js::now_ms();
    let mut live: Vec<Entry> = Vec::new();
    for name in read_names(&dir).unwrap_or_default() {
        if !is_ticket_name(&name) {
            continue;
        }
        let path = js::join(&[&dir, &name]);
        let (Some(mtime), Some(text)) = (js::mtime_ms(&path), read_text(&path)) else {
            continue; // removed meanwhile
        };
        let ticket = parse_ticket(&text);
        let state = ticket_state(ticket.as_ref(), now, mtime, pid_alive);
        match ticket {
            Some(ticket) if state != "dead" => live.push(Entry {
                name,
                path,
                position: live.len() + 1,
                state,
                ticket,
            }),
            _ if prune => remove(&path)?,
            _ => {}
        }
    }
    Ok(live)
}

/// Creates the queue directory for this user only. The lock is usually in /tmp, where another user can plant a link or
/// a file under its known name: refused, where the script would use it.
fn make_queue_dir(dir: &str) -> std::io::Result<()> {
    if let Some(parent) = Path::new(dir).parent() {
        fs::create_dir_all(parent)?;
    }
    #[cfg_attr(not(unix), expect(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    match builder.create(dir) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        done => return done,
    }
    if fs::symlink_metadata(dir)?.is_dir() {
        return Ok(());
    }
    Err(std::io::Error::other(format!(
        "{dir} is a link or a file, not a directory: not used as the lock's queue. Remove it, then run acquire again"
    )))
}

/// Writes a file that must not exist yet: never through a link that another user planted.
fn write_new(path: &str, text: &str) -> std::io::Result<()> {
    let mut file = fs::File::options()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(text.as_bytes())
}

/// The queue ticket of this acquire.
struct Place {
    path: String,
    name: String,
    ticket: Ticket,
}

impl Place {
    /// Queues this acquire: takes over a parked ticket with the same owner label, else appends a new one.
    fn enqueue(lock: &str, token: &str, owner: &str, park: i64) -> std::io::Result<Self> {
        let dir = queue_dir(lock);
        make_queue_dir(&dir)?;
        let label = clean_owner(owner);
        let mine = if label.is_empty() {
            None
        } else {
            read_queue(lock, true)?
                .into_iter()
                .find(|e| e.state == "parked" && e.ticket.owner == label)
        };
        let now = js::now_ms();
        let (name, since) = match mine {
            Some(e) => (e.name, e.ticket.since),
            None => (ticket_name(now, token), None),
        };
        let place = Place {
            path: js::join(&[&dir, &name]),
            name,
            ticket: Ticket {
                pid: Some(std::process::id().into()),
                owner: label,
                since: Some(since.unwrap_or_else(|| js::to_iso(now))),
                park,
                parked: false,
            },
        };
        place.write(false)?;
        Ok(place)
    }

    /// Writes the ticket through a rename; also refreshes its mtime (the heartbeat).
    fn write(&self, parked: bool) -> std::io::Result<()> {
        let dir = Path::new(&self.path)
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default();
        let tmp = js::join(&[&dir, &format!(".tmp-{}-{}", self.name, random_hex(8)?)]);
        let ticket = Ticket {
            parked,
            ..self.ticket.clone()
        };
        let done =
            write_new(&tmp, &format_ticket(&ticket)).and_then(|()| fs::rename(&tmp, &self.path));
        if done.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        done
    }

    /// Gave up or interrupted while queued: keeps the place for --park seconds.
    fn park(&self) {
        let _ = if self.ticket.park > 0 {
            self.write(true)
        } else {
            remove(&self.path)
        };
    }

    fn beat(&self) -> std::io::Result<()> {
        let touched = fs::File::options()
            .write(true)
            .open(&self.path)
            .and_then(|f| f.set_modified(SystemTime::now()));
        // Pruned meanwhile (e.g. the machine slept): put it back in its place.
        touched.or_else(|_| self.write(false))
    }
}

fn not_acquired(lock: &str, wait_sec: i64, place: &Place) -> Fail {
    let queue = read_queue(lock, false).unwrap_or_default();
    let at = match queue.iter().find(|e| e.name == place.name) {
        Some(me) => format!("queue position {} of {}", me.position, queue.len()),
        None => "not queued".to_owned(),
    };
    let kept = if place.ticket.park > 0 {
        format!(
            "kept for {}s: run acquire again with the same --owner to keep it",
            place.ticket.park
        )
    } else {
        "run acquire again".to_owned()
    };
    Fail::NotHeld(format!(
        "not acquired within {wait_sec}s: held by {}; {at}, {kept}",
        describe_owner(read_owner(lock).as_ref())
    ))
}

/// The queued `flock` of this acquire.
enum Holder {
    None,
    Running(Child),
    /// It could not be started.
    Failed,
}

impl Holder {
    fn kill(&self) {
        if let Holder::Running(child) = self {
            terminate_group(child.id());
        }
    }

    fn ended(&mut self) -> bool {
        match self {
            Holder::None => false,
            Holder::Running(child) => !matches!(child.try_wait(), Ok(None)),
            Holder::Failed => true,
        }
    }
}

fn acquire(args: &Args, lock: &str) -> Outcome {
    let wait_sec = int_arg(args, "wait", 0, MAX_WAIT_SEC)?.unwrap_or(DEFAULT_WAIT_SEC);
    let ttl_sec = int_arg(args, "ttl", 1, MAX_TTL_SEC)?.unwrap_or(DEFAULT_TTL_SEC);
    let park_sec = int_arg(args, "park", 0, MAX_PARK_SEC)?.unwrap_or(DEFAULT_PARK_SEC);
    let owner = args.get("owner").map_or_else(cwd_name, str::to_owned);
    let token = random_hex(6)?;
    let start = js::now_ms();

    let interrupted = Arc::new(AtomicBool::new(false));
    let flag = interrupted.clone();
    signals::watch(move |_| flag.store(true, Ordering::SeqCst))?;

    let place = Place::enqueue(lock, &token, &owner, park_sec)?;
    let mut holder = Holder::None;
    let mut wait = || -> Outcome<Owner> {
        let mut last_beat = js::now_ms();
        loop {
            if !matches!(holder, Holder::None)
                && let Some(o) = read_owner(lock).filter(|o| o.token == token)
            {
                return Ok(o);
            }
            // After the check above: a lock that is already ours has a releaser, the token.
            if interrupted.load(Ordering::SeqCst) {
                // The queued holder would take the lock later with nobody to release it.
                holder.kill();
                place.park();
                std::process::exit(130);
            }
            let now = js::now_ms();
            if matches!(holder, Holder::None) {
                let queue = read_queue(lock, true)?;
                let free = only_parked_ahead(&queue, &place.name) && is_free(lock);
                if may_try(&queue, &place.name, free) {
                    let left = (start + wait_sec * 1000 - now + 999)
                        .div_euclid(1000)
                        .max(0);
                    let me = std::process::id().to_string();
                    let mut flock = Command::new("flock");
                    flock.args(holder_args(lock, &token, left, ttl_sec, &owner, &me));
                    holder = match detach(&mut flock).spawn() {
                        Ok(child) => Holder::Running(child),
                        Err(_) => Holder::Failed,
                    };
                } else if now >= start + wait_sec * 1000 {
                    return Err(not_acquired(lock, wait_sec, &place));
                }
            } else if holder.ended() || now > start + (wait_sec + 5) * 1000 {
                holder.kill();
                return Err(not_acquired(lock, wait_sec, &place));
            }
            if now - last_beat >= 2000 {
                last_beat = now;
                place.beat()?;
            }
            sleep(200);
        }
    };
    let held = wait();
    match &held {
        Err(Fail::NotHeld(_)) => place.park(),
        _ => remove(&place.path)?,
    }
    let o = held?;
    Ok(json!({
        "held": true,
        "mode": "file",
        "lock": lock,
        "token": token,
        "pid": o.pid,
        "owner": o.owner,
        "since": o.since,
        "ttl": ttl_sec,
        "release": format!("node \"{}\" release --token {token} --lock \"{lock}\"", script_path()),
    }))
}

fn release(args: &Args, lock: &str) -> Outcome {
    let Some(token) = args.get("token") else {
        return usage("release needs --token");
    };
    let owner = read_owner(lock);
    let Some(o) = owner.as_ref().filter(|o| o.token == token) else {
        let now = if is_free(lock) {
            "free".to_owned()
        } else {
            format!("held by {}", describe_owner(owner.as_ref()))
        };
        return Err(Fail::NotHeld(format!(
            "not held by token {token} (already released, or the ttl ran out); now: {now}"
        )));
    };
    let written = format!("{}\n", js::to_iso(js::now_ms()));
    match write_new(&release_path(lock, token), &written) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {} // asked for already
        done => done?,
    }
    let deadline = js::now_ms() + 10_000;
    while js::now_ms() < deadline {
        if read_owner(lock).is_none_or(|now| now.token != token) {
            return Ok(json!({ "released": true, "mode": "file", "lock": lock, "token": token }));
        }
        sleep(200);
    }
    let pid = o.pid.map_or("null".to_owned(), |p| p.to_string());
    Err(Fail::Other(format!(
        "holder of token {token} did not exit within 10s (pid {pid})"
    )))
}

fn status(args: &Args, lock: &str) -> Outcome<(Value, String)> {
    let free = is_free(lock);
    let owner = if free { None } else { read_owner(lock) };
    let queue = read_queue(lock, false)?;
    let me = clean_owner(&args.get("owner").map_or_else(cwd_name, str::to_owned));
    let mine = queue.iter().find(|e| e.ticket.owner == me);
    let entries: Vec<Value> = queue
        .iter()
        .map(|e| {
            json!({
                "position": e.position,
                "owner": e.ticket.owner,
                "state": e.state,
                "pid": e.ticket.pid,
                "since": e.ticket.since,
            })
        })
        .collect();
    let result = json!({
        "mode": "file",
        "lock": lock,
        "free": free,
        "holder": owner.as_ref().map(Owner::to_json),
        "exists": Path::new(lock).exists(),
        "queue": entries,
        "you": {
            "holder": owner.as_ref().is_some_and(|o| o.owner == me),
            "position": mine.map(|e| e.position),
        },
    });
    let head = if free {
        format!("free {lock}")
    } else {
        let since = owner.as_ref().and_then(|o| o.since.as_deref());
        format!(
            "held {lock} by {}{}",
            describe_owner(owner.as_ref()),
            age_of(since)
        )
    };
    let text = status_text(&head, &describe_queue(&queue), &result);
    Ok((result, text))
}

// --- Lease mode ---

/// Set when any call through `call` got an answer in this run.
static BOARD_ANSWERED: AtomicBool = AtomicBool::new(false);

/// How long the first calls are retried.
fn retry_ms() -> i64 {
    let text = var("AWM_LOCK_RETRY_MS");
    let n = js_number(&text);
    if !text.is_empty() && n.is_finite() && n >= 0.0 {
        n.min(1e15) as i64
    } else {
        20_000
    }
}

/// Runs a REST call; network errors and 5xx are retried every 2 s until `until` (default: the retry window). Then a
/// `Fallback` when the board never answered in this run, else a `BoardTransient`.
fn call(until: Option<i64>, f: impl Fn() -> Result<Value, Error>) -> Outcome {
    let start = js::now_ms();
    let until = until.unwrap_or_else(|| start + retry_ms());
    loop {
        let e = match f() {
            Ok(r) => {
                BOARD_ANSWERED.store(true, Ordering::SeqCst);
                return Ok(r);
            }
            Err(e) => e,
        };
        if e.status().is_some_and(|s| s < 500) {
            BOARD_ANSWERED.store(true, Ordering::SeqCst);
            return Err(e.into());
        }
        let now = js::now_ms();
        if now + 2000 > until {
            let secs = (now - start + 500).div_euclid(1000);
            return Err(if BOARD_ANSWERED.load(Ordering::SeqCst) {
                Fail::BoardTransient(format!(
                    "AWM failing for {secs} s after it had answered ({e})"
                ))
            } else {
                Fail::Fallback(format!("AWM unreachable for {secs} s ({e})"))
            });
        }
        sleep(2000);
    }
}

fn leases_path(project_id: &str) -> String {
    format!(
        "/api/projects/{}/leases",
        js::encode_uri_component(project_id)
    )
}

/// `POST .../leases/<name>/<action>` as `agent`.
fn post(
    token: &LeaseToken,
    action: &str,
    agent: &str,
    body: Option<Value>,
    timeout_ms: i64,
) -> Result<Value, Error> {
    let path = format!(
        "{}/{}/{action}",
        leases_path(&token.project_id),
        js::encode_uri_component(&token.name)
    );
    let headers = agent_headers(agent, "")
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect();
    let request = Request {
        body,
        headers,
        timeout_ms: timeout_ms as u64,
    };
    api("POST", &path, request)
}

/// `v[key]` where the script would throw on a missing object: an answer that cannot be read is an error.
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a Value, Error> {
    if v.is_null() {
        return Err(Error::Other(format!(
            "Cannot read properties of null (reading '{key}')"
        )));
    }
    Ok(&v[key])
}

/// The leases of an answer to GET leases.
fn leases_of(answer: &Value) -> Result<Vec<Value>, Error> {
    match field(answer, "leases")? {
        Value::Array(leases) => Ok(leases.clone()),
        v if !js::truthy(v) => Ok(Vec::new()),
        _ => Err(Error::Other("leases is not a list".to_owned())),
    }
}

/// --agent, else env AWM_AGENT_ID, `''` when none.
fn agent_ref(args: &Args) -> String {
    let env = var("AWM_AGENT_ID");
    js::trim(args.get("agent").unwrap_or(&env)).to_owned()
}

fn lease_name(args: &Args) -> Outcome<&str> {
    let name = args.get("name").unwrap_or(DEFAULT_LEASE_NAME);
    if is_lease_name(name) {
        return Ok(name);
    }
    usage("--name must match ^[a-z0-9][a-z0-9._-]{0,63}$")
}

/// The project of an agent; an unknown agent (404) is a hard error.
fn project_of(agent: &str) -> Outcome<String> {
    let id = plain_agent_id(agent);
    let path = format!("/api/agents/{}", js::encode_uri_component(id));
    match call(None, || api("GET", &path, Request::default())) {
        Ok(a) if js::truthy(&a["projectId"]) => Ok(js::string(&a["projectId"])),
        Ok(_) => Err(Fail::Other(format!("agent {id} has no project"))),
        Err(Fail::Api(e)) if e.status() == Some(404) => {
            Err(Fail::Other(format!("unknown agent {id} ({e})")))
        }
        Err(e) => Err(e),
    }
}

/// GET leases; a 404 (a board without leases) is a `Fallback`.
fn list_leases(project_id: &str, until: Option<i64>) -> Outcome<Vec<Value>> {
    let path = leases_path(project_id);
    match call(until, || api("GET", &path, Request::default())) {
        Err(Fail::Api(e)) if e.status() == Some(404) => Err(Fail::Fallback(
            "this board has no project leases (HTTP 404)".to_owned(),
        )),
        answer => Ok(leases_of(&answer?)?),
    }
}

// How a waiting acquire ends: by itself or by a signal, whichever comes first.
const WAITING: u8 = 0;
const FINISHED: u8 = 1;
const ABORTED: u8 = 2;

fn end_as(state: &AtomicU8, how: u8) -> bool {
    state
        .compare_exchange(WAITING, how, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

fn lease_acquire(args: &Args, agent: &str) -> Outcome {
    let name = lease_name(args)?;
    let wait_sec = int_arg(args, "wait", 0, MAX_WAIT_SEC)?.unwrap_or(DEFAULT_WAIT_SEC);
    let ttl_sec = clamp_lease_ttl(int_arg(args, "ttl", 1, 100_000)?.unwrap_or(DEFAULT_TTL_SEC));
    let deadline = js::now_ms() + wait_sec * 1000;
    let still_failing = |e: Fail| match e {
        Fail::BoardTransient(m) => Fail::NotHeld(format!(
            "{m}; not acquired within {wait_sec}s, run acquire again (a queue place is kept ~3 min)"
        )),
        e => e,
    };
    let token = LeaseToken {
        project_id: project_of(agent)?,
        agent_id: plain_agent_id(agent).to_owned(),
        name: name.to_owned(),
    };
    // An old board answers 404 here: Fallback, before anything is queued.
    list_leases(&token.project_id, Some(deadline)).map_err(still_failing)?;
    let note = js::slice(&args.get("owner").map_or_else(cwd_name, str::to_owned), 500);

    // The park record of a waiting acquire; it must be reachable from the signal thread.
    let parked: Arc<std::sync::Mutex<Option<Park>>> = Arc::default();
    let record_of = |parked: &std::sync::Mutex<Option<Park>>| {
        parked
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    };
    let state = Arc::new(AtomicU8::new(WAITING));
    {
        let (parked, state) = (parked.clone(), state.clone());
        let (token, agent) = (token.clone(), agent.to_owned());
        signals::watch(move |_| {
            if !end_as(&state, ABORTED) {
                return;
            }
            let record = record_of(&parked);
            let unpark = std::thread::spawn(move || record.map(|r| r.end()));
            let _ = post(&token, "release", &agent, None, 5000);
            let _ = unpark.join();
            std::process::exit(130);
        })?;
    }

    let wait = || -> Outcome {
        loop {
            let left = (deadline - js::now_ms() + 999).div_euclid(1000).max(0);
            let timeout_sec = left.min(LEASE_POLL_MAX_SEC);
            let mut body = json!({
                "wait": timeout_sec > 0,
                "timeoutSec": timeout_sec,
                "ttlSeconds": ttl_sec,
                "note": note,
            });
            if let Some(task) = args.get("task") {
                body["taskId"] = task.into();
            }
            let t0 = js::now_ms();
            // Keeps the place on a failure: the server holds it ~180 s, and the next acquire re-POSTs.
            let r = call(Some(deadline), || {
                let body = Some(body.clone());
                post(&token, "acquire", agent, body, (timeout_sec + 15) * 1000)
            })
            .map_err(still_failing)?;
            let lease = field(&r, "state")?;
            if js::truthy(field(&r, "acquired")?) {
                return Ok(field(lease, "holder")?.clone());
            }
            if js::now_ms() >= deadline {
                field(lease, "name")?;
                return Err(Fail::NotHeld(describe_lease_busy(
                    lease,
                    &r["position"],
                    wait_sec,
                )));
            }
            // Inside awm-wait, that wait's record stays.
            if record_of(&parked).is_none() && live_wait(agent).is_none() {
                let record = park(
                    "awm-lock",
                    ParkRecord {
                        agent: agent.to_owned(),
                        mapping: find_agent(agent),
                        task: args.get("task").map(str::to_owned),
                        kind: "lease".to_owned(),
                        target: format!("lease {name}"),
                        deadline,
                        ..ParkRecord::default()
                    },
                );
                *parked
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(record);
            }
            if js::now_ms() - t0 < 500 {
                sleep(1000);
            }
        }
    };
    let result = wait();
    // Gave up while queued on something else than the time: do not keep the lease or the place.
    if !matches!(result, Ok(_) | Err(Fail::NotHeld(_))) {
        let _ = post(&token, "release", agent, None, 5000);
    }
    if let Some(record) = record_of(&parked) {
        record.end();
    }
    if !end_as(&state, FINISHED) {
        // The signal thread is giving the lease back and ends the process: never report it as held.
        loop {
            sleep(1000);
        }
    }
    let holder = result?;
    let (ttl, expires) = if js::truthy(&holder) {
        (
            holder.get("ttlSeconds").cloned(),
            holder.get("expiresAt").cloned(),
        )
    } else {
        (Some(ttl_sec.into()), Some(Value::Null))
    };
    let mut out = json!({
        "held": true,
        "mode": "lease",
        "name": name,
        "projectId": token.project_id,
        "agentId": token.agent_id,
        "token": token.to_string(),
    });
    set(&mut out, "ttl", ttl);
    set(&mut out, "expiresAt", expires);
    let release = format!("node \"{}\" release --token {token}", script_path());
    set(&mut out, "release", Some(release.into()));
    Ok(out)
}

/// Sets a property of an answer; `None` = undefined, left out.
fn set(out: &mut Value, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        out[key] = value;
    }
}

/// The token's text and, for a lease token, its parts.
fn token_of<'a>(args: &'a Args, cmd: &str) -> Outcome<(&'a str, Option<LeaseToken>)> {
    match args.get("token") {
        Some(text) => Ok((text, parse_lease_token(text))),
        None => usage(format!("{cmd} needs --token")),
    }
}

/// Who to act as for a lease token: --agent / AWM_AGENT_ID when it is the token's agent (it may carry the secret),
/// else the token's id.
fn agent_for_token(args: &Args, token: &LeaseToken) -> String {
    let env = var("AWM_AGENT_ID");
    [args.get("agent"), Some(env.as_str())]
        .into_iter()
        .flatten()
        .map(js::trim)
        .find(|a| plain_agent_id(a) == token.agent_id)
        .unwrap_or(&token.agent_id)
        .to_owned()
}

/// `{<done>: true, mode, name, projectId, agentId, token}`.
fn lease_answer(done: &str, token: &LeaseToken, text: &str) -> Value {
    json!({
        done: true,
        "mode": "lease",
        "name": token.name,
        "projectId": token.project_id,
        "agentId": token.agent_id,
        "token": text,
    })
}

fn lease_release(args: &Args, text: &str, token: &LeaseToken) -> Outcome {
    let agent = agent_for_token(args, token);
    let r = post(token, "release", &agent, None, 15_000)?;
    if js::truthy(&r["released"]) {
        return Ok(lease_answer("released", token, text));
    }
    let holder = &r["state"]["holder"];
    let now = if js::truthy(holder) {
        format!("held by {}", describe_lease_holder(holder))
    } else {
        "free".to_owned()
    };
    Err(Fail::NotHeld(format!(
        "lease {} not held by token {text} (already released or expired); now: {now}",
        token.name
    )))
}

fn lost(token: &LeaseToken, text: &str, e: Fail) -> Fail {
    match e {
        Fail::Api(e) if e.status() == Some(409) => Fail::NotHeld(format!(
            "lease {} not held by token {text} (released or expired): {e}",
            token.name
        )),
        e => e,
    }
}

fn lease_renew(args: &Args, text: &str, token: &LeaseToken) -> Outcome {
    let mut body = Map::new();
    if let Some(ttl) = int_arg(args, "ttl", 1, 100_000)? {
        body.insert("ttlSeconds".to_owned(), clamp_lease_ttl(ttl).into());
    }
    let agent = agent_for_token(args, token);
    let r = post(token, "renew", &agent, Some(Value::Object(body)), 15_000)
        .map_err(|e| lost(token, text, e.into()))?;
    let holder = field(field(&r, "state")?, "holder")?;
    let mut out = lease_answer("renewed", token, text);
    let held = js::truthy(holder);
    let of = |key| {
        if held {
            holder.get(key).cloned()
        } else {
            Some(Value::Null)
        }
    };
    set(&mut out, "ttl", of("ttlSeconds"));
    set(&mut out, "expiresAt", of("expiresAt"));
    Ok(out)
}

fn lease_status(args: &Args, agent: &str) -> Outcome<(Value, String)> {
    let name = lease_name(args)?;
    let project_id = project_of(agent)?;
    let leases = list_leases(&project_id, None)?;
    let none = Value::Null;
    let state = leases.iter().find(|l| l["name"] == name).unwrap_or(&none);
    let id = plain_agent_id(agent);
    let holder = &state["holder"];
    let waiters = state["queue"].as_array().cloned().unwrap_or_default();
    let mine = waiters.iter().find(|w| w["agentId"] == id);
    let free = !js::truthy(holder);
    let queue = Value::Array(waiters.clone());
    let result = json!({
        "you": {
            "holder": holder["agentId"] == id,
            "position": mine.map(|w| w["position"].clone()),
        },
        "mode": "lease",
        "name": name,
        "projectId": project_id,
        "free": free,
        "holder": holder,
        "queue": queue,
    });
    let head = if free {
        format!("free lease {name}")
    } else {
        format!(
            "held lease {name} by {}{}",
            describe_lease_holder(holder),
            age_of(holder["acquiredAt"].as_str())
        )
    };
    let text = status_text(&head, &describe_lease_queue(&queue), &result);
    Ok((result, text))
}

// --- hold: the lease follows a host process ---

const HOLD_TTL_SEC: i64 = 180;

fn hold_ms() -> i64 {
    let n = js_number(&var("AWM_LOCK_HOLD_MS"));
    if n.is_nan() || n == 0.0 {
        60_000
    } else {
        n.min(1e15) as i64
    }
}

/// One process-bound renewal of the acquisition `acquired_at` (409 when it ended).
fn renew_bound(token: &LeaseToken, agent: &str, acquired_at: &Value) -> Result<Value, Error> {
    let body = json!({
        "ttlSeconds": HOLD_TTL_SEC,
        "processBound": true,
        "acquiredAt": acquired_at,
    });
    let r = post(token, "renew", agent, Some(body), 15_000)?;
    let holder = field(field(&r, "state")?, "holder")?;
    // A board older than `acquiredAt` renews whatever acquisition it finds.
    if field(holder, "acquiredAt")? != acquired_at {
        return Err(Error::Api {
            status: 409,
            message: "the lease was acquired again since".to_owned(),
            retry_after: None,
        });
    }
    Ok(holder.clone())
}

/// The lease's holder when it is the token's agent.
fn holder_of<'a>(leases: &'a [Value], token: &LeaseToken) -> Option<&'a Value> {
    let lease = leases.iter().find(|l| l["name"] == *token.name)?;
    Some(&lease["holder"]).filter(|h| h["agentId"] == *token.agent_id)
}

/// The renewer has no terminal: its failures go to this file (one older file is kept above 64 KB).
fn renewer_log() -> String {
    js::join(&[&awm_home(), "lock-renewer.log"])
}

fn log_renewer(token: &LeaseToken, pid: i64, msg: &str) {
    let file = renewer_log();
    let line = collapse(&format!(
        "lease {} (project {}, agent {}, pid {pid}): {msg}",
        token.name, token.project_id, token.agent_id
    ));
    let write = || -> std::io::Result<()> {
        fs::create_dir_all(awm_home())?;
        if fs::metadata(&file).is_ok_and(|m| m.len() > 65_536) {
            fs::rename(&file, format!("{file}.1"))?;
        }
        let mut options = fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let text = format!("{} {line}\n", js::to_iso(js::now_ms()));
        options.open(&file)?.write_all(text.as_bytes())
    };
    let _ = write();
}

// shortcut: the pid may be reused by another process, and a second `hold` on the same acquisition does not stop the
// first (the first pid to exit releases). Track pid start time / one renewer per lease if that ever bites.
/// The detached renewer of the acquisition `acquired_at`; a later one under the same token is left alone. It ends on
/// 409 / 404 (the lease is lost); every other failure is retried with backoff and logged, after the pid exited only
/// until the ttl has ended the lease anyway.
fn renew_loop(token: &LeaseToken, agent: &str, pid: i64, acquired_at: &str) {
    let acquired_at = Value::from(acquired_at);
    let interval = hold_ms();
    let mut renewed_at = js::now_ms();
    let mut next = renewed_at + interval;
    let mut failures = 0;
    loop {
        sleep(interval.min(1000));
        let gone = !pid_alive(pid);
        let start = js::now_ms();
        if start < next && (!gone || failures > 0) {
            continue;
        }
        let done = if gone {
            give_back(token, agent, &acquired_at)
        } else {
            renew_bound(token, agent, &acquired_at).map(|_| ())
        };
        let Err(e) = done else {
            if gone {
                return;
            }
            if failures > 0 {
                log_renewer(
                    token,
                    pid,
                    &format!("renewed again after {failures} failed call(s)"),
                );
            }
            renewed_at = start;
            next = js::now_ms() + interval;
            failures = 0;
            continue;
        };
        if matches!(e.status(), Some(409 | 404)) {
            if !gone {
                log_renewer(
                    token,
                    pid,
                    &format!("lease lost while the process runs, renewer ends: {e}"),
                );
            }
            return;
        }
        failures += 1;
        let now = js::now_ms();
        let left = renewed_at + HOLD_TTL_SEC * 1000 - now;
        if gone && left <= 0 {
            log_renewer(
                token,
                pid,
                &format!("release failed until the ttl ended the lease, renewer ends: {e}"),
            );
            return;
        }
        let retry_after = match &e {
            Error::Api { retry_after, .. } => retry_after.as_deref(),
            Error::Other(_) => None,
        };
        let wait = renew_retry_ms(failures, retry_after, left as f64, now);
        next = now + wait.ceil() as i64;
        let what = if gone { "release" } else { "renewal" };
        log_renewer(
            token,
            pid,
            &format!(
                "{what} failed ({failures} in a row), retry in {}s: {e}",
                (wait / 1000.0).ceil()
            ),
        );
    }
}

/// Releases the acquisition `acquired_at` if it is still the current one.
fn give_back(token: &LeaseToken, agent: &str, acquired_at: &Value) -> Result<(), Error> {
    let request = Request {
        timeout_ms: 15_000,
        ..Request::default()
    };
    // Read first: a board older than `acquiredAt` would release a later acquisition.
    let leases = leases_of(&api("GET", &leases_path(&token.project_id), request)?)?;
    if holder_of(&leases, token).is_some_and(|h| h["acquiredAt"] == *acquired_at) {
        let body = json!({ "acquiredAt": acquired_at });
        post(token, "release", agent, Some(body), 15_000)?;
    }
    Ok(())
}

/// `None` when this process was the renewer and it ended.
fn lease_hold(args: &Args) -> Outcome<Option<Value>> {
    let (text, token) = token_of(args, "hold")?;
    let Some(token) = token else {
        return usage(
            "hold needs a lease token; a file lock (--local) cannot follow a pid: run the command under `flock <lock> <cmd>`",
        );
    };
    let Some(pid) = int_arg(args, "pid", 1, i32::MAX.into())? else {
        return usage("hold needs --pid");
    };
    let agent = agent_for_token(args, &token);
    if let Some(acquired_at) = args.get("renewer") {
        renew_loop(&token, &agent, pid, acquired_at);
        return Ok(None);
    }
    if !pid_alive(pid) {
        return usage(format!("--pid {pid}: no such process"));
    }
    let leases = list_leases(&token.project_id, None)?;
    let Some(holder) = holder_of(&leases, &token) else {
        return Err(Fail::NotHeld(format!(
            "lease {} not held by token {text} (released or expired)",
            token.name
        )));
    };
    let acquired_at = &holder["acquiredAt"];
    call(None, || renew_bound(&token, &agent, acquired_at)).map_err(|e| lost(&token, text, e))?;
    let mut renewer = Command::new(std::env::current_exe()?);
    renewer
        .args(["awm-lock", "hold", "--token", text, "--pid"])
        .args([&pid.to_string(), "--renewer", &js::string(acquired_at)])
        // The agent reference may carry its secret: env, not argv.
        .env("AWM_AGENT_ID", &agent);
    let child = detach(&mut renewer).spawn()?;
    Ok(Some(json!({
        "holding": true,
        "mode": "lease",
        "name": token.name,
        "token": text,
        "pid": pid,
        "renewerPid": child.id(),
        "log": renewer_log(),
    })))
}

// --- Output ---

/// The `age=` suffix of a held status line.
fn age_of(since: Option<&str>) -> String {
    let age = format_age(since.unwrap_or_default(), js::now_ms());
    if age.is_empty() {
        age
    } else {
        format!(" age={age}")
    }
}

/// The status: `head`, the queue when there is one, and the caller's own place.
fn status_text(head: &str, queue: &str, r: &Value) -> String {
    let count = r["queue"].as_array().map_or(0, Vec::len);
    let queue = if count > 0 {
        format!("\nqueue ({count}): {queue}")
    } else {
        String::new()
    };
    let you = if r["you"]["holder"] == true {
        "holder".to_owned()
    } else if js::truthy(&r["you"]["position"]) {
        let position = js::string(&r["you"]["position"]);
        format!("queue position {position} of {count}")
    } else {
        "not queued".to_owned()
    };
    format!("{head}{queue}\nyou: {you}")
}

fn need_text(r: &Need) -> String {
    if r.needed {
        format!("lease needed: {}", r.reasons.join("\n  "))
    } else {
        format!(
            "no lease needed: nothing since {} takes a reserved number; merge without the lease",
            r.base.as_deref().unwrap_or("null")
        )
    }
}

/// The text of every answer but `need` and `status`.
fn render(cmd: &str, r: &Value) -> String {
    let t = |key: &str| template(r.get(key));
    match (cmd, r["mode"] == "lease") {
        ("acquire", true) => format!(
            "held lease {} token={} ttl={}s expires={}\nrelease: {}",
            t("name"),
            t("token"),
            t("ttl"),
            t("expiresAt"),
            t("release")
        ),
        ("acquire", false) => format!(
            "held {} token={} pid={} ttl={}s\nrelease: {}",
            t("lock"),
            t("token"),
            t("pid"),
            t("ttl"),
            t("release")
        ),
        ("renew", _) => format!(
            "renewed lease {} token={} ttl={}s expires={}",
            t("name"),
            t("token"),
            t("ttl"),
            t("expiresAt")
        ),
        ("hold", _) => format!(
            "holding lease {} while pid {} runs (renewer pid {}); released when it exits; renewal failures: {}",
            t("name"),
            t("pid"),
            t("renewerPid"),
            t("log")
        ),
        (_, true) => format!("released lease {} (token {})", t("name"), t("token")),
        (_, false) => format!("released {} (token {})", t("lock"), t("token")),
    }
}

fn warn(msg: &str) {
    err(&format!("awm-lock: {msg}\n"));
}

/// The text for stdout and the exit code.
fn main(argv: &[String]) -> Outcome<(String, u8)> {
    let args = parse_args(
        argv,
        &[
            "lock", "owner", "wait", "ttl", "park", "token", "agent", "name", "task", "pid",
            "renewer", "base",
        ],
        &["json", "local", "if-needed"],
    )?;
    let cmd = args.positional.first().map_or("", String::as_str);
    let known = ["acquire", "release", "renew", "hold", "status", "need"].contains(&cmd);
    if !known || args.positional.len() > 1 {
        return usage(if cmd.is_empty() {
            "missing command".to_owned()
        } else {
            format!("unknown command {}", args.positional.join(" "))
        });
    }
    let lock = args.get("lock").unwrap_or(DEFAULT_LOCK);
    lease_name(&args)?;
    let json = args.has("json");

    if cmd == "need" || (cmd == "acquire" && args.has("if-needed")) {
        let cwd = std::env::current_dir()?.to_string_lossy().into_owned();
        match lease_need(&cwd, args.get("base")) {
            Ok(r) if cmd == "need" || !r.needed => {
                let text = if json {
                    js::stringify(&r.to_json())
                } else {
                    need_text(&r)
                };
                return Ok((text, if r.needed { 10 } else { 0 }));
            }
            Ok(_) => {}
            Err(e) if cmd == "need" => {
                return Err(Fail::Other(format!(
                    "cannot tell (treat as lease needed): {e}"
                )));
            }
            Err(e) => warn(&format!(
                "cannot tell whether the lease is needed, taking it: {e}"
            )),
        }
    }

    // An answer and its text, or `None` where the file lock has to do it.
    let texted = |r: Value| {
        let text = render(cmd, &r);
        (r, text)
    };
    let answer = match cmd {
        "hold" => match lease_hold(&args)? {
            Some(r) => Some(texted(r)),
            None => return Ok((String::new(), 0)), // the renewer ended
        },
        "release" | "renew" => match token_of(&args, cmd)? {
            (text, Some(token)) if cmd == "release" => {
                Some(texted(lease_release(&args, text, &token)?))
            }
            (text, Some(token)) => Some(texted(lease_renew(&args, text, &token)?)),
            _ if cmd == "renew" => {
                return usage("file locks are not renewable; they end after --ttl");
            }
            _ => None,
        },
        _ => {
            let agent = agent_ref(&args);
            let why = if args.has("local") {
                "forced by --local"
            } else if agent.is_empty() {
                "no agent (--agent / AWM_AGENT_ID)"
            } else {
                ""
            };
            let leased = if !why.is_empty() {
                warn(&format!("{why}; using the local file lock {lock}"));
                None
            } else if cmd == "acquire" {
                Some(lease_acquire(&args, &agent).map(texted))
            } else {
                Some(lease_status(&args, &agent))
            };
            match leased {
                Some(Err(Fail::Fallback(e))) => {
                    warn(&format!("{e}; falling back to the local file lock {lock}"));
                    None
                }
                Some(answer) => Some(answer?),
                None => None,
            }
        }
    };
    let (r, text) = match answer {
        Some(answer) => answer,
        None => {
            require_flock()?;
            match cmd {
                "acquire" => texted(acquire(&args, lock)?),
                "release" => texted(release(&args, lock)?),
                _ => status(&args, lock)?,
            }
        }
    };
    Ok((if json { js::stringify(&r) } else { text }, 0))
}

pub fn run() -> ExitCode {
    match main(&argv()) {
        Ok((text, code)) => {
            out(&format!("{text}\n"));
            ExitCode::from(code)
        }
        Err(e) => {
            warn(&e.to_string());
            match e {
                Fail::Usage(_) => {
                    err(&format!("{USAGE}\n"));
                    ExitCode::from(1)
                }
                Fail::NotHeld(_) => ExitCode::from(3),
                _ => ExitCode::from(2),
            }
        }
    }
}
