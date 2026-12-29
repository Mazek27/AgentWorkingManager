//! `test-result.mjs`: PostToolUse / PostToolUseFailure on Bash / PowerShell. After a shell command that runs tests,
//! the runner's summary becomes a note on the board, and the session remembers it as `lastTestRun` (push-gate reads
//! it) and as Definition-of-Done evidence. A failed command is always red.

use std::process::ExitCode;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use super::cwd_of;
use crate::api::{Request, api};
use crate::env::debug;
use crate::hook::{self, emit};
use crate::js;
use crate::outbox::send_or_queue;
use crate::park::{Mapping, Redactor};
use crate::settings::read_repo_settings;
use crate::state::{load_state, load_subtask_timers, save_state};
use crate::subagent::{Actor, light_agent_type, session_actor, text_of};
use crate::test_parsers::{
    detect_runner, format_note, format_summary, is_green, parse_compile_failure, parse_test_output,
};
use crate::text::output_text;

/// GET task + GET project + the note (+ an outbox replay) stay inside the hook's 10 s timeout (hooks.json).
const FETCH_TIMEOUT_MS: u64 = 2000;
const RED_AFTER_GREEN: &str = "Warning: tests failed after a green run.";
/// Definition-of-Done items with a word starting with one of these (or a `dodAutoConfirm` entry) are evidenced by
/// green tests.
const DOD_KEYWORDS: [&str; 1] = ["test"];

/// The command's output: `error` for PostToolUseFailure; else `stdout` and `stderr` of the Bash response (jest prints
/// to stderr), and `output_text` only for other response shapes.
fn command_output(input: &Value) -> String {
    if input["hook_event_name"] == "PostToolUseFailure" {
        return input["error"].as_str().unwrap_or_default().to_owned();
    }
    let resp = &input["tool_response"];
    let streams = [resp["stdout"].as_str(), resp["stderr"].as_str()];
    if streams.iter().any(Option::is_some) {
        let parts: Vec<&str> = streams
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect();
        return parts.join("\n");
    }
    // `get`: an absent response is JavaScript's undefined, which reads like null.
    output_text(resp)
}

/// GET with the short timeout; `None` on any failure.
fn fetch(path: &str) -> Option<Value> {
    let request = Request {
        timeout_ms: FETCH_TIMEOUT_MS,
        ..Request::default()
    };
    api("GET", path, request)
        .map_err(|e| debug(format_args!("test-result: GET {path} failed: {e}")))
        .ok()
        .filter(js::truthy)
}

/// The subtask the note goes to: the subagent's, else the task's first in_progress subtask, else none (the task).
fn target_subtask(
    actor: &Actor,
    task: Option<&Value>,
    session_id: &str,
    state: &Map<String, Value>,
) -> Option<Value> {
    if let Some(id) = actor.subtask_id.as_deref().filter(|id| !id.is_empty()) {
        return Some(id.into());
    }
    let Some(task) = task else {
        return last_running_subtask(session_id, state);
    };
    task["subtasks"]
        .as_array()?
        .iter()
        .find(|s| s["status"] == "in_progress" && js::truthy(&s["id"]))
        .map(|s| s["id"].clone())
}

/// The task fetch failed: the step this session set in_progress most recently (its subtask timers).
fn last_running_subtask(session_id: &str, state: &Map<String, Value>) -> Option<Value> {
    let mut best: Option<(i64, String)> = None;
    for (id, timer) in load_subtask_timers(session_id, Some(state), js::now_ms()) {
        if let Some(at) = timer["startedAt"].as_str().and_then(js::date_parse)
            && best.as_ref().is_none_or(|(best_at, _)| at >= *best_at)
        {
            best = Some((at, id));
        }
    }
    best.map(|(_, id)| id.into()).filter(js::truthy)
}

/// A word starts where no letter, digit or `_` precedes; the case does not matter.
// shortcut: `is_alphanumeric` also counts a few marks that `\p{L}\p{N}` does not (Indic vowel signs).
fn has_word_start(text: &str, keyword: &str) -> bool {
    // Unicode simple case folding, as the `iu` flags of a regex: one character for one.
    let fold = |c: char| {
        let one = |mut it: std::vec::IntoIter<char>, or: char| match (it.next(), it.next()) {
            (Some(c), None) => c,
            _ => or,
        };
        let upper = one(c.to_uppercase().collect::<Vec<_>>().into_iter(), c);
        one(upper.to_lowercase().collect::<Vec<_>>().into_iter(), upper)
    };
    let text: Vec<char> = text.chars().map(fold).collect();
    let keyword: Vec<char> = keyword.chars().map(fold).collect();
    (0..text.len()).any(|i| {
        text[i..].starts_with(&keyword)
            && (i == 0 || !(text[i - 1].is_alphanumeric() || text[i - 1] == '_'))
    })
}

/// Ids of the DoD items with a word starting with a keyword (`test` matches "Tests", not "latest").
fn match_dod_items(items: &[Value], keywords: &[&str]) -> Vec<Value> {
    items
        .iter()
        .filter(|i| {
            js::truthy(&i["id"])
                && i["text"].as_str().is_some_and(|text| {
                    keywords
                        .iter()
                        .any(|k| !k.is_empty() && has_word_start(text, k))
                })
        })
        .map(|i| i["id"].clone())
        .collect()
}

/// True when the hook may write the session's test state: the orchestrator itself, or the awm:test-runner agent
/// working for it.
fn owns_session_state(input: &Value, actor: &Actor) -> bool {
    !actor.in_subagent
        || (actor.subtask_id.as_deref().is_none_or(str::is_empty)
            && light_agent_type(text_of(input, "agent_type")) == Some("awm:test-runner"))
}

fn task_of(actor: &Actor) -> Option<&str> {
    actor.task_id.as_deref().filter(|id| !id.is_empty())
}

fn save(session_id: &str, patch: Value) -> std::io::Result<()> {
    let Value::Object(patch) = patch else {
        return Ok(());
    };
    save_state(session_id, patch)?;
    Ok(())
}

/// An object as it is, `null` when empty (which deletes the state key).
fn or_null(map: Map<String, Value>) -> Value {
    if map.is_empty() {
        Value::Null
    } else {
        Value::Object(map)
    }
}

/// Drops the current task's `dodEvidence` entry (outside a subagent only).
fn clear_evidence(session_id: &str, input: &Value) -> std::io::Result<()> {
    let state = load_state(session_id);
    let actor = session_actor(input, &state);
    let Some(task_id) = task_of(&actor).filter(|_| owns_session_state(input, &actor)) else {
        return Ok(());
    };
    let Some(mut rest) = js::get(&state, "dodEvidence").as_object().cloned() else {
        return Ok(());
    };
    if rest.shift_remove(task_id).is_none() {
        return Ok(());
    }
    save(session_id, json!({ "dodEvidence": or_null(rest) }))
}

/// `/^Exit code (\d+)/`.
fn exit_code_of(error: &str) -> Option<String> {
    let re = Regex::new(r"^Exit code (\d+)").expect("a valid pattern");
    Some(re.captures(error)?[1].to_owned())
}

pub fn run() -> ExitCode {
    hook::run("test-result", |input| {
        let session_id = text_of(input, "session_id");
        let event = text_of(input, "hook_event_name");
        if session_id.is_empty() || !matches!(event, "PostToolUse" | "PostToolUseFailure") {
            return Ok(());
        }
        let tool = &input["tool_name"];
        if js::truthy(tool) && !matches!(tool.as_str(), Some("Bash" | "PowerShell")) {
            return Ok(());
        }
        let command_failed = event == "PostToolUseFailure";
        if command_failed && input["is_interrupt"] == true {
            return Ok(());
        }
        let runner = detect_runner(input["tool_input"]["command"].as_str().unwrap_or_default());
        if runner.is_empty() {
            return Ok(());
        }
        let output = command_output(input);
        // A cargo / go compile failure has no summary: it is still a red run.
        let parsed = parse_test_output(&output).or_else(|| {
            command_failed
                .then(|| parse_compile_failure(&output, runner))
                .flatten()
        });
        let Some(run) = parsed else {
            // A test command that failed without a summary (crashed, compile error) leaves no evidence standing.
            if command_failed {
                clear_evidence(session_id, input)?;
            }
            return Ok(());
        };

        let state = load_state(session_id);
        let actor = session_actor(input, &state);
        let Some(task_id) = task_of(&actor) else {
            return Ok(());
        };
        // A failed command is always a verdict (red, also at 0 passed / 0 failed: the run crashed); a passed one is
        // neither green nor red when nothing ran (only skipped, --passWithNoTests).
        let verdict = command_failed || run.passed > 0 || run.failed > 0;
        let ok = verdict && !command_failed && is_green(&run);
        let exit_text = if command_failed && run.failed == 0 {
            let code = exit_code_of(input["error"].as_str().unwrap_or_default());
            format!("; exit code {}", code.as_deref().unwrap_or("non-zero"))
        } else {
            String::new()
        };
        let summary = format!("{}{exit_text}", format_summary(&run));
        let at = js::to_iso(js::now_ms());
        // Session state belongs to the orchestrator: a subagent's run only leaves its note.
        let record = verdict && owns_session_state(input, &actor);
        let prev = js::get(&state, "lastTestRun");
        let red_after_green = record && !ok && prev["taskId"] == task_id && prev["ok"] == true;

        let task = if actor.subtask_id.as_deref().is_some_and(|id| !id.is_empty()) {
            None
        } else {
            fetch(&format!("/api/tasks/{}", js::encode_uri_component(task_id)))
        };
        let subtask = target_subtask(&actor, task.as_ref(), session_id, &state);
        // On purpose not in test-result.mjs: the names of failed tests are masked for the board, before `format_note`
        // clips them. The rest of the note is counts.
        let agent_id = actor.agent_id.as_deref().unwrap_or_default();
        let known = Mapping {
            session_id: Some(session_id.to_owned()),
            secrets: js::text(js::get(&state, "agentSecret"))
                .into_iter()
                .map(str::to_owned)
                .collect(),
            ..Mapping::default()
        };
        let mask = Redactor::new(agent_id, &known);
        let mut safe = run.clone();
        for name in &mut safe.failures {
            // A compile failure is a line of any program, not the name of a test.
            *name = if name.starts_with("build failed: ") {
                mask.redact(name)
            } else {
                mask.redact_name(name)
            };
        }
        let note = format_note(&safe);
        let rest = note.find('\n').map_or("", |i| &note[i..]);
        let warning = if red_after_green {
            format!("{RED_AFTER_GREEN}\n")
        } else {
            String::new()
        };
        let text = format!("{warning}{summary}{rest}");
        let body = match subtask {
            Some(id) => json!({ "text": text, "subtaskId": id }),
            None => json!({ "text": text }),
        };
        if let Err(e) = send_or_queue(
            "POST",
            &format!("/api/tasks/{}/notes", js::encode_uri_component(task_id)),
            body,
            agent_id,
            session_id,
        ) {
            debug(format_args!("test-result: note not sent: {e}"));
        }
        if !record {
            return Ok(());
        }

        let mut context = String::new();
        // Per-task write of one entry: set or delete (`Null`), applied to the evidence as stored at write time.
        let mut update: Option<Value> = None;
        if ok {
            let project_id = task
                .as_ref()
                .map(|t| &t["projectId"])
                .filter(|v| js::truthy(v))
                .unwrap_or_else(|| js::get(&state, "projectId"));
            let project = js::truthy(project_id)
                .then(|| {
                    let id = js::encode_uri_component(&js::string(project_id));
                    fetch(&format!("/api/projects/{id}"))
                })
                .flatten();
            // DoD unknown (server down): the previous evidence stays as it is.
            if let Some(items) = project
                .as_ref()
                .and_then(|p| p["definitionOfDone"].as_array())
            {
                let settings = read_repo_settings(&cwd_of(input));
                let mut keywords = DOD_KEYWORDS.to_vec();
                if let Some(extra) = js::get(&settings, "dodAutoConfirm").as_array() {
                    keywords.extend(extra.iter().filter_map(Value::as_str));
                }
                let ids = match_dod_items(items, &keywords);
                update = Some(Value::Null);
                if !ids.is_empty() {
                    let refs: Vec<String> = ids
                        .iter()
                        .map(|id| format!("#{}", js::string(id)))
                        .collect();
                    context = format!(
                        "AWM: tests green ({summary}). Definition-of-Done item(s) {} can be confirmed via \
                         dodConfirmed when you finish the task.",
                        refs.join(", ")
                    );
                    update = Some(json!({ "itemIds": ids, "at": at, "summary": summary }));
                }
            }
        } else {
            update = Some(Value::Null);
        }
        // Re-read the state: a parallel test run may have written its own task's entry while this one was fetching.
        let mut evidence = load_state(session_id)
            .get("dodEvidence")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        match update {
            Some(Value::Null) => {
                evidence.shift_remove(task_id);
            }
            Some(entry) => {
                evidence.insert(task_id.to_owned(), entry);
            }
            None => {}
        }
        save(
            session_id,
            json!({
                "lastTestRun": { "taskId": task_id, "ok": ok, "at": at, "summary": summary },
                "dodEvidence": or_null(evidence),
            }),
        )?;
        if !context.is_empty() {
            emit(&json!({
                "hookSpecificOutput": { "hookEventName": event, "additionalContext": context },
            }));
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dod_keywords_match_word_starts_in_any_case() {
        let items = json!([
            { "id": "a", "text": "Tests pass" },
            { "id": "b", "text": "latest build" },
            { "id": "c", "text": "Łączenie gałęzi" },
            { "id": "d", "text": "run_test" },
            { "id": "", "text": "test" },
            { "id": "e", "text": "(TEST) e2e" },
        ]);
        let ids = match_dod_items(items.as_array().unwrap(), &["test", "łączenie", ""]);
        assert_eq!(ids, ["a", "c", "e"]);
    }
}
