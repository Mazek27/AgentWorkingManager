//! What the `/awm:awm-handoff` skill writes a summary from (`plugin/scripts/awm-handoff.mjs`). Read only.

use std::process::ExitCode;

use serde_json::{Value, json};

use crate::api::{Request, api};
use crate::cli::{self, CliError, usage};
use crate::delegate::items;
use crate::git::{self, Known};
use crate::handoff::{self, Input};
use crate::{env, gates, js};

const USAGE: &str =
    "usage: node awm-handoff.mjs --task <taskId> [--base <ref>] [--cwd <dir>] [--awm-url <url>]";

/// The project (Definition of Done, gates); `Null` when it cannot be read.
fn read_project(task: &Value) -> Value {
    if !js::truthy(&task["projectId"]) {
        return Value::Null;
    }
    cli::fetch_project(&js::string(&task["projectId"]), cli::FETCH_TIMEOUT_MS).unwrap_or_default()
}

/// The assignee's traced tool calls; empty without one or unreadable.
fn read_tool_calls(task: &Value) -> Value {
    if !js::truthy(&task["assignedAgentId"]) {
        return Value::Null;
    }
    let id = js::encode_uri_component(&js::string(&task["assignedAgentId"]));
    let request = Request {
        timeout_ms: cli::FETCH_TIMEOUT_MS,
        ..Request::default()
    };
    api("GET", &format!("/api/agents/{id}/tool-calls"), request)
        .map(|mut v| v["calls"].take())
        .unwrap_or_default()
}

/// `{required, state, model?, problem?}` of the second-model review gate.
fn review_gate(project: &Value, task: &Value, cwd: &str) -> Value {
    let all = &project["gates"];
    let required = all["enabled"] == true && all["review"]["enabled"] == true;
    let (sha, dirty) = match gates::head_sha(cwd) {
        Ok(sha) => match gates::is_dirty(cwd) {
            Ok(dirty) => (Some(sha), dirty),
            Err(_) => (None, false),
        },
        Err(_) => (None, false),
    };
    // A forced model only binds when the gate is required.
    let review = if required {
        &all["review"]
    } else {
        &Value::Null
    };
    let state = gates::review_gate_state(
        review,
        &task["gateCheck"]["review"],
        gates::open_review_subtasks(task),
        sha.as_deref(),
        dirty,
    );
    let mut out = json!({ "required": required });
    if let (Value::Object(out), Value::Object(state)) = (&mut out, state) {
        out.extend(state);
    }
    out
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(argv, &["task", "base", "cwd", "awm-url"], &[])?;
    let task_id = args
        .get("task")
        .ok_or_else(|| usage("--task is required"))?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let cwd = match args.get("cwd") {
        Some(dir) => dir.to_owned(),
        None => std::env::current_dir()
            .map_err(|e| CliError::Other(e.to_string()))?
            .to_string_lossy()
            .into_owned(),
    };
    let top = git::repo_root(&cwd).ok_or_else(|| usage("not inside a git repository"))?;

    let task = cli::fetch_task(task_id, cli::FETCH_TIMEOUT_MS)?;
    let activity = cli::fetch_task_activity(task_id)?;
    let project = read_project(&task);
    let claimed_at = git::claim_time(&task, &activity);
    let head = git::has_head(&top);
    let base = git::resolve_base(
        &top,
        args.get("base"),
        claimed_at.as_str(),
        &git::linked_commits_of(&task),
        Some(head),
    )?;
    let known = Known {
        top: Some(&top),
        head: Some(head),
    };
    let diff = git::diff_files(&top, &base.sha, &known)?;
    let commits = git::commits_since(&top, &base.sha, 50, &known)?;
    let untracked: Vec<String> = items(&diff["untracked"])
        .iter()
        .filter_map(|f| f.as_str().map(str::to_owned))
        .collect();
    let uncommitted: Vec<Value> = git::uncommitted_files(&top, &known, Some(&untracked))?
        .into_iter()
        .map(Value::from)
        .collect();
    // Unknown is fine: the handoff does not depend on it.
    let unpushed = git::unpushed_commits(&top, 50, &known).ok().flatten();
    let tool_calls = read_tool_calls(&task);
    let mut out = handoff::build_draft(&Input {
        task: &task,
        base: &base.to_json(),
        claimed_at: &claimed_at,
        diff: &diff,
        commits: &commits,
        uncommitted: &uncommitted,
        project_dod: items(&project["definitionOfDone"]),
        unpushed: unpushed.as_deref(),
        tool_calls: &tool_calls,
    });
    // `task.createdAt` itself missing: `undefined`, which JSON leaves out.
    if claimed_at.is_null() && task.get("createdAt").is_none() {
        out.shift_remove("claimedAt");
    }
    out.insert("reviewGate".into(), review_gate(&project, &task, &top));
    Ok(out.into())
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-handoff", USAGE, body)
}
