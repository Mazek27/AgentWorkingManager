//! `awm-gate.mjs`: runs the project's gates for the current branch and records the check on the board (the latest one
//! is what push-gate requires for the HEAD sha). Exit 0 = every gate passed or was skipped (or gates off), 1 = bad
//! usage, 2 = server, network or git error, 3 = a gate failed (recorded all the same).

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::api::{Request, api};
use crate::cli::{self, CliError, fetch_project, fetch_task, parse_args, run_cli, usage};
use crate::gates::{
    GATE_GIT_TIMEOUT_MS, GitError, diff_stats, gate_command, gate_commands, head_sha, is_dirty,
    output_tail, resolve_gate_base, run_command_gate, static_gate_results,
};
use crate::git::repo_root;
use crate::park::{Redactor, find_agent};
use crate::secrets::agent_headers;
use crate::settings::read_repo_settings;
use crate::{env, js};

const USAGE: &str = "usage: node awm-gate.mjs --task <taskId> [--agent <agentId>] [--step push|pr-create|pr-merge|manual] [--cwd <dir>] [--awm-url <url>] [--no-record]";
const STEPS: [&str; 4] = ["push", "pr-create", "pr-merge", "manual"];
const FETCH_TIMEOUT_MS: u64 = 10_000;
/// GateResult.detail is capped at this by the shared schema.
const DETAIL_MAX: usize = 500;
/// RecordGateCheckInput caps each output; keep the end (the failure is usually last).
const OUTPUT_MAX: usize = 4000;

fn clip_tail(s: &str, max: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() > max {
        format!(
            "…{}",
            String::from_utf16_lossy(&units[units.len() - max + 1..])
        )
    } else {
        s.to_owned()
    }
}

fn report(results: &[Value], outputs: &Map<String, Value>, base: &str, sha: &str) -> Vec<String> {
    let mut lines = vec![format!("gates for {} against {base}:", js::slice(sha, 7))];
    for r in results {
        let word = match r["status"].as_str() {
            Some("pass") => "ok  ",
            Some("fail") => "FAIL",
            _ => "skip",
        };
        let (gate, detail) = (js::string(&r["gate"]), js::string(&r["detail"]));
        lines.push(format!("{word} {gate}: {detail}"));
    }
    if results.is_empty() {
        lines.push("no gate is configured".to_owned());
    }
    for (gate, output) in outputs {
        lines.extend([
            String::new(),
            format!("output of {gate}:"),
            "```".to_owned(),
            js::string(output),
            "```".to_owned(),
        ]);
    }
    lines
}

/// The text for stdout; `failed` is set when a gate failed.
fn gate(argv: &[String], failed: &mut bool) -> Result<Value, CliError> {
    let args = parse_args(
        argv,
        &["task", "agent", "step", "cwd", "awm-url"],
        &["no-record"],
    )?;
    let Some(task_id) = args.get("task") else {
        return Err(usage("--task is required"));
    };
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    let step = args.get("step").unwrap_or("manual");
    if !STEPS.contains(&step) {
        return Err(usage(format!("--step must be one of {}", STEPS.join(", "))));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let agent_id = args
        .get("agent")
        .map(str::to_owned)
        .unwrap_or_else(|| env::var("AWM_AGENT_ID"));
    let cwd = match args.get("cwd") {
        Some(cwd) => cwd.to_owned(),
        None => std::env::current_dir()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    let Some(top) = repo_root(&cwd) else {
        return Err(usage("not inside a git repository"));
    };

    let task = fetch_task(task_id, FETCH_TIMEOUT_MS)?;
    let project = match &task["projectId"] {
        id if js::truthy(id) => fetch_project(&js::string(id), FETCH_TIMEOUT_MS)?,
        _ => Value::Null,
    };
    let gates = &project["gates"];
    if gates["enabled"] != true {
        let name = match &project["name"] {
            Value::Null => "?".to_owned(),
            name => js::string(name),
        };
        return Ok(format!("gates off for project {name}").into());
    }

    let configured = &gates["baseBranch"];
    let Some(base) = resolve_gate_base(&top, configured, GATE_GIT_TIMEOUT_MS) else {
        let wanted = if js::truthy(configured) {
            js::string(configured)
        } else {
            "(auto: origin/HEAD, main, master)".to_owned()
        };
        return Err(GitError(format!("base branch {wanted} not found")).into());
    };
    let sha = head_sha(&top)?;
    let dirty = is_dirty(&top)?;
    let stats = diff_stats(&top, &base.name, GATE_GIT_TIMEOUT_MS)?;

    let mut results = static_gate_results(gates, &stats).map_err(CliError::Other)?;
    let mut outputs = Map::new();
    // On purpose not in awm-gate.mjs: the board gets the outputs masked, and masked before they are cut. `commands` goes
    // as it is: push-gate compares it with the project's.
    let mut masked = Map::new();
    let mask = Redactor::new(&agent_id, &find_agent(&agent_id));
    let commands_off = read_repo_settings(&top).get("gateCommands") == Some(&Value::Bool(false));
    let mut build_failed = false;
    for name in ["build", "test"] {
        let Some(command) = gate_command(gates, name) else {
            continue;
        };
        let skip = if commands_off {
            Some("disabled in .claude/awm.json")
        } else {
            (name == "test" && build_failed).then_some("build failed")
        };
        if let Some(detail) = skip {
            results.push(json!({ "gate": name, "status": "skip", "detail": detail }));
            continue;
        }
        cli::err(&format!("$ {command}\n"));
        let timeout = gates["commandTimeoutSec"].as_f64();
        let (r, full) = run_command_gate(name, command, &top, timeout);
        let detail = js::clip(&js::string(&r["detail"]), DETAIL_MAX);
        results.push(json!({ "gate": name, "status": r["status"], "detail": detail }));
        if r["status"] == "fail" {
            build_failed |= name == "build";
            if let Some(output) = js::text(&r["output"]) {
                outputs.insert(name.to_owned(), clip_tail(output, OUTPUT_MAX).into());
                let safe = output_tail(&mask.redact_tail(&full));
                masked.insert(name.to_owned(), clip_tail(&safe, OUTPUT_MAX).into());
            }
        }
    }

    let any_failed = results.iter().any(|r| r["status"] == "fail");
    let mut lines = report(&results, &outputs, &base.name, &sha);
    let mut recorded = false;
    if !args.has("no-record") {
        let mut body = Map::new();
        let mut put = |key: &str, value: Value| body.insert(key.to_owned(), value);
        put("step", step.into());
        put("sha", sha.as_str().into());
        put("base", base.name.as_str().into());
        put("dirty", dirty.into());
        if let Some(mode) = gates.get("mode") {
            put("mode", mode.clone());
        }
        put("results", results.clone().into());
        put("commands", gate_commands(gates));
        if !masked.is_empty() {
            put("outputs", masked.into());
        }
        let request = Request {
            body: Some(body.into()),
            headers: agent_headers(&agent_id, "")
                .into_iter()
                .map(|(n, v)| (n.to_owned(), v))
                .collect(),
            timeout_ms: 10_000,
        };
        let path = format!(
            "/api/tasks/{}/gate-check",
            js::encode_uri_component(task_id)
        );
        if let Err(e) = api("POST", &path, request) {
            cli::err(&format!("{}\n", lines.join("\n"))); // the gate run itself is not lost
            return Err(e.into());
        }
        recorded = true;
    }
    *failed = any_failed;
    lines.push(js::stringify(&json!({
        "ok": !any_failed,
        "sha": sha,
        "base": base.name,
        "results": results,
        "recorded": recorded,
    })));
    Ok(lines.join("\n").into())
}

pub fn run() -> ExitCode {
    let mut failed = false;
    let code = run_cli("awm-gate", USAGE, |argv| gate(argv, &mut failed));
    if failed { ExitCode::from(3) } else { code }
}
