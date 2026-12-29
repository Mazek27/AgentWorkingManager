//! The AWM header and context block of a delegated subagent's prompt (`plugin/scripts/lib/delegate.mjs`).

use serde_json::Value;

use crate::js;
use crate::subagent::{AGENT_ROLES, delegate_marker, normalize_role};

/// The subtask models the board knows.
pub const SUBTASK_MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];

/// Fixed rules of every brief.
pub const AGENT_RULES: &str = "Tools: unless loaded, load them with ONE ToolSearch before your first call: `select:Monitor` plus claim_task, get_task, add_subtasks, update_subtask, add_note, add_links, ask_human, wait_for_answer, update_criterion, update_task, release_task, each AWM name with the prefix your deferred list shows (`mcp__plugin_awm_awm__` or `mcp__awm__`).\n\
In a worktree: write files with Write / Edit (no heredocs), do not `cd`, one simple command per call.\n\
To wait: start a background command and use its completion notice, not `sleep` or `pgrep -f`.";

const DESCRIPTION_CAP: usize = 6000;
const NOTES_CAP: usize = 300;
const STEP_NOTES_CAP: usize = 3000;

fn role_duty(role: &str) -> &'static str {
    match role {
        "planner" => {
            "plan the work: break it down into subtasks (add_subtasks) and record decisions; write code only if the brief asks for it"
        }
        "implementer" => "implement the brief: change the code, run the tests, commit",
        "reviewer" => {
            "review the changes named in the brief and report findings; do not edit files unless the brief asks for fixes"
        }
        _ => "do what the brief asks",
    }
}

/// `${object.key}` in a template literal.
pub(crate) fn interp(object: &Value, key: &str) -> String {
    object
        .get(key)
        .map_or_else(|| "undefined".to_owned(), js::string)
}

/// `String(v ?? '')`.
pub(crate) fn or_empty(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::string(v)
    }
}

/// `String(v ?? '').replace(/\s+/g, ' ').trim()`.
pub(crate) fn clean(v: &Value) -> String {
    js::flat(&or_empty(v))
}

/// `clean(v)` in double quotes, its own `"` as `'`.
pub(crate) fn quoted(v: &Value) -> String {
    format!("\"{}\"", clean(v).replace('"', "'"))
}

/// The elements of an array, nothing for anything else.
pub(crate) fn items(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

/// The header of a delegated prompt. `task` = `{id, title}`, `subtask` = `{id, title, model}` or `Null`; `project`
/// = the AWM project name. The implementer role gets only the marker and the scope line unless `full`.
pub fn build_brief(
    task: &Value,
    subtask: &Value,
    role: &str,
    project: &str,
    full: bool,
) -> Result<String, String> {
    let r = normalize_role(role)
        .ok_or_else(|| format!("invalid role: {role} (one of {})", AGENT_ROLES.join(", ")))?;
    let step = js::truthy(subtask);
    let task_id = interp(task, "id");
    let marker_id = if js::truthy(&task["id"]) {
        task_id.clone()
    } else {
        String::new()
    };
    let subtask_id = if step {
        or_empty(&subtask["id"])
    } else {
        String::new()
    };
    // The message names the value as it is, also a missing one.
    let marker = delegate_marker(&marker_id, &subtask_id, r).map_err(|e| {
        if marker_id.is_empty() {
            format!("invalid task id: {task_id}")
        } else {
            e
        }
    })?;
    let sub_id = interp(subtask, "id");
    let model = match subtask["model"].as_str() {
        Some(m) if step && SUBTASK_MODELS.contains(&m) => format!(" (model {m})"),
        _ => String::new(),
    };
    let scope = if step {
        format!(
            "step subtask #{sub_id} {}{model} of AWM task #{task_id} {}",
            quoted(&subtask["title"]),
            quoted(&task["title"])
        )
    } else {
        format!("AWM task #{task_id} {}", quoted(&task["title"]))
    };
    if r == "implementer" && !full {
        return Ok(format!(
            "{marker}\n\nYou are the implementer for {scope}.\n\n{AGENT_RULES}"
        ));
    }
    let project = if project.is_empty() {
        String::new()
    } else {
        format!(", project {}", quoted(&project.into()))
    };
    let mut lines = vec![
        marker,
        String::new(),
        format!("You are the {r} for {scope}. Your job: {}.", role_duty(r)),
        "Report on the AWM board (MCP server `awm`; call its tools by their bare names):"
            .to_owned(),
        format!(
            "- Identity: the AWM plugin registers you with role {r} and tells you your agentId when you start. If it did not, call register_agent with a short name unique to you{project}, role \"{r}\" and the protocolVersion of your AWM instructions. Pass your agentId to every AWM call."
        ),
    ];
    if step {
        lines.push(format!("- Scope: work only on subtask {sub_id} of task {task_id}. Record progress and decisions with add_note (subtaskId {sub_id}) and changed files with add_links (subtaskId {sub_id}; the plugin links your commits). Do not change the status of task {task_id} or of other subtasks."));
        lines.push(format!("- Questions you cannot decide: ask_human on task {task_id} (subtaskId {sub_id}), then wait_for_answer."));
        lines.push(format!("- Finish: update_subtask {sub_id} status \"done\" (or \"blocked\" with a note saying why), then end with a short report: what changed, the files, what is left. The plugin records your final message on the subtask."));
    } else {
        lines.push(format!("- Start: claim_task {task_id}. Set each subtask \"in_progress\" before you work on it and \"done\" right after (update_subtask); add_subtasks when the plan grows. Do not claim or change other tasks."));
        lines.push(format!("- Commits: the plugin links them to task {task_id}; call add_links yourself only when it says it did not."));
        lines.push(format!(
            "- Questions you cannot decide: ask_human on task {task_id}, then wait_for_answer."
        ));
        lines.push(format!("- Finish: update_task {task_id} status \"done\" (or \"in_review\" when the project requires review) with summary {{changed, files, remaining}}: that handoff is what the orchestrator reads. If you stop early, release_task {task_id} with a note instead. End with a one-paragraph report."));
    }
    lines.push(String::new());
    lines.push(AGENT_RULES.to_owned());
    Ok(lines.join("\n"))
}

/// The subtask `id` of `task` as `{id, title, model}`, `Null` without an id.
pub fn pick_subtask(task: &Value, id: &str) -> Result<Value, String> {
    if id.is_empty() {
        return Ok(Value::Null);
    }
    let sub = items(&task["subtasks"])
        .iter()
        .find(|s| s["id"] == id)
        .ok_or_else(|| {
            format!(
                "subtask {id} is not a subtask of task {}",
                interp(task, "id")
            )
        })?;
    let mut picked = serde_json::Map::new();
    for key in ["id", "title"] {
        if let Some(v) = sub.get(key) {
            picked.insert(key.to_owned(), v.clone());
        }
    }
    let model = sub["model"].as_str().filter(|m| SUBTASK_MODELS.contains(m));
    picked.insert("model".to_owned(), model.into());
    Ok(picked.into())
}

/// `text.length > cap ? text.slice(0, cap).trimEnd() + note : text`.
fn cut(text: &str, cap: usize, note: &str) -> String {
    if js::len(text) > cap {
        format!(
            "{}{note}",
            js::slice(text, cap).trim_end_matches(js::is_space)
        )
    } else {
        text.to_owned()
    }
}

/// The context block of a prompt, so the subagent does not re-read the task: task-level without `subtask_id`, else
/// the step with its notes plus the criteria. `dod` = the project's `definitionOfDone`.
pub fn format_context(task: &Value, dod: &Value, subtask_id: &str) -> String {
    let subtasks = items(&task["subtasks"]);
    let mut out: Vec<String> = Vec::new();
    let criteria = |out: &mut Vec<String>| {
        let criteria = items(&task["criteria"]);
        if criteria.is_empty() {
            return;
        }
        out.push(String::new());
        out.push("### Acceptance criteria".to_owned());
        out.extend(criteria.iter().map(|c| {
            let done = if js::truthy(&c["done"]) {
                "done"
            } else {
                "open"
            };
            format!("- {}: {} [{done}]", interp(c, "id"), clean(&c["text"]))
        }));
    };
    let title = "## Context (do not re-read the task with get_task before starting)";
    let estimate = |s: &Value| (!s["estimate"].is_null()).then(|| js::string(&s["estimate"]));
    let model = |s: &Value| js::truthy(&s["model"]).then(|| js::string(&s["model"]));
    if !subtask_id.is_empty() {
        if let Some(sub) = subtasks.iter().find(|s| s["id"] == subtask_id) {
            out.extend([title.to_owned(), String::new()]);
            let estimate = estimate(sub).map_or_else(String::new, |e| format!(", estimate {e}"));
            let model = model(sub).map_or_else(String::new, |m| format!(", model {m}"));
            out.push(format!(
                "### Your step {}: {} ({}{estimate}{model})",
                interp(sub, "id"),
                clean(&sub["title"]),
                interp(sub, "status"),
            ));
            let notes = or_empty(&sub["notes"]);
            let notes = js::trim(&notes);
            if !notes.is_empty() {
                out.extend([String::new(), cut(notes, STEP_NOTES_CAP, "... (truncated)")]);
            }
        }
        criteria(&mut out);
        return out.join("\n");
    }
    out.extend([title.to_owned(), String::new()]);
    out.push(format!(
        "### Task {}: {}",
        interp(task, "id"),
        clean(&task["title"])
    ));
    let desc = or_empty(&task["description"]);
    let desc = js::trim(&desc);
    if !desc.is_empty() {
        let note = "\n... (truncated, get_task for the rest)";
        out.extend([String::new(), cut(desc, DESCRIPTION_CAP, note)]);
    }
    let dod = items(dod);
    if !dod.is_empty() {
        out.extend([String::new(), "### Definition of Done".to_owned()]);
        out.extend(
            dod.iter()
                .map(|d| format!("- {}: {}", interp(d, "id"), clean(&d["text"]))),
        );
    }
    criteria(&mut out);
    if !subtasks.is_empty() {
        out.extend([String::new(), "### Subtasks (plan order)".to_owned()]);
        for s in subtasks {
            let bits = [
                js::truthy(&s["status"]).then(|| js::string(&s["status"])),
                estimate(s).map(|e| format!("estimate {e}")),
                model(s).map(|m| format!("model {m}")),
            ];
            let bits: Vec<String> = bits.into_iter().flatten().collect();
            let notes = clean(&s["notes"]);
            let notes = if notes.is_empty() {
                String::new()
            } else {
                format!(" - notes: {}", cut(&notes, NOTES_CAP, "..."))
            };
            out.push(format!(
                "- {} [{}] {}{notes}",
                interp(s, "id"),
                bits.join(", "),
                clean(&s["title"])
            ));
        }
    }
    let answered: Vec<&Value> = items(&task["questions"])
        .iter()
        .filter(|q| js::truthy(&q["answer"]))
        .collect();
    if !answered.is_empty() {
        out.extend([String::new(), "### Answered questions".to_owned()]);
        out.extend(
            answered
                .iter()
                .map(|q| format!("- {} -> {}", clean(&q["question"]), clean(&q["answer"]))),
        );
    }
    out.join("\n")
}
