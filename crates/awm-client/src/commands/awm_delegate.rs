//! The AWM header of a delegated subagent's prompt (`plugin/scripts/awm-delegate.mjs`). Read only.

use std::process::ExitCode;

use serde_json::Value;

use crate::cli::{self, CliError, usage};
use crate::subagent::{AGENT_ROLES, normalize_role};
use crate::{delegate, env, js, repo_brief};

fn usage_line() -> String {
    format!(
        "usage: node awm-delegate.mjs brief --task <taskId> [--subtask <subtaskId>] --role <{}> [--full] [--bare] [--awm-url <url>]",
        AGENT_ROLES.join("|")
    )
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(
        argv,
        &["task", "subtask", "role", "awm-url"],
        &["full", "bare"],
    )?;
    match args.positional.as_slice() {
        [] => return Err(usage("a command is required")),
        [command, ..] if command != "brief" => {
            return Err(usage(format!("unknown command {command}")));
        }
        [_, extra, ..] => return Err(usage(format!("unexpected argument {extra}"))),
        [_] => {}
    }
    let task_id = args
        .get("task")
        .ok_or_else(|| usage("--task is required"))?;
    let role = args
        .get("role")
        .ok_or_else(|| usage("--role is required"))?;
    let role = normalize_role(role)
        .ok_or_else(|| usage(format!("--role must be one of {}", AGENT_ROLES.join(", "))))?;
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }

    let task = cli::fetch_task(task_id, cli::FETCH_TIMEOUT_MS)?;
    let subtask = delegate::pick_subtask(&task, args.get("subtask").unwrap_or_default())
        .map_err(CliError::Usage)?;
    // Without the project the header names none and the context has no Definition of Done.
    let project = if js::truthy(&task["projectId"]) {
        cli::fetch_project(&js::string(&task["projectId"]), cli::FETCH_TIMEOUT_MS)
            .unwrap_or_default()
    } else {
        Value::Null
    };
    let header = delegate::build_brief(
        &task,
        &subtask,
        role,
        project["name"].as_str().unwrap_or_default(),
        args.has("full"),
    )
    .map_err(CliError::Usage)?;
    let context = if args.has("bare") {
        String::new()
    } else {
        let subtask_id = delegate::or_empty(&subtask["id"]);
        delegate::format_context(&task, &project["definitionOfDone"], &subtask_id)
    };
    let parts: Vec<String> = [header, context, repo_brief::repo_brief()]
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect();
    Ok(parts.join("\n\n").into())
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-delegate", &usage_line(), body)
}
