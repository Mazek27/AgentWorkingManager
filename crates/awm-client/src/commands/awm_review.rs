//! The helper of the `/awm:awm-review` skill (`plugin/scripts/awm-review.mjs`): `scope` reads, `apply` files the
//! reviewer's findings and records the verdict.

use std::io::Read;
use std::process::ExitCode;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::api::{Request, api};
use crate::cli::{self, CliError, usage};
use crate::delegate::items;
use crate::git::{self, Known};
use crate::review::{self, LEVELS, copy};
use crate::secrets::agent_headers;
use crate::{env, gates, js};

const USAGE: &str = "usage: node awm-review.mjs scope --task <taskId> [--base <ref>] [--level low|medium|high] [--focus security|correctness|any] [--cwd <dir>] [--awm-url <url>]\n       node awm-review.mjs apply --task <taskId> --agent <agentId> --findings <file|-> [--level <l>] [--base-sha <sha>] [--focus <f>] [--model haiku|sonnet|opus|fable] [--cwd <dir>] [--awm-url <url>]";

/// The server takes at most 100 titles per request.
const TITLES_PER_REQUEST: usize = 100;
const FOCUSES: [&str; 3] = ["security", "correctness", "any"];

fn current_dir(arg: Option<&str>) -> Result<String, CliError> {
    match arg {
        Some(dir) => Ok(dir.to_owned()),
        None => std::env::current_dir()
            .map(|d| d.to_string_lossy().into_owned())
            .map_err(|e| CliError::Other(e.to_string())),
    }
}

fn check_level(level: Option<&str>) -> Result<(), CliError> {
    match level {
        Some(l) if !LEVELS.iter().any(|(name, _, _)| *name == l) => {
            Err(usage("--level must be one of low, medium, high"))
        }
        _ => Ok(()),
    }
}

fn check_focus(focus: Option<&str>) -> Result<(), CliError> {
    match focus {
        Some(f) if !FOCUSES.contains(&f) => Err(usage(format!(
            "--focus must be one of {}",
            FOCUSES.join(", ")
        ))),
        _ => Ok(()),
    }
}

/// The project of a task, `Null` when it cannot be read (the review gate then counts as absent).
fn project_of(task: &Value) -> Value {
    if !js::truthy(&task["projectId"]) {
        return Value::Null;
    }
    cli::fetch_project(&js::string(&task["projectId"]), cli::FETCH_TIMEOUT_MS).unwrap_or_default()
}

fn lines_of(diff: &Value) -> u64 {
    diff["insertions"].as_u64().unwrap_or(0) + diff["deletions"].as_u64().unwrap_or(0)
}

fn scope(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(
        argv,
        &["task", "base", "level", "focus", "cwd", "awm-url"],
        &[],
    )?;
    let task_id = args
        .get("task")
        .ok_or_else(|| usage("--task is required"))?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    check_level(args.get("level"))?;
    check_focus(args.get("focus"))?;
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let cwd = current_dir(args.get("cwd"))?;
    let top = git::repo_root(&cwd).ok_or_else(|| usage("not inside a git repository"))?;

    let task = cli::fetch_task(task_id, cli::FETCH_TIMEOUT_MS)?;
    let activity = cli::fetch_task_activity(task_id)?;
    let head = git::has_head(&top);
    let base = git::resolve_base(
        &top,
        args.get("base"),
        git::claim_time(&task, &activity).as_str(),
        &git::linked_commits_of(&task),
        Some(head),
    )?;
    let known = Known {
        top: Some(&top),
        head: None,
    };
    let diff = git::diff_files(&top, &base.sha, &known)?;
    let lines = lines_of(&diff);
    let (level, level_model) = review::level_for(lines, args.get("level"));
    let gate = review::review_gate_of(&project_of(&task)).map_err(CliError::Other)?;
    let gate_on = gate["enabled"] == true;
    // An enabled gate with a model forces it over the level's; --focus overrides the gate's focus.
    let model = if gate_on && !gate["model"].is_null() {
        gate["model"].clone()
    } else {
        level_model.into()
    };
    let focus = match args.get("focus") {
        Some(f) => f.into(),
        None if gate_on => gate["focus"].clone(),
        None => Value::from("any"),
    };
    let files: Vec<Value> = items(&diff["files"])
        .iter()
        .map(|f| json!({ "path": f["path"], "insertions": f["insertions"], "deletions": f["deletions"] }))
        .collect();
    let existing: Vec<&Value> = items(&task["subtasks"])
        .iter()
        .filter(|s| {
            !js::truthy(&s["deletedAt"])
                && s["title"]
                    .as_str()
                    .is_some_and(|t| review::parse_review_title(t).is_some())
        })
        .map(|s| &s["title"])
        .collect();

    let mut out = Map::new();
    let id = match task.get("id") {
        Some(id) if !id.is_null() => id.clone(),
        _ => task_id.into(),
    };
    out.insert("taskId".into(), id);
    copy(&mut out, "title", &task, "title");
    let rest = json!({
        "base": base.to_json(),
        "diffCommand": format!("git diff {}", base.sha),
        "files": files,
        "untracked": diff["untracked"],
        "stat": {
            "files": files.len(),
            "insertions": diff["insertions"],
            "deletions": diff["deletions"],
            "lines": lines,
        },
        "level": level,
        "model": model,
        "focus": focus,
        "reviewGate": gate,
        "existingReview": existing,
    });
    if let Value::Object(rest) = rest {
        out.extend(rest);
    }
    Ok(out.into())
}

/// The `err.code` of Node for a failed read, else the message.
pub(super) fn read_error(path: &str, err: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    // Windows reports a folder as access denied.
    if std::path::Path::new(path).is_dir() {
        return "EISDIR".to_owned();
    }
    match err.kind() {
        NotFound => "ENOENT".to_owned(),
        PermissionDenied => "EACCES".to_owned(),
        NotADirectory => "ENOTDIR".to_owned(),
        InvalidFilename => "ENAMETOOLONG".to_owned(),
        _ => err.to_string(),
    }
}

/// The findings document: stdin for `-`, else a file; leading BOMs are stripped.
fn read_findings(source: &str) -> Result<Value, CliError> {
    let bytes = if source == "-" {
        let mut bytes = Vec::new();
        std::io::stdin()
            .read_to_end(&mut bytes)
            .map_err(|e| CliError::Other(e.to_string()))?;
        bytes
    } else {
        std::fs::read(source).map_err(|e| {
            usage(format!(
                "cannot read --findings {source}: {}",
                read_error(source, &e)
            ))
        })?
    };
    let text = String::from_utf8_lossy(&bytes);
    js::parse(text.trim_start_matches('\u{feff}'))
        .ok_or_else(|| usage("--findings is not valid JSON"))
}

struct Apply<'a> {
    args: &'a cli::Args,
    task_path: String,
    headers: Vec<(String, String)>,
}

impl Apply<'_> {
    fn post(&self, path: &str, body: Value) -> Result<Value, CliError> {
        let request = Request {
            body: Some(body),
            headers: self.headers.clone(),
            timeout_ms: cli::FETCH_TIMEOUT_MS,
        };
        Ok(api("POST", &format!("{}{path}", self.task_path), request)?)
    }

    /// Computes the verdict and records it. Never fails: the findings are already filed.
    fn record(&self, top: Option<&str>, gate: &Value, valid: &[Value], filed: usize) -> Value {
        let max = gate["maxFindingsSeverity"].as_str().unwrap_or("low");
        let mut out = review::compute_verdict(valid, max, filed);
        let recorded = match top {
            Some(top) => self.post_record(top, gate, &out),
            None => Err("not inside a git repository".to_owned()),
        };
        out["recorded"] = recorded.is_ok().into();
        if let Err(error) = recorded {
            out["recordError"] = error.into();
        }
        out
    }

    fn post_record(&self, top: &str, gate: &Value, verdict: &Value) -> Result<(), String> {
        let sha = gates::head_sha(top).map_err(|e| e.0)?;
        let dirty = gates::is_dirty(top).map_err(|e| e.0)?;
        let level = self.args.get("level").unwrap_or_else(|| {
            let known = Known {
                top: Some(top),
                head: None,
            };
            let diff = self
                .args
                .get("base-sha")
                .and_then(|base| git::diff_files(top, base, &known).ok());
            diff.map_or("medium", |d| review::level_for(lines_of(&d), None).0)
        });
        // The model that ran (--model), else the level's default.
        let model = self
            .args
            .get("model")
            .unwrap_or_else(|| review::level_for(0, Some(level)).1);
        let focus = match self.args.get("focus") {
            Some(f) => f.into(),
            None if gate["enabled"] == true => gate["focus"].clone(),
            None => Value::from("any"),
        };
        let body = json!({
            "sha": sha,
            "dirty": dirty,
            "verdict": verdict["verdict"],
            "focus": focus,
            "model": model,
            "level": level,
            "counts": verdict["counts"],
            "maxSeverity": verdict["maxSeverity"],
        });
        self.post("/review-record", body)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

/// `{subtaskId, title}` of the created subtasks.
type Created = Vec<(Map<String, Value>, Value)>;

fn created_rows(created: &Created) -> Vec<Value> {
    created.iter().map(|(row, _)| row.clone().into()).collect()
}

/// The writes of `apply`, in order; `created` and `notes` record what reached the board.
fn file(
    run: &Apply,
    plan: &Value,
    created: &mut Created,
    notes: &mut Vec<Value>,
) -> Result<bool, CliError> {
    for chunk in items(&plan["create"]).chunks(TITLES_PER_REQUEST) {
        let titles: Vec<&Value> = chunk.iter().map(|c| &c["title"]).collect();
        let subtasks = run.post("/subtasks", json!({ "titles": titles }))?;
        let Some(subtasks) = subtasks.as_array().filter(|s| s.len() == chunk.len()) else {
            return Err(CliError::Other(
                "the server returned an unexpected list of subtasks".to_owned(),
            ));
        };
        for (c, subtask) in chunk.iter().zip(subtasks) {
            let mut row = Map::new();
            copy(&mut row, "subtaskId", subtask, "id");
            row.insert("title".into(), c["title"].clone());
            created.push((row, c["finding"].clone()));
        }
    }
    for (row, finding) in created.iter() {
        let text = review::scenario_note(finding);
        if text.is_empty() {
            continue;
        }
        let mut body = Map::new();
        body.insert("text".into(), text.into());
        if let Some(id) = row.get("subtaskId") {
            body.insert("subtaskId".into(), id.clone());
        }
        run.post("/notes", body.into())?;
        notes.push(row.get("subtaskId").cloned().unwrap_or_default());
    }
    // A duplicate of a review subtask without notes: an earlier run may have failed before the note.
    for a in items(&plan["attach"]) {
        run.post(
            "/notes",
            json!({ "text": a["text"], "subtaskId": a["subtaskId"] }),
        )?;
        notes.push(a["subtaskId"].clone());
    }
    let note = review::others_note(
        run.args.get("level"),
        run.args.get("base-sha"),
        items(&plan["others"]),
        created.len(),
        items(&plan["skipped"]).len(),
    );
    if note.is_empty() {
        return Ok(false);
    }
    run.post("/notes", json!({ "text": note }))?;
    notes.push("task".into());
    Ok(true)
}

fn apply(argv: &[String]) -> Result<Value, CliError> {
    let values = [
        "task", "agent", "findings", "level", "base-sha", "focus", "model", "cwd", "awm-url",
    ];
    let args = cli::parse_args(argv, &values, &[])?;
    let task_id = args
        .get("task")
        .ok_or_else(|| usage("--task is required"))?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    let agent = args
        .get("agent")
        .map_or_else(|| env::var("AWM_AGENT_ID"), str::to_owned);
    if agent.is_empty() {
        return Err(usage("--agent is required (or set AWM_AGENT_ID)"));
    }
    let source = args
        .get("findings")
        .ok_or_else(|| usage("--findings <file|-> is required"))?;
    check_level(args.get("level"))?;
    check_focus(args.get("focus"))?;
    if let Some(model) = args.get("model")
        && !gates::REVIEW_MODELS.contains(&model)
    {
        return Err(usage(format!(
            "--model must be one of {}",
            gates::REVIEW_MODELS.join(", ")
        )));
    }
    let sha = Regex::new(r"^[0-9a-fA-F]{4,64}$").expect("a valid pattern");
    if args.get("base-sha").is_some_and(|s| !sha.is_match(s)) {
        return Err(usage("--base-sha must be a commit sha"));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }

    let (valid, invalid) = review::validate_findings(&read_findings(source)?);
    if valid.is_empty() && !invalid.is_empty() {
        let detail: Vec<String> = invalid
            .iter()
            .map(|i| {
                let error = js::string(&i["error"]);
                match js::integer(&i["index"]) {
                    Some(n) if n >= 0 => format!("finding {n}: {error}"),
                    _ => error,
                }
            })
            .collect();
        return Err(usage(format!("no valid findings ({})", detail.join("; "))));
    }

    let headers = agent_headers(&agent, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect();
    let run = Apply {
        args: &args,
        task_path: format!("/api/tasks/{}", js::encode_uri_component(task_id)),
        headers,
    };
    let task = cli::fetch_task(task_id, cli::FETCH_TIMEOUT_MS)?;
    let plan = review::plan_apply(&valid, &task["subtasks"]);
    // The gate is read before the first write: an unknown gate model fails the run with nothing filed.
    let top = git::repo_root(&current_dir(args.get("cwd"))?);
    let gate = match top {
        Some(_) => review::review_gate_of(&project_of(&task)).map_err(CliError::Other)?,
        None => Value::Null,
    };
    // --model is what ran; never filled in from the gate, or the push gate compares the gate with itself.
    if gate["enabled"] == true
        && let Some(forced) = gate["model"].as_str()
        && args.get("model") != Some(forced)
    {
        return Err(usage(format!(
            "the project's review gate forces model {forced}: run the reviewer on it and pass --model {forced}"
        )));
    }

    let mut created = Created::new();
    let mut notes = Vec::new();
    let note_added = match file(&run, &plan, &mut created, &mut notes) {
        Ok(added) => added,
        Err(e) => {
            // Something was written: say what, so it can be finished by hand (a re-run skips the filed findings).
            if !created.is_empty() || !notes.is_empty() {
                let state = json!({
                    "partialFailure": true,
                    "error": e.to_string(),
                    "created": created_rows(&created),
                    "notesPosted": notes,
                });
                cli::err(&format!("{}\n", js::stringify(&state)));
            }
            return Err(e);
        }
    };
    let record = run.record(top.as_deref(), &gate, &valid, created.len());
    let attached: Vec<&Value> = items(&plan["attach"])
        .iter()
        .map(|a| &a["subtaskId"])
        .collect();
    let mut out = json!({
        "created": created_rows(&created),
        "skipped": plan["skipped"],
        "attached": attached,
        "invalid": invalid,
        "noteAdded": note_added,
    });
    if let (Value::Object(out), Value::Object(record)) = (&mut out, record) {
        out.extend(record);
    }
    Ok(out)
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let rest = argv.get(1..).unwrap_or_default();
    match argv.first().map(String::as_str) {
        Some("scope") => scope(rest),
        Some("apply") => apply(rest),
        Some(other) => Err(usage(format!("unknown subcommand {other}"))),
        None => Err(usage("a subcommand is required (scope or apply)")),
    }
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-review", USAGE, body)
}
