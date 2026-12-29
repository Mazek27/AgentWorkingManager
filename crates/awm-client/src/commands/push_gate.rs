//! `push-gate.mjs`: PreToolUse on Bash / PowerShell, a gate before `git push`, `gh pr create` and `gh pr merge`. It lists
//! what is still open on the current (for a PR step also the last finished) task and what the project gates find in the
//! diff and the recorded gate check, records that check, and denies in mode "block", for a paused or stopped agent and
//! for a merge in a worker run.
//!
//! Without output the command runs ungated, so an `Err` or an early return may stand only where the original stops too.

use std::process::ExitCode;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::cwd_of;
use crate::agents::cached_control;
use crate::api::{Error, Request, api};
use crate::env::{self, debug};
use crate::gates::{self, GitError, strict_eq};
use crate::git_command::{gate_command, gh_pr_merge_target, pr_number_from, pr_url_from};
use crate::hook::{self, emit, js_number};
use crate::js;
use crate::secrets::agent_headers;
use crate::settings::read_repo_settings;
use crate::state::{load_state, save_state, spread};
use crate::subagent::{session_actor, text_of};
use crate::text::{GATE_STEP_LABELS, control_deny_reason, gate_script_path, template};

const MAX_TITLES: usize = 3;
const GATE_TIMEOUT_MS: u64 = 2000;
/// How long after finishing a task its PR steps are still checked against it (no current task).
const LAST_FINISHED_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
/// Everything (fetches, git, the record POST) stays inside this; the hook timeout is 10 s.
const HOOK_BUDGET_MS: u64 = 8500;
/// All git calls of one gate evaluation together.
const GIT_BUDGET_MS: u64 = 4000;
/// Per git call: a `rev-parse` while resolving the base (up to 7 of them), any other call.
const BASE_GIT_TIMEOUT_MS: u64 = 400;
const GIT_CALL_TIMEOUT_MS: u64 = 1500;
const RECORD_TIMEOUT_MS: u64 = 1000;
const DETAIL_MAX: usize = 500;
const DEFAULT_COMMAND_TIMEOUT_SEC: f64 = 600.0;

pub fn run() -> ExitCode {
    let started = Instant::now(); // before stdin is read
    hook::run("push-gate", |input| gate(input, started))
}

fn deny(reason: &str) {
    emit(&json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        },
    }));
}

/// `v[key]` (`None` = undefined); on `null` it throws, as in JavaScript.
fn prop<'a>(v: &'a Value, key: &str) -> Result<Option<&'a Value>, Error> {
    if v.is_null() {
        let message = format!("Cannot read properties of null (reading '{key}')");
        return Err(Error::Other(message));
    }
    Ok(v.get(key))
}

/// `a === b` for properties that may be missing.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => strict_eq(a, b),
        (None, None) => true,
        _ => false,
    }
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

/// The first titles, quoted, with `, ...` when there are more.
fn titles(items: &[&Value], key: &str) -> String {
    let more = if items.len() > MAX_TITLES {
        ", ..."
    } else {
        ""
    };
    let shown: Vec<String> = items
        .iter()
        .take(MAX_TITLES)
        .map(|i| format!("'{}'", template(i.get(key))))
        .collect();
    format!("{}{more}", shown.join(", "))
}

/// What is still open on the board before `kind`, in the order it is shown.
fn board_findings(
    kind: &str,
    task: &Value,
    project: &Value,
    last_test_run: &Value,
) -> Result<Vec<String>, Error> {
    let mut findings = Vec::new();
    let is_pr = kind == "pr-create" || kind == "pr-merge";
    // A PR may be opened while the task waits in review (that is what gets reviewed); merging it may not.
    if kind == "pr-merge" && task["status"] == "in_review" {
        findings.push(format!(
            "task #{} is in_review: waiting for the human's approval",
            template(task.get("id"))
        ));
    }
    let questions = match &task["openQuestions"] {
        Value::Bool(b) => f64::from(u8::from(*b)),
        v => js_number(&js::string(v)).unwrap_or_default(),
    };
    if questions > 0.0 {
        let n = js::string(&questions.into());
        findings.push(format!("{n} open question(s) to the human"));
    }

    if is_pr {
        let mut running = Vec::new();
        for s in list(task, "subtasks") {
            if prop(s, "status")?.is_some_and(|v| v == "in_progress") {
                running.push(s);
            }
        }
        if !running.is_empty() {
            findings.push(format!(
                "{} subtask(s) still in_progress: {}",
                running.len(),
                titles(&running, "title")
            ));
        }
    }

    if kind == "pr-merge" {
        // Without the review gate the handoff is written after the merge and deploy.
        if !js::truthy(&task["summary"]) && project["reviewRequired"] == true {
            findings.push("no handoff summary (update_task done, or in_review under the review gate, + summary first)".to_owned());
        }
        // Confirmed, or marked not applicable with a reason.
        let mut settled = Vec::new();
        let items = &task["dodCheck"]["items"];
        if js::truthy(items) {
            let items = items.as_array().ok_or_else(|| {
                Error::Other("(task.dodCheck.items || []).filter is not a function".to_owned())
            })?;
            for i in items {
                if prop(i, "confirmed")?.is_some_and(js::truthy) || js::truthy(&i["notApplicable"])
                {
                    settled.push(i.get("id"));
                }
            }
        }
        // `after-merge` items cannot be true yet.
        let mut open = Vec::new();
        for i in list(project, "definitionOfDone") {
            let after = prop(i, "phase")?.is_some_and(|v| v == "after-merge");
            if !after && !settled.iter().any(|id| same(*id, i.get("id"))) {
                open.push(format!("#{}", template(i.get("id"))));
            }
        }
        if !open.is_empty() {
            findings.push(format!(
                "{} Definition-of-Done item(s) not confirmed: {}",
                open.len(),
                open.join(", ")
            ));
        }
        let mut criteria = Vec::new();
        for c in list(task, "criteria") {
            if !prop(c, "done")?.is_some_and(js::truthy) {
                criteria.push(c);
            }
        }
        if !criteria.is_empty() {
            findings.push(format!(
                "{} acceptance criteria not ticked: {}",
                criteria.len(),
                titles(&criteria, "text")
            ));
        }
    }

    if is_pr
        && js::truthy(last_test_run)
        && same(last_test_run.get("taskId"), task.get("id"))
        && last_test_run["ok"] == false
    {
        findings.push(format!(
            "last test run failed ({})",
            template(last_test_run.get("summary"))
        ));
    }
    Ok(findings)
}

/// Whether a merge of the PR `arg` may be checked against the last finished `task`: a PR number or URL must be one of
/// its linked `prs`; any other argument (a branch, none) cannot be told apart, so it counts as the task's.
fn merge_targets_task(arg: &str, task: &Value) -> bool {
    let normal = |url: &str| pr_url_from(&url.to_lowercase());
    let mut prs = list(task, "prs").iter().filter_map(Value::as_str);
    if arg.bytes().all(|b| b.is_ascii_digit()) {
        return prs.any(|p| pr_number_from(p) == arg);
    }
    let url = normal(arg);
    url.is_empty() || prs.any(|p| normal(p) == url)
}

/// The session's last finished task when it was finished less than 24 h ago.
fn recent_finished_task_id(state: &Map<String, Value>) -> Option<String> {
    let last = js::get(state, "lastFinishedTask");
    let id = js::text(&last["id"])?;
    let at = js::date_parse(last["at"].as_str()?)?;
    (js::now_ms() - at < LAST_FINISHED_MAX_AGE_MS).then(|| id.to_owned())
}

/// The first 7 characters of `String(sha ?? '')`.
fn sha7(sha: &Value) -> String {
    js::slice(&nullish_text(sha), 7)
}

/// `String(v ?? '')`.
fn nullish_text(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::string(v)
    }
}

/// True when the project gates run before `kind`.
fn gates_apply(gates: &Value, kind: &str) -> bool {
    gates["enabled"] == true && list(gates, "steps").iter().any(|s| s == kind)
}

/// The command gate results to record for HEAD `sha`: those of the check when it ran on `sha` (one made on uncommitted
/// changes or with another command counts as failed), else a failure. One per configured command gate.
fn command_results(gates: &Value, check: &Value, sha: &str) -> Vec<Value> {
    let fresh = check["sha"]
        .as_str()
        .is_some_and(|s| s.to_lowercase() == sha);
    let results = if fresh { list(check, "results") } else { &[] };
    let mut out = Vec::new();
    for gate in gates::COMMAND_GATES {
        let Some(command) = gates::gate_command(gates, gate) else {
            continue;
        };
        let (status, detail) = match results.iter().find(|r| r["gate"] == gate) {
            None => ("fail", format!("not run for HEAD {}", js::slice(sha, 7))),
            Some(_) if gates::ran_with_other_command(check, gate, Some(command)) => {
                ("fail", gates::COMMAND_CHANGED.to_owned())
            }
            Some(_) if check["dirty"] == true => ("fail", "ran on uncommitted changes".to_owned()),
            Some(r) => (
                match r["status"].as_str() {
                    Some("pass") => "pass",
                    Some("skip") => "skip",
                    _ => "fail",
                },
                js::slice(&nullish_text(&r["detail"]), DETAIL_MAX),
            ),
        };
        out.push(json!({ "gate": gate, "status": status, "detail": detail }));
    }
    out
}

#[derive(Default)]
struct Evaluated {
    findings: Vec<String>,
    /// Whether a command gate is among them.
    command_findings: bool,
    /// The body of the gate-check POST.
    record: Option<Value>,
}

/// The project gates for `kind` in the repository at `cwd`. An error (not a repository, git missing, a timeout) skips
/// them.
fn evaluate_gates(
    kind: &str,
    gates: &Value,
    task: &Value,
    cwd: &str,
    started: Instant,
) -> Result<Evaluated, GitError> {
    // Leaves room for the record POST.
    let deadline = (Instant::now() + Duration::from_millis(GIT_BUDGET_MS))
        .min(started + Duration::from_millis(HOOK_BUDGET_MS - RECORD_TIMEOUT_MS));
    let budget = |cap: u64| {
        let left = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if left < 50 {
            return Err(GitError("gate git budget spent".to_owned()));
        }
        Ok(cap.min(left))
    };
    // HEAD first: outside a repository this fails, instead of a "base not found" finding.
    let sha = gates::head_sha_within(cwd, budget(GIT_CALL_TIMEOUT_MS)?)?;
    let base_branch = &gates["baseBranch"];
    let Some(base) = gates::resolve_gate_base(cwd, base_branch, budget(BASE_GIT_TIMEOUT_MS)?)
    else {
        let label = match js::trim(base_branch.as_str().unwrap_or_default()) {
            "" => "(auto: origin/HEAD, origin/main, origin/master, main, master)",
            name => name,
        };
        return Ok(Evaluated {
            findings: vec![format!("gate: base branch {label} not found")],
            ..Evaluated::default()
        });
    };
    let ahead = gates::ahead_count(cwd, &base.name, budget(GIT_CALL_TIMEOUT_MS)?)?;
    let check = &task["gateCheck"];
    let review = |dirty| gates::review_gate_findings(gates, task, Some(&sha), dirty, kind, ahead);

    if ahead == 0 {
        // Nothing of this branch to measure (e.g. `gh pr merge 12` from main): the task's last recorded check decides.
        let mut findings = Vec::new();
        if !check.is_object() && !check.is_array() {
            findings.push("gate: no gate check recorded for this task".to_owned());
        } else if check["ok"] == false {
            let failed: Vec<String> = list(check, "results")
                .iter()
                .filter(|r| r["status"] == "fail")
                .map(|r| nullish_text(&r["gate"]))
                .collect();
            let failed = match failed.join(", ") {
                names if names.is_empty() => "unknown gates".to_owned(),
                names => names,
            };
            findings.push(format!(
                "gate: last check failed at {}: {failed}",
                sha7(&check["sha"])
            ));
        }
        findings.extend(review(false));
        return Ok(Evaluated {
            findings,
            ..Evaluated::default()
        });
    }

    let stats = gates::diff_stats(cwd, &base.name, budget(GIT_CALL_TIMEOUT_MS)?)?;
    let dirty = gates::is_dirty_within(cwd, budget(GIT_CALL_TIMEOUT_MS)?)?;
    let mut results = gates::static_gate_results(gates, &stats).map_err(GitError)?;
    let mut findings = gates::gate_finding_lines(&results);
    let command_findings = gates::command_gate_findings(gates, check, &sha);
    let has_command_findings = !command_findings.is_empty();
    findings.extend(command_findings);
    findings.extend(review(dirty));
    results.extend(command_results(gates, check, &sha));
    let record = (!results.is_empty()).then(|| {
        json!({
            "step": kind,
            "sha": sha,
            "base": base.name,
            "dirty": dirty,
            "mode": if gates["mode"] == "block" { "block" } else { "warn" },
            "results": results,
            "commands": gates::gate_commands(gates),
        })
    });
    Ok(Evaluated {
        findings,
        command_findings: has_command_findings,
        record,
    })
}

/// How to refresh the command gates.
fn gate_script_hint(gates: &Value, task_id: &str, agent_id: &str) -> String {
    let sec = gates["commandTimeoutSec"]
        .as_f64()
        .filter(|n| *n > 0.0)
        .map_or(DEFAULT_COMMAND_TIMEOUT_SEC, f64::ceil);
    let agent = if agent_id.is_empty() {
        String::new()
    } else {
        format!(" --agent {agent_id}")
    };
    format!(
        "run node \"{}\" --task {task_id}{agent} (Bash timeout >= {} s)",
        gate_script_path(),
        js::string(&sec.into())
    )
}

fn fetch(collection: &str, id: &str) -> Result<Value, Error> {
    let path = format!("/api/{collection}/{}", js::encode_uri_component(id));
    let request = Request {
        timeout_ms: GATE_TIMEOUT_MS,
        ..Request::default()
    };
    api("GET", &path, request)
}

fn gate(input: &Value, started: Instant) -> Result<(), Error> {
    let session_id = text_of(input, "session_id");
    let command = input["tool_input"]["command"].as_str().unwrap_or_default();
    let kind = gate_command(command);
    if session_id.is_empty() || kind.is_empty() {
        return Ok(());
    }
    // Worker mode: the run stops at in_review, a human merges. Any gate mode.
    if !env::var("AWM_WORKER_RUN").is_empty() && kind == "pr-merge" {
        deny("AWM worker runs stop at in_review: a human reviews and merges the PR.");
        return Ok(());
    }
    let state = load_state(session_id);
    let actor = session_actor(input, &state);
    let agent_id = actor.agent_id.unwrap_or_default();
    let control = cached_control(&state, &agent_id, js::now_ms(), i64::MAX).flatten();
    if let Some(control) = control.filter(js::truthy) {
        deny(&control_deny_reason(&control));
        return Ok(());
    }
    let current = actor.task_id.filter(|id| !id.is_empty());
    // No current task: a PR step may still belong to the task just finished (e.g. waiting in review).
    let fallback = current.is_none() && kind != "push";
    let task_id = if fallback {
        recent_finished_task_id(&state)
    } else {
        current
    };
    let Some(task_id) = task_id else {
        return Ok(());
    };

    let state_project_id = js::text(js::get(&state, "projectId"));
    let (task, state_project) = std::thread::scope(|scope| {
        let project = state_project_id.map(|id| scope.spawn(move || fetch("projects", id)));
        let task = fetch("tasks", &task_id);
        let project = project.map(|p| {
            p.join()
                .unwrap_or_else(|_| Err(Error::Other("project fetch panicked".to_owned())))
        });
        (task, project)
    });
    let task = task?;
    if !js::truthy(&task) {
        return Ok(());
    }
    if fallback
        && kind == "pr-merge"
        && let Some(target) = gh_pr_merge_target(command)
        && !target.arg.is_empty()
        && !merge_targets_task(&target.arg, &task)
    {
        return Ok(());
    }
    let task_project_id = js::text(&task["projectId"]);
    let project = match task_project_id {
        Some(id) if state_project_id != Some(id) => Some(fetch("projects", id)),
        _ => state_project,
    };
    let project = match project {
        // A failed project fetch ends a merge gate without output.
        Some(Err(e)) if kind == "pr-merge" && task_project_id.is_some() => return Err(e),
        Some(Ok(project)) => project,
        _ => Value::Null,
    };
    let same_project = task_project_id.is_none()
        || state_project_id.is_none()
        || task_project_id == state_project_id;
    let gates = match &project["gates"] {
        gates if js::truthy(gates) => gates,
        _ if same_project => js::get(&state, "gates"),
        _ => &Value::Null,
    };

    let mut findings = board_findings(kind, &task, &project, js::get(&state, "lastTestRun"))?;
    let cwd = cwd_of(input);
    let shown_id = template(task.get("id"));
    let mut gate_found = false;
    let mut record = None;
    if gates_apply(gates, kind) {
        match evaluate_gates(kind, gates, &task, &cwd, started) {
            Ok(evaluated) => {
                gate_found = !evaluated.findings.is_empty();
                findings.extend(evaluated.findings);
                if evaluated.command_findings {
                    findings.push(gate_script_hint(gates, &shown_id, &agent_id));
                }
                record = evaluated.record;
            }
            Err(e) => debug(format_args!("gates skipped: {}", e.0)),
        }
    }

    let mut advisory = None;
    let report_key = format!("{shown_id}:{kind}");
    let reported = js::get(&state, "gateReported").get(&report_key);
    if !findings.is_empty() {
        let label = GATE_STEP_LABELS.iter().find(|(k, _)| *k == kind);
        let msg = format!(
            "AWM gate ({}) for task #{shown_id} '{}': {}.",
            label.map_or(kind, |(_, l)| l),
            template(task.get("title")),
            findings.join("; ")
        );
        if js::get(&read_repo_settings(&cwd), "gate") == "block" {
            deny(&format!("{msg} (gate: \"block\" in .claude/awm.json)"));
        } else if gate_found && gates["mode"] == "block" {
            deny(&format!(
                "{msg} (gates mode \"block\" in the project settings)"
            ));
        } else {
            if actor.in_subagent || reported.is_none_or(|r| *r != msg.as_str()) {
                emit(&json!({
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "additionalContext": format!("{msg} Resolve these or tell the user why it is fine."),
                    },
                }));
            }
            advisory = Some(Value::from(msg));
        }
    }
    // Cleared when there is nothing to report, so a finding that comes back is reported again.
    let saved = if !actor.in_subagent && reported.filter(|r| !r.is_null()) != advisory.as_ref() {
        let mut all =
            spread(js::get(&load_state(session_id), "gateReported").clone()).unwrap_or_default();
        match advisory {
            Some(msg) => all.insert(report_key, msg),
            None => all.shift_remove(&report_key),
        };
        let patch = Map::from_iter([("gateReported".to_owned(), all.into())]);
        save_state(session_id, patch).map(drop)
    } else {
        Ok(())
    };
    // Last, so that it never holds the answer back; before `saved?`, because the original has sent it by then.
    let left = Duration::from_millis(HOOK_BUDGET_MS).saturating_sub(started.elapsed());
    let timeout_ms = RECORD_TIMEOUT_MS.min(left.as_millis() as u64);
    if let Some(record) = record.filter(|_| timeout_ms >= 100) {
        let path = format!(
            "/api/tasks/{}/gate-check",
            js::encode_uri_component(&shown_id)
        );
        let headers = agent_headers(&agent_id, session_id);
        let request = Request {
            body: Some(record),
            headers: headers
                .into_iter()
                .map(|(name, value)| (name.to_owned(), value))
                .collect(),
            timeout_ms,
        };
        if let Err(e) = api("POST", &path, request) {
            debug(format_args!("gate check not recorded: {e}"));
        }
    }
    Ok(saved?)
}
