//! The rules of the gates: size, protectedPaths and testChange from the diff, build and test from the recorded check,
//! review from the recorded verdict. In this order, as `GATES` in the original.

use serde_json::{Value, json};

use super::{matches_any, open_review_subtasks, review_gate_state};
use crate::{hook, js};

/// `GateResult.detail` is capped at this by the server.
pub(super) const DETAIL_MAX: usize = 500;
const MAX_LISTED: usize = 5;

/// One changed file of the diff; a binary file counts 0 lines.
#[derive(Debug, Clone, PartialEq)]
pub struct FileStat {
    pub path: String,
    pub added: u64,
    pub deleted: u64,
    pub binary: bool,
}

/// `String(v ?? '')`.
fn text(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::string(v)
    }
}

fn sha7(sha: &str) -> String {
    js::slice(sha, 7)
}

fn result(gate: &str, passed: bool, detail: &str) -> Value {
    let status = if passed { "pass" } else { "fail" };
    json!({ "gate": gate, "status": status, "detail": js::clip(detail, DETAIL_MAX) })
}

/// The non-empty strings of a glob list from the settings.
fn globs_of(v: &Value) -> Vec<Value> {
    let set = |g: &&Value| g.as_str().is_some_and(|g| !js::trim(g).is_empty());
    v.as_array()
        .map_or_else(Vec::new, |all| all.iter().filter(set).cloned().collect())
}

fn listed(items: &[&str]) -> String {
    let mut out = items[..items.len().min(MAX_LISTED)].join(", ");
    if items.len() > MAX_LISTED {
        out.push_str(&format!(" (+{})", items.len() - MAX_LISTED));
    }
    out
}

/// Changed lines and files without `ignorePaths`; off when both limits are.
fn size_gate(gates: &Value, stats: &[FileStat]) -> Result<Option<Value>, String> {
    let limit = |key: &str| gates[key].as_f64().filter(|n| *n >= 1.0).map(f64::floor);
    let (max_lines, max_files) = (limit("maxLines"), limit("maxFiles"));
    if max_lines.is_none() && max_files.is_none() {
        return Ok(None);
    }
    let ignore = globs_of(&gates["ignorePaths"]);
    let (mut lines, mut files) = (0, 0);
    for f in stats {
        if !matches_any(&f.path, &ignore)? {
            lines += f.added + f.deleted;
            files += 1;
        }
    }
    let over = |n: u64, max: Option<f64>| {
        let max = max.filter(|max| n as f64 > *max);
        max.map(|max| js::string(&max.into()))
    };
    let detail = match (over(lines, max_lines), over(files, max_files)) {
        (Some(l), Some(f)) => {
            format!("{lines} changed lines > {l} max; {files} files > {f} max")
        }
        (Some(l), None) => format!("{lines} changed lines > {l} max ({files} files)"),
        (None, Some(f)) => format!("{files} files > {f} max"),
        (None, None) => {
            let detail = format!("{lines} lines, {files} files");
            return Ok(Some(result("size", true, &detail)));
        }
    };
    Ok(Some(result("size", false, &detail)))
}

/// Fails when a changed file matches one of the globs; off without globs.
fn protected_paths_gate(gates: &Value, stats: &[FileStat]) -> Result<Option<Value>, String> {
    let globs = globs_of(&gates["protectedPaths"]);
    if globs.is_empty() {
        return Ok(None);
    }
    let mut hits = Vec::new();
    for f in stats {
        if matches_any(&f.path, &globs)? {
            hits.push(f.path.as_str());
        }
    }
    let detail = if hits.is_empty() {
        "no protected path touched".to_owned()
    } else {
        format!("touches protected paths: {}", listed(&hits))
    };
    Ok(Some(result("protectedPaths", hits.is_empty(), &detail)))
}

/// With `requireTestChange`: a changed source file (no test, no `*.md`, not ignored) needs a changed test file.
fn test_change_gate(gates: &Value, stats: &[FileStat]) -> Result<Option<Value>, String> {
    if gates["requireTestChange"] != true {
        return Ok(None);
    }
    let patterns = globs_of(&gates["testPathPatterns"]);
    let ignore = globs_of(&gates["ignorePaths"]);
    let (mut tests, mut sources) = (0, 0);
    for f in stats {
        if matches_any(&f.path, &patterns)? {
            tests += 1;
        } else if !matches_any(&f.path, &["*.md".into()])? && !matches_any(&f.path, &ignore)? {
            sources += 1;
        }
    }
    let detail = if tests > 0 {
        let s = if tests == 1 { "" } else { "s" };
        format!("{tests} test file{s} changed")
    } else if sources == 0 {
        "no source file changed".to_owned()
    } else {
        let patterns: Vec<&str> = patterns.iter().filter_map(Value::as_str).collect();
        let patterns = if patterns.is_empty() {
            "none".to_owned()
        } else {
            listed(&patterns)
        };
        format!("no test file changed (patterns: {patterns})")
    };
    let passed = tests > 0 || sources == 0;
    Ok(Some(result("testChange", passed, &detail)))
}

/// `{gate, status: pass | fail, detail}` of each configured gate that reads the diff. Does not look at `enabled` or
/// `steps`. An error only for a glob whose `[...]` JavaScript refuses too.
pub fn static_gate_results(gates: &Value, stats: &[FileStat]) -> Result<Vec<Value>, String> {
    let results = [
        size_gate(gates, stats)?,
        protected_paths_gate(gates, stats)?,
        test_change_gate(gates, stats)?,
    ];
    Ok(results.into_iter().flatten().collect())
}

/// The gates that run a command, in the order they run.
pub const COMMAND_GATES: [&str; 2] = ["build", "test"];

fn command_of(v: &Value) -> Option<&str> {
    v.as_str().map(js::trim).filter(|c| !c.is_empty())
}

/// The command of a command gate, trimmed; `None` = off.
pub fn gate_command<'a>(gates: &'a Value, gate: &str) -> Option<&'a str> {
    command_of(&gates[format!("{gate}Command").as_str()])
}

/// `{build, test}`: the commands now, recorded with a check.
pub fn gate_commands(gates: &Value) -> Value {
    COMMAND_GATES
        .iter()
        .map(|g| ((*g).to_owned(), json!(gate_command(gates, g))))
        .collect()
}

/// True when the check recorded that `gate` ran with another command than `command`; without `commands` it is not judged.
pub fn ran_with_other_command(check: &Value, gate: &str, command: Option<&str>) -> bool {
    let recorded = &check["commands"];
    (recorded.is_object() || recorded.is_array()) && command_of(&recorded[gate]) != command
}

/// The detail of a command gate whose command changed since the check.
pub const COMMAND_CHANGED: &str = "command changed since the check";

/// `gate <name>: <detail>` of each failed result.
pub fn gate_finding_lines(results: &[Value]) -> Vec<String> {
    results
        .iter()
        .filter(|r| r["status"] == "fail")
        .map(|r| {
            format!(
                "gate {}: {}",
                js::string(&r["gate"]),
                js::string(&r["detail"])
            )
        })
        .collect()
}

/// One finding per configured command gate that the recorded `check` does not show green for HEAD `sha`.
pub fn command_gate_findings(gates: &Value, check: &Value, sha: &str) -> Vec<String> {
    let head = sha.to_lowercase();
    let fresh = !head.is_empty()
        && check["sha"]
            .as_str()
            .is_some_and(|s| s.to_lowercase() == head);
    let results = check["results"].as_array().filter(|_| fresh);
    let mut out = Vec::new();
    for gate in COMMAND_GATES {
        let Some(command) = gate_command(gates, gate) else {
            continue;
        };
        let found = results.and_then(|all| all.iter().find(|r| r["gate"] == gate));
        out.push(match found {
            None => format!("gate {gate}: not run for HEAD {}", sha7(&head)),
            Some(_) if ran_with_other_command(check, gate, Some(command)) => {
                format!("gate {gate}: {COMMAND_CHANGED}")
            }
            Some(_) if check["dirty"] == true => format!("gate {gate}: ran on uncommitted changes"),
            Some(r) if r["status"] == "fail" => {
                format!(
                    "gate {gate}: failed at {}: {}",
                    sha7(&head),
                    text(&r["detail"])
                )
            }
            Some(_) => continue,
        });
    }
    out
}

/// The review gate's findings for `task` before the step `kind`; none when the gate is off or not for that step.
/// `ahead`: commits ahead of the base; with 0 (a merge from main) HEAD and the worktree are not compared.
pub fn review_gate_findings(
    gates: &Value,
    task: &Value,
    sha: Option<&str>,
    dirty: bool,
    kind: &str,
    ahead: u64,
) -> Vec<String> {
    let review = &gates["review"];
    let covers = |steps: &Vec<Value>| steps.iter().any(|s| s == kind);
    if review["enabled"] != true || !review["steps"].as_array().is_some_and(covers) {
        return Vec::new();
    }
    let record = &task["gateCheck"]["review"];
    let open = open_review_subtasks(task);
    let head = sha
        .filter(|s| ahead != 0 && !s.is_empty())
        .map(str::to_lowercase);
    let head7 = sha7(sha.unwrap_or_default());
    let reviewed7 = sha7(&text(&record["sha"]));
    let state = review_gate_state(review, record, open, head.as_deref(), dirty);
    let finding = match state["state"].as_str().unwrap_or_default() {
        "none" => format!("no review recorded for HEAD {head7} (run /awm:awm-review)"),
        "failed" => {
            let n = hook::js_number(&js::string(&record["counts"]["confirmed"]))
                .filter(|n| n.is_finite())
                .unwrap_or_default();
            let n = js::string(&n.into());
            format!("failed at {reviewed7}: {n} confirmed findings")
        }
        "dirty" => "the review ran on uncommitted changes (commit, then review)".to_owned(),
        "stale" => {
            format!("reviewed {reviewed7} but HEAD is {head7} (run /awm:awm-review again)")
        }
        "open-findings" => format!("{open} open review: subtasks"),
        "wrong-model" => format!(
            "the gate requires model {} but the review ran on {} (run /awm:awm-review again)",
            js::string(&review["model"]),
            record
                .get("model")
                .map_or_else(|| "undefined".to_owned(), js::string)
        ),
        _ => return Vec::new(),
    };
    vec![format!("gate review: {finding}")]
}
