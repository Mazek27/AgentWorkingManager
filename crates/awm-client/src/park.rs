//! What a waiting command leaves on the board and on disk (`plugin/scripts/lib/park.mjs`): the park record, the
//! heartbeat and the one-wait-per-agent marker, for awm-wait and awm-lock. Nothing here fails: without a board the wait
//! goes on.

use std::fs;
use std::io::{ErrorKind, Write};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::thread::JoinHandle;

use regex_lite::{Captures, Regex};
use serde_json::{Map, Value};

use crate::api::{Error, Request, api};
use crate::cli::err;
use crate::env::{auth_token, read_text, safe_name, state_dir, var};
use crate::js;
use crate::lock::js_number;
use crate::proc::pid_alive;
use crate::secrets::{agent_headers, agent_secret_for, plain_agent_id, secret_of_credential};
use crate::state::{mkdir, read_json, read_names};

const TARGET_MAX: usize = 500;
const RESUME_MAX: usize = 2000;

/// Where the plugin's state knows an agent.
#[derive(Debug, Clone, Default)]
pub struct Mapping {
    pub session_id: Option<String>,
    pub harness_agent_id: Option<String>,
    /// As in the state file, `Null` when absent.
    pub task_id: Value,
    pub subtask_id: Value,
    /// Every secret known for the agent.
    pub secrets: Vec<String>,
}

impl Mapping {
    fn session(&self) -> &str {
        self.session_id.as_deref().unwrap_or_default()
    }
}

/// Looks the agent up in every session. A subagent's mapping wins over its credential file (which outlives it), that
/// over the main session; newest first within each.
pub fn find_agent(agent: &str) -> Mapping {
    let plain = plain_agent_id(agent);
    let mut secrets: Vec<String> = Vec::new();
    let mut found: Vec<(u8, f64, Mapping)> = Vec::new();
    let mut look = |file: &str, rank: u8, data: &dyn Fn(&Value) -> Mapping| {
        let entry = read_json(file).unwrap_or_default();
        if entry["agentId"] != *plain {
            return;
        }
        let secret = js::string(&entry["agentSecret"]);
        if js::truthy(&entry["agentSecret"]) && !secrets.contains(&secret) {
            secrets.push(secret);
        }
        let mtime = js::mtime_ms(file).unwrap_or_default();
        found.push((rank, mtime, data(&entry)));
    };
    for name in read_names(&state_dir()).unwrap_or_default() {
        let path = js::join(&[&state_dir(), &name]);
        let Some((session, kind)) = name.rsplit_once('.').filter(|(s, _)| !s.is_empty()) else {
            continue;
        };
        let of_session = || Mapping {
            session_id: Some(session.to_owned()),
            ..Mapping::default()
        };
        match kind {
            "json" => look(&path, 1, &|_| of_session()),
            "subagents" | "creds" => {
                for file in read_names(&path).unwrap_or_default() {
                    let Some(id) = file
                        .strip_suffix(".json")
                        .filter(|_| !file.ends_with(".step.json"))
                    else {
                        continue;
                    };
                    let data = |entry: &Value| {
                        let step = if kind == "creds" {
                            let step = js::join(&[&path, &format!("{id}.step.json")]);
                            read_json(&step).unwrap_or_default()
                        } else {
                            entry.clone()
                        };
                        Mapping {
                            harness_agent_id: Some(id.to_owned()),
                            task_id: step["taskId"].clone(),
                            subtask_id: step["subtaskId"].clone(),
                            ..of_session()
                        }
                    };
                    let rank = if kind == "subagents" { 3 } else { 2 };
                    look(&js::join(&[&path, &file]), rank, &data);
                }
            }
            _ => {}
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.total_cmp(&a.1)));
    let best = found.into_iter().next().map(|(_, _, m)| m);
    Mapping {
        secrets,
        ..best.unwrap_or_default()
    }
}

// Text that only looks like a secret, in a --label, --resume or answer. The patterns are those of park.mjs without
// lookaround, which regex-lite does not have; each stays equivalent:
// - `(?<![\w-])` before a name takes the character before it instead, so the match starts at group 1;
// - `(?=[\w-]*(?:token|...))[\w-]+` is a run of name characters with one of the words in it;
// - `(?!--)` before a value is spelled out in `UNDASHED`: nothing follows a value in a pattern, so a lone `-` may take
//   the space after it, and the match then ends at the group `dash`.
// shortcut: a text of nothing but `--key = ` takes seconds at this length (each match reads the rest of it); match by
// hand if a real text is ever slow.
const PATTERN_MAX: usize = 20_000;

struct Pattern {
    re: Regex,
    /// The character before the match belongs to the pattern.
    looks_back: bool,
    /// The groups kept, and what follows them.
    keep: &'static [usize],
    to: &'static str,
}

static PATTERNS: LazyLock<Vec<Pattern>> = LazyLock::new(|| {
    // JavaScript's `\s`, inside a class.
    const S: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    const START: &str = r"(?:^|[^\w-])";
    const NAME: &str = r"[\w-]*(?:token|password|secret|key|auth)[\w-]*";
    // Quoted parts may span lines; an unterminated one runs to the end of the text.
    const DOUBLE: &str = r#"(?:\\(?s:.)|[^"\\])*"#;
    const SINGLE: &str = r"(?:\\(?s:.)|[^'\\])*";
    let quoted = format!(r#""{DOUBLE}"?|'{SINGLE}'?"#);
    let part = format!(r#"(?:{quoted}|[^{S}"'])"#);
    let undashed_part = format!(r#"(?:{quoted}|[^{S}"'-])"#);
    let value = format!("{part}+");
    let undashed =
        format!(r"(?:{undashed_part}{part}*|-{undashed_part}{part}*|(?P<dash>-)(?:[{S}]|$))");
    // The closing quote of a quoted name, also an escaped one (`\"token\":`).
    let close = r#"(?:\\*["'])?"#;
    // `=`, `:`, `:=`, `=>`, `==`, with or without spaces
    let mark = "[:=][:=>]*";
    let sep = format!("[{S}]*{mark}[{S}]*");
    // The same after `--name` / `bearer`, or plain space; the mark comes first, so it is never taken for the value.
    let sep_or_space = format!("(?:{sep}|[{S}]+)");
    // Further `name:` / `name =` before the value (`auth: password: x`) are masked with it; a quoted name must close,
    // so the chain never eats the quote that opens a value.
    let chain =
        format!(r#"(?:[{{\[(]*(?:"[\w-]+"|'[\w-]+'|[\w-]+)(?:[{S}]+{mark}[{S}]*|{mark}[{S}]+))*"#);
    let pattern = |looks_back, keep, src: String| Pattern {
        re: Regex::new(&format!("(?i){src}")).expect("a valid pattern"),
        looks_back,
        keep,
        to: "***",
    };
    vec![
        // First: `key: -----BEGIN` would otherwise lose only the marker.
        Pattern {
            re: Regex::new(r"-----BEGIN (?s:.)*?(?:-----END [^-]*-----|$)")
                .expect("a valid pattern"),
            looks_back: false,
            keep: &[],
            to: "***",
        },
        // The whole header value, whatever the scheme: up to its closing quote, else up to the end of the line.
        pattern(
            false,
            &[1, 2, 3],
            format!(r#"\b(authorization{close}{sep})(?:("){DOUBLE}|('){SINGLE}|[^\r\n]+)"#),
        ),
        // Before --name value, which would take `Bearer` for its value in `--token Bearer x`.
        pattern(
            false,
            &[1],
            format!(r"\b(bearer{sep_or_space}){chain}{undashed}"),
        ),
        Pattern {
            to: "***@",
            ..pattern(false, &[1], format!(r#"(://)[^{S}/'"]+@"#))
        },
        // --name value; before name: value, which would take `--name` for its value in `key: --token x`.
        pattern(
            true,
            &[1],
            format!("{START}(--{NAME}{close}{sep_or_space}){chain}{undashed}"),
        ),
        // name=value, name: value, "name": "value"
        pattern(
            true,
            &[1],
            format!("{START}({NAME}{close}{sep}){chain}{value}"),
        ),
    ]
});

impl Pattern {
    fn mask(&self, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut done = 0;
        while let Some(m) = self.next(text, done) {
            let whole = m.get(0).expect("group 0");
            let start = match m.get(1) {
                Some(name) if self.looks_back => name.start(),
                _ => whole.start(),
            };
            out.push_str(&text[done..start]);
            for &group in self.keep {
                out.push_str(m.get(group).map_or("", |g| g.as_str()));
            }
            out.push_str(self.to);
            done = m.name("dash").map_or(whole.end(), |d| d.end());
        }
        out.push_str(&text[done..]);
        out
    }

    /// The first match from `done` on.
    fn next<'t>(&self, text: &'t str, done: usize) -> Option<Captures<'t>> {
        let before = text[..done].chars().next_back().map_or(0, char::len_utf8);
        let from = if self.looks_back { done - before } else { done };
        self.re.captures_at(text, from)
    }
}

/// Blanks the known secrets of an agent, the API token and secret-looking values in a text.
#[derive(Debug, Clone)]
pub struct Redactor(Vec<String>);

impl Redactor {
    pub fn new(agent: &str, mapping: &Mapping) -> Self {
        let more = [
            secret_of_credential(agent).to_owned(),
            agent_secret_for(agent, mapping.session()),
            js::trim(&var("AWM_AGENT_SECRET")).to_owned(),
            auth_token(),
        ];
        let mut secrets: Vec<String> = Vec::new();
        for secret in mapping.secrets.iter().cloned().chain(more) {
            if !secret.is_empty() && !secrets.contains(&secret) {
                secrets.push(secret);
            }
        }
        Redactor(secrets)
    }

    pub fn redact(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for secret in &self.0 {
            out = out.replace(secret, "***");
        }
        let out = js::slice(&out, PATTERN_MAX);
        PATTERNS.iter().fold(out, |text, p| p.mask(&text))
    }
}

/// `text.replace(/\s+/g, ' ')`.
pub fn collapse(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        let space = js::is_space(c);
        if !space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space;
    }
    out
}

fn agent_api(
    agent: &str,
    session: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, Error> {
    let id = js::encode_uri_component(plain_agent_id(agent));
    let request = Request {
        body,
        headers: headers_of(agent, session),
        ..Request::default()
    };
    api(method, &format!("/api/agents/{id}{path}"), request)
}

fn headers_of(agent: &str, session: &str) -> Vec<(String, String)> {
    agent_headers(agent, session)
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect()
}

/// What a park record says.
#[derive(Debug, Clone, Default)]
pub struct ParkRecord {
    /// The credential; `''` = no agent, no record.
    pub agent: String,
    pub mapping: Mapping,
    /// `--task` / `--subtask`; else the mapping's.
    pub task: Option<String>,
    pub subtask: Option<String>,
    pub kind: String,
    pub target: String,
    pub resume: Option<String>,
    /// `Date.now()` milliseconds.
    pub deadline: i64,
}

struct Written {
    agent: String,
    session: String,
    /// Ends with whether the record was written; taken by the first `end`.
    put: Mutex<Option<JoinHandle<bool>>>,
}

/// A park record this process may have written. Clones share it.
#[derive(Clone)]
pub struct Park(Option<Arc<Written>>);

impl Park {
    /// Removes the record if this process wrote it: once, and a second caller waits for the first.
    pub fn end(&self) {
        let Some(w) = &self.0 else { return };
        let mut put = w.put.lock().unwrap_or_else(PoisonError::into_inner);
        if put.take().is_some_and(|t| t.join().unwrap_or(false)) {
            // On failure the record runs out at its deadline.
            let _ = agent_api(&w.agent, &w.session, "DELETE", "/park", None);
        }
    }
}

/// Writes the park record in the background when there is an agent and a task.
pub fn park(tag: &'static str, record: ParkRecord) -> Park {
    let given = record.task.clone().filter(|t| !t.is_empty());
    let task = given.map_or_else(|| record.mapping.task_id.clone(), Value::from);
    if record.agent.is_empty() || !js::truthy(&task) {
        return Park(None);
    }
    let (agent, session) = (record.agent.clone(), record.mapping.session().to_owned());
    let put = std::thread::spawn(move || {
        let redactor = Redactor::new(&record.agent, &record.mapping);
        let Err(e) = put(&record, &task, &redactor) else {
            return true;
        };
        let why = js::slice(&collapse(&redactor.redact(&e.to_string())), 200);
        err(&format!("{tag}: no park record ({why})\n"));
        false
    });
    Park(Some(Arc::new(Written {
        agent,
        session,
        put: Mutex::new(Some(put)),
    })))
}

fn put(record: &ParkRecord, task: &Value, redactor: &Redactor) -> Result<(), Error> {
    let mapping = &record.mapping;
    // Redact before clipping: a cut secret would no longer match.
    let line = js::flat(&redactor.redact(&record.target));
    // The mapping's subtask belongs to the mapping's task only, which --task may name by its key (AWM-12).
    let given = record.subtask.clone().filter(|s| !s.is_empty());
    let mut subtask = match given {
        Some(id) => Value::from(id),
        None if *task == mapping.task_id => mapping.subtask_id.clone(),
        None => Value::Null,
    };
    if !js::truthy(&subtask) && js::truthy(&mapping.subtask_id) {
        let request = Request {
            headers: headers_of(&record.agent, mapping.session()),
            ..Request::default()
        };
        let id = js::encode_uri_component(&js::string(task));
        let found = api("GET", &format!("/api/tasks/{id}"), request).unwrap_or_default();
        if found["id"] == mapping.task_id {
            subtask = mapping.subtask_id.clone();
        }
    }
    let has_subtask = js::truthy(&subtask);
    let resume = record.resume.clone().filter(|r| !r.is_empty());
    let resume = resume.unwrap_or_else(|| {
        let of_subtask = if has_subtask {
            format!(", subtask {}", js::string(&subtask))
        } else {
            String::new()
        };
        format!(
            "The wait for {line} has ended. Read the output of the waiting command for its outcome, then continue task {}{of_subtask}.",
            js::string(task)
        )
    });
    let mut body = Map::new();
    let mut set = |key: &str, value: Value| body.insert(key.to_owned(), value);
    set("taskId", task.clone());
    if has_subtask {
        set("subtaskId", subtask);
    }
    set("kind", record.kind.as_str().into());
    let target = js::slice(&line, TARGET_MAX);
    set(
        "target",
        if target.is_empty() {
            record.kind.as_str().into()
        } else {
            target.into()
        },
    );
    set(
        "resume",
        js::slice(&redactor.redact(&resume), RESUME_MAX).into(),
    );
    if let Some(id) = &mapping.session_id {
        set("sessionId", id.as_str().into());
    }
    if let Some(id) = &mapping.harness_agent_id {
        set("harnessAgentId", id.as_str().into());
    }
    set("deadline", js::to_iso(record.deadline).into());
    let body = Some(Value::Object(body));
    agent_api(&record.agent, mapping.session(), "PUT", "/park", body).map(|_| ())
}

/// One heartbeat; the board's `AgentControl`, `None` on any failure.
pub fn beat(agent: &str, session_id: &str) -> Option<Value> {
    agent_api(agent, session_id, "POST", "/heartbeat", None).ok()
}

/// Not `.json`: the state folder's json files are session states.
fn marker_path(agent: &str) -> String {
    let name = format!("{}.wait", safe_name(plain_agent_id(agent)));
    js::join(&[&state_dir(), &name])
}

// shortcut: a reused pid looks like a live wait; compare the process start time if that ever bites.
/// The pid of this agent's live wait.
pub fn live_wait(agent: &str) -> Option<i64> {
    let pid = js_number(&read_text(&marker_path(agent))?);
    if pid.fract() != 0.0 || pid <= 0.0 {
        return None;
    }
    let pid = pid as i64;
    pid_alive(pid).then_some(pid)
}

/// Takes this agent's wait marker: `None` when taken (or the state folder cannot be written), else the pid of the live
/// wait that has it.
pub fn claim_wait(agent: &str) -> Option<i64> {
    mkdir(&state_dir(), 0o700).ok()?;
    let path = marker_path(agent);
    for _ in 0..2 {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&path) {
            Ok(mut file) => {
                let _ = file.write_all(std::process::id().to_string().as_bytes());
                return None;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
        if let Some(pid) = live_wait(agent) {
            return Some(pid);
        }
        let _ = fs::remove_file(&path);
    }
    None
}

pub fn release_wait(agent: &str) {
    let path = marker_path(agent);
    if read_text(&path).is_some_and(|pid| pid == std::process::id().to_string()) {
        let _ = fs::remove_file(path);
    }
}
