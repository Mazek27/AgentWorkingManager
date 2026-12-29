//! What a waiting command leaves on the board and on disk (`plugin/scripts/lib/park.mjs`): the park record, the
//! heartbeat and the one-wait-per-agent marker, for awm-wait and awm-lock. Nothing here fails: without a board the wait
//! goes on.

use std::fs;
use std::io::{ErrorKind, Write};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::thread::JoinHandle;

use regex_lite::Regex;
use serde_json::{Map, Value};

use crate::api::{Error, Request, api};
use crate::cli::err;
use crate::env::{auth_token, read_text, safe_name, state_dir, var};
use crate::js;
use crate::lock::js_number;
use crate::proc::pid_alive;
use crate::secrets::{agent_headers, agent_secret_for, plain_agent_id, secret_of_credential};
use crate::state::{mkdir, read_json, read_names};

mod named;
use named::Name;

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

// Text that only looks like a secret, in a --label, --resume or answer, or in what a check sends. The patterns are those
// of park.mjs; `named` has the three that need lookaround. Each reads a text once, whatever is in it.
const PATTERN_MAX: usize = 20_000;

/// Pattern and replacement.
static PATTERNS: LazyLock<[(Regex, &str); 3]> = LazyLock::new(|| {
    // JavaScript's `\s`, inside a class.
    const S: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    // Quoted parts may span lines; an unterminated one runs to the end of the text.
    const DOUBLE: &str = r#""(?:\\(?s:.)|[^"\\])*"#;
    const SINGLE: &str = r"'(?:\\(?s:.)|[^'\\])*";
    let re = |src: &str| Regex::new(src).expect("a valid pattern");
    let (double, single) = (&DOUBLE[1..], &SINGLE[1..]);
    // The closing quote of a quoted name, also an escaped one (`\"authorization\":`), then `=`, `:`, `:=`, `=>`, `==`.
    let sep = format!(r#"(?:\\*["'])?[{S}]*[:=][:=>]*[{S}]*"#);
    [
        // First: `key: -----BEGIN` would otherwise lose only the marker.
        (re(r"-----BEGIN (?s:.)*?(?:-----END [^-]*-----|$)"), "***"),
        // The whole header value, whatever the scheme: up to its closing quote, else up to the end of the line.
        (
            re(&format!(
                r#"(?i)\b(authorization{sep})(?:("){double}|('){single}|[^\r\n]+)"#
            )),
            "${1}${2}${3}***",
        ),
        (re(&format!(r#"(://)[^{S}/'"]+@"#)), "${1}***@"),
    ]
});

/// Tokens recognisable on their own, at a length no word has.
static TOKEN_SHAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|glpat-[A-Za-z0-9_-]{20,}",
        r"|sk-[A-Za-z0-9_-]{32,}|xox[abeoprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}",
        r"|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{36,})",
    ))
    .expect("a valid pattern")
});

/// Whether `rest`, what follows a secret-like name and its separator in the name of a test, is plain words
/// (`auth: rejects x`). When in doubt it is not: a merged flaky entry is cheaper than a leaked secret.
fn plain_words(before: &str, rest: &str) -> bool {
    let after_word = before
        .strip_suffix(": ")
        .is_some_and(|b| b.ends_with(|c: char| c.is_ascii_alphanumeric()));
    let Some((first, more)) = rest.split_once(' ') else {
        return false;
    };
    // The strict mask hides the first word only. A word: letters and hyphens, no capital after the first letter.
    let word = first.len() <= 20
        && first.starts_with(|c: char| c.is_ascii_alphabetic())
        && first[1..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b == b'-');
    after_word
        && word
        && !js::trim(more).is_empty()
        && !rest.contains(['"', '\'', '`', '=', '{', '}'])
}

fn mask_patterns(text: &str) -> String {
    mask_patterns_unless(text, |_, _| false)
}

/// `keep(before, rest)`: whether the value `rest` starts with, after a `name:` or `name=`, stays.
fn mask_patterns_unless(text: &str, keep: impl Fn(&str, &str) -> bool) -> String {
    let [key_block, authorization, url] = &*PATTERNS;
    let regex = |(re, to): &(Regex, &str), text: &str| re.replace_all(text, *to).into_owned();
    let text = regex(authorization, &regex(key_block, text));
    // Before --name value, which would take `Bearer` for its value in `--token Bearer x`.
    let text = named::mask(Name::Bearer, &text, |_, _| false);
    let text = regex(url, &text);
    // Before name: value, which would take `--name` for its value in `key: --token x`.
    let text = named::mask(Name::Flag, &text, |_, _| false);
    let text = named::mask(Name::Field, &text, keep);
    // On purpose not in park.mjs: a token also without a name in front of it. Last: it rewrites names the masks above
    // look for.
    TOKEN_SHAPES.replace_all(&text, "***").into_owned()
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

    fn known(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for secret in &self.0 {
            out = out.replace(secret, "***");
        }
        out
    }

    /// The start of a text (20,000 characters), masked. Clip after this: a cut secret no longer matches.
    pub fn redact(&self, text: &str) -> String {
        mask_patterns(&js::slice(&self.known(text), PATTERN_MAX))
    }

    /// For the name of a test that a test parser found, which tells tests apart: as `redact`, but `auth: rejects x`
    /// stays. Not for names taken from any other output. Clip after this.
    pub fn redact_name(&self, text: &str) -> String {
        mask_patterns_unless(&js::slice(&self.known(text), PATTERN_MAX), plain_words)
    }

    /// The end of a text, for the output of a command. The line cut at the start is dropped: its secret may have lost
    /// its name.
    pub fn redact_tail(&self, text: &str) -> String {
        let text = self.known(text);
        let units: Vec<u16> = text.encode_utf16().collect();
        if units.len() <= PATTERN_MAX {
            return mask_patterns(&text);
        }
        let end = String::from_utf16_lossy(&units[units.len() - PATTERN_MAX..]);
        let whole = end.split_once('\n').map(|(_, rest)| rest);
        mask_patterns(whole.filter(|r| !js::trim(r).is_empty()).unwrap_or(&end))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_tokens_are_masked_everywhere() {
        let r = Redactor(Vec::new());
        let ghp = format!("ghp_{}", "a1B2c3".repeat(6));
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature-123";
        for token in [ghp.as_str(), jwt, "AKIAABCDEFGHIJKLMNOP"] {
            let text = format!("error: push with {token} failed");
            for masked in [r.redact(&text), r.redact_tail(&text), r.redact_name(&text)] {
                assert_eq!(masked, "error: push with *** failed");
            }
        }
    }

    #[test]
    fn a_token_used_as_a_name_does_not_hide_the_value_after_it() {
        let r = Redactor(Vec::new());
        let sk = format!("sk-{}-password=hunter2", "a1B2c3".repeat(6));
        for text in ["key: AKIAABCDEFGHIJKLMNOP: hunter2", &sk] {
            for masked in [r.redact(text), r.redact_tail(text), r.redact_name(text)] {
                assert!(!masked.contains("hunter2"), "{masked}");
                assert!(
                    !masked.contains("AKIA") && !masked.contains("a1B2"),
                    "{masked}"
                );
            }
        }
    }

    #[test]
    fn a_name_keeps_plain_words_only() {
        let r = Redactor(vec!["Known9secret".to_owned()]);
        for kept in [
            "auth: rejects x",
            "auth: accepts y",
            "suite > token: expires after 5 min",
            "masks sk-ant- and ghp_ prefixes, AKIA too",
        ] {
            assert_eq!(r.redact_name(kept), kept);
        }
        let ghp = format!("ghp_{}", "a1B2c3".repeat(6));
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature-123";
        for (name, masked) in [
            (&*format!("sends {ghp}"), "sends ***"),
            (&format!("auth: sends {jwt}"), "auth: sends ***"),
            ("got Known9secret", "got ***"),
            ("password: Known9secret is weak", "password: *** is weak"),
            ("password: hunter2 is weak", "password: *** is weak"),
            ("password: hunterHunter is weak", "password: *** is weak"),
        ] {
            assert_eq!(r.redact_name(name), masked);
        }
        // Exactly the strict mask.
        for name in [
            "password=hunterHunter2 as weak",
            "'password=hunterHunter2' as weak",
            "password: hunter2",
            "key: value",
            "password:rejects x",
            r#"{"password":"hunter2","user":"x"} is refused"#,
            r#"token: "abc" is refused"#,
            "token: abc is a=b",
            "--token abc7FlagValue x",
            "--token rejects x",
            "Bearer abc is refused",
            "Authorization: Basic dTpw",
            "Authorization: rejects x",
            "https://u:p@host/x",
            "-----BEGIN KEY-----\nabc",
        ] {
            let masked = r.redact(name);
            assert!(masked.contains("***"), "{masked}");
            assert_eq!(r.redact_name(name), masked);
            for secret in ["hunter", "abc", "dTpw", "u:p"] {
                assert!(!masked.contains(secret), "{masked}");
            }
        }
    }
}
