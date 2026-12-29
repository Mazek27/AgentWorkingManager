//! Uploads a local Markdown file to a task as a document or a note (`plugin/scripts/awm-doc.mjs`). Exit 0 = done, 1 =
//! bad usage or file (nothing sent), 2 = server or network error.

use std::collections::HashMap;
use std::path::Path;
use std::process::ExitCode;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use super::awm_review::read_error;
use crate::api::{Request, api};
use crate::cli::{self, CliError, usage};
use crate::secrets::agent_headers;
use crate::{env, js};

/// `DOCUMENT_MAX_BYTES` of `@awm/shared`.
const DOCUMENT_MAX_BYTES: usize = 262_144;
/// The `AddNoteInput.text` max of `@awm/shared`.
const NOTE_MAX_CHARS: usize = 20_000;
const TIMEOUT_MS: u64 = 10_000;
const FLAGS: [&str; 7] = ["agent", "task", "subtask", "file", "name", "as", "awm-url"];
const USAGE: &str = "usage: node awm-doc.mjs --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]";

/// `--flag value` and `--flag=value`. Unlike `cli::parse_args`, the next token is the value even when it starts with
/// `--`, and there are no positional arguments.
fn parse_args(argv: &[String]) -> Result<HashMap<String, String>, CliError> {
    let flag = Regex::new(r"^--([a-z-]+)(?:=((?s:.*)))?$").expect("a valid pattern");
    let mut out = HashMap::new();
    let mut tokens = argv.iter();
    while let Some(token) = tokens.next() {
        let (m, name) = flag
            .captures(token)
            .and_then(|m| {
                let name = m.get(1)?.as_str();
                FLAGS.contains(&name).then_some((m, name))
            })
            .ok_or_else(|| usage(format!("unknown argument {token}")))?;
        let value = m
            .get(2)
            .map(|v| v.as_str().to_owned())
            .or_else(|| tokens.next().cloned())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| usage(format!("--{name} needs a value")))?;
        out.insert(name.to_owned(), value);
    }
    Ok(out)
}

/// The file as UTF-8 text without a leading BOM.
fn read_document(file: &str) -> Result<String, CliError> {
    let bytes = std::fs::read(file)
        .map_err(|e| usage(format!("cannot read {file}: {}", read_error(file, &e))))?;
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        return Err(usage(format!("{file} is a UTF-16 file: save it as UTF-8")));
    }
    if bytes.contains(&0) {
        return Err(usage(format!("{file} is not a text file (NUL byte)")));
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if js::trim(text).is_empty() {
        return Err(usage(format!("{file} is empty")));
    }
    Ok(text.to_owned())
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = parse_args(argv)?;
    let get = |name: &str| args.get(name).map(String::as_str);
    let agent = get("agent").map_or_else(|| env::var("AWM_AGENT_ID"), str::to_owned);
    if agent.is_empty() {
        return Err(usage(
            "--agent (or AWM_AGENT_ID) is required: your agentId from register_agent",
        ));
    }
    let task = get("task").ok_or_else(|| usage("--task is required"))?;
    let file = get("file").ok_or_else(|| usage("--file is required"))?;
    let kind = get("as");
    if kind.is_some_and(|k| k != "note") {
        return Err(usage("--as accepts only \"note\""));
    }
    if let Some(url) = get("awm-url") {
        env::set_awm_url(url);
    }
    let text = read_document(file)?;
    let task = js::encode_uri_component(task);
    let headers: Vec<(String, String)> = agent_headers(&agent, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect();
    let post = |what: &str, mut payload: Value| {
        if let Some(subtask) = get("subtask") {
            payload["subtaskId"] = subtask.into();
        }
        let req = Request {
            headers: headers.clone(),
            body: Some(payload),
            timeout_ms: TIMEOUT_MS,
        };
        api("POST", &format!("/api/tasks/{task}/{what}"), req)
    };

    if kind.is_some() {
        let chars = js::len(&text);
        if chars > NOTE_MAX_CHARS {
            return Err(usage(format!(
                "{file} has {chars} chars; a note takes at most {NOTE_MAX_CHARS} (attach it as a document instead)"
            )));
        }
        let detail = post("notes", json!({ "text": text }))?;
        let entry = detail["noteEntries"].as_array().and_then(|entries| {
            entries
                .iter()
                .rev()
                .find(|e| e["body"].as_str() == Some(text.as_str()))
        });
        // As in the script: no matching entry is `null`, a matching one without an id is dropped from the JSON.
        return Ok(match entry {
            Some(e) => e
                .get("id")
                .map_or_else(|| json!({}), |id| json!({ "entryId": id })),
            None => json!({ "entryId": null }),
        });
    }

    if text.len() > DOCUMENT_MAX_BYTES {
        return Err(usage(format!(
            "{file} is {} bytes; a document takes at most {DOCUMENT_MAX_BYTES}",
            text.len()
        )));
    }
    let name = get("name").map_or_else(
        || {
            Path::new(file)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        },
        str::to_owned,
    );
    let meta = post("documents", json!({ "name": name, "content": text }))?;
    if meta.is_null() {
        return Err(CliError::Other(
            "Cannot read properties of null (reading 'id')".to_owned(),
        ));
    }
    let mut out = Map::new();
    for (to, from) in [
        ("documentId", "id"),
        ("name", "name"),
        ("version", "version"),
    ] {
        if let Some(v) = meta.get(from) {
            out.insert(to.to_owned(), v.clone());
        }
    }
    out.insert("unchanged".to_owned(), (meta["unchanged"] == true).into());
    Ok(out.into())
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-doc", USAGE, body)
}
