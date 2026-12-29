//! What `awm-handoff` turns into a task summary (`plugin/scripts/lib/handoff.mjs`). Pure.

use serde_json::{Map, Value, json};

use crate::delegate::{interp, items};
use crate::js;
use crate::review::copy;
use crate::text::OPEN_STATUSES;

/// `summary.files` takes at most this many paths.
const FILES_MAX: usize = 50;
const COMMITS_MAX: usize = 50;
const UNCOMMITTED_MAX: usize = 50;
const HINT_COMMITS: usize = 10;
const HINT_MAX_CHARS: usize = 500;
const NOTE_MAX_CHARS: usize = 160;
const FRICTION_MAX: usize = 3;

fn first_line(notes: &Value) -> String {
    let line = notes
        .as_str()
        .and_then(|s| s.split('\n').map(js::trim).find(|l| !l.is_empty()));
    line.map_or_else(String::new, |l| js::clip(l, NOTE_MAX_CHARS))
}

/// `Number(position) || 0`.
fn position(s: &Value) -> f64 {
    let v = &s["position"];
    let n = v
        .as_f64()
        .or_else(|| v.as_str().and_then(|s| js::trim(s).parse().ok()));
    n.filter(|n| !n.is_nan()).unwrap_or(0.0)
}

fn open_subtasks(task: &Value) -> Vec<Value> {
    let mut open: Vec<&Value> = items(&task["subtasks"])
        .iter()
        .filter(|s| {
            OPEN_STATUSES.iter().any(|st| s["status"] == *st) && !js::truthy(&s["deletedAt"])
        })
        .collect();
    open.sort_by(|a, b| position(a).total_cmp(&position(b)));
    open.into_iter()
        .map(|s| {
            let mut row = Map::new();
            for key in ["id", "title", "status"] {
                copy(&mut row, key, s, key);
            }
            row.insert("note".into(), first_line(&s["notes"]).into());
            row.into()
        })
        .collect()
}

/// Friction lines from the failed tool calls since the claim, grouped, most frequent first.
pub fn friction_from_calls(calls: &Value, since: &Value) -> Vec<String> {
    let from = if js::truthy(since) {
        since.as_str().and_then(js::date_parse)
    } else {
        Some(0)
    };
    let mut counts: Vec<(String, usize)> = Vec::new();
    for c in items(calls) {
        let at = c["at"].as_str().and_then(js::date_parse);
        if c["status"] != "error" || !matches!((at, from), (Some(at), Some(from)) if at >= from) {
            continue;
        }
        let name = if js::truthy(&c["summary"]) {
            format!("{} ({})", interp(c, "tool"), js::string(&c["summary"]))
        } else {
            interp(c, "tool")
        };
        match counts.iter_mut().find(|(n, _)| *n == name) {
            Some((_, n)) => *n += 1,
            None => counts.push((name, 1)),
        }
    }
    counts.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    counts
        .into_iter()
        .take(FRICTION_MAX)
        .map(|(name, n)| format!("{name} failed {n}x"))
        .collect()
}

/// What `build_draft` reads: `diff` of `git::diff_files`, `commits` of `git::commits_since`, `base` of
/// `git::resolve_base`, `unpushed` `None` = unknown.
pub struct Input<'a> {
    pub task: &'a Value,
    pub base: &'a Value,
    pub claimed_at: &'a Value,
    pub diff: &'a Value,
    pub commits: &'a [Value],
    pub uncommitted: &'a [Value],
    pub project_dod: &'a [Value],
    pub unpushed: Option<&'a [Value]>,
    pub tool_calls: &'a Value,
}

/// The handoff draft. `draft.changed` stays empty: the skill writes it.
pub fn build_draft(input: &Input) -> Map<String, Value> {
    let Input {
        task,
        base,
        diff,
        commits,
        uncommitted,
        ..
    } = *input;
    let mut paths: Vec<&str> = items(&diff["files"])
        .iter()
        .filter_map(|f| f["path"].as_str())
        .chain(items(&diff["untracked"]).iter().filter_map(Value::as_str))
        .collect();
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    paths.dedup();
    let files = &paths[..paths.len().min(FILES_MAX)];
    let open = open_subtasks(task);
    let open_criteria: Vec<Value> = items(&task["criteria"])
        .iter()
        .filter(|c| !js::truthy(&c["done"]))
        .map(|c| c["text"].clone())
        .collect();
    let dod = [items(&task["definitionOfDone"]), input.project_dod, &[][..]]
        .into_iter()
        .find(|list| !list.is_empty())
        .unwrap_or_default();
    let remaining: Vec<String> = open
        .iter()
        .map(|s| {
            let mut line = format!("- {} ({})", interp(s, "title"), interp(s, "status"));
            if js::truthy(&s["note"]) {
                line.push_str(&format!(": {}", js::string(&s["note"])));
            }
            line
        })
        .collect();
    let subjects: Vec<String> = commits
        .iter()
        .take(HINT_COMMITS)
        .map(|c| c["subject"].as_str().unwrap_or_default().to_owned())
        .collect();

    let mut out = Map::new();
    copy(&mut out, "taskId", task, "id");
    copy(&mut out, "title", task, "title");
    copy(&mut out, "status", task, "status");
    out.insert("claimedAt".into(), input.claimed_at.clone());
    let rest = json!({
        "base": base,
        "commits": &commits[..commits.len().min(COMMITS_MAX)],
        "diff": {
            "files": items(&diff["files"]).len(),
            "insertions": diff["insertions"],
            "deletions": diff["deletions"],
        },
        "files": files,
        "filesTruncated": paths.len() - files.len(),
        "uncommitted": &uncommitted[..uncommitted.len().min(UNCOMMITTED_MAX)],
        "uncommittedTruncated": uncommitted.len().saturating_sub(UNCOMMITTED_MAX),
        "openSubtasks": open,
        "openCriteria": open_criteria,
        "dod": dod,
        "dodRequired": !dod.is_empty(),
        "unpushed": input.unpushed.map(|u| &u[..u.len().min(COMMITS_MAX)]),
        "draft": {
            "changed": "",
            "changedHint": js::clip(&subjects.join("; "), HINT_MAX_CHARS),
            "files": files,
            "remaining": remaining.join("\n"),
            "followUps": [],
            "ownerActions": [],
            "notVerified": [],
            "friction": friction_from_calls(input.tool_calls, input.claimed_at),
        },
    });
    if let Value::Object(rest) = rest {
        out.extend(rest);
    }
    out
}
