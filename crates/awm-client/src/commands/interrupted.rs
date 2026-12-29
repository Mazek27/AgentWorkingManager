//! `interrupted.mjs` (StopFailure): when a usage limit, login or billing problem stops the agent, a note on every
//! in_progress task it holds, at most one per task and error kind per hour.

use std::process::ExitCode;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::api::{Request, api};
use crate::env::debug;
use crate::identity::git_within;
use crate::outbox::send_or_queue;
use crate::state::{load_state, save_state};
use crate::subagent::{session_actor, text_of};
use crate::text::template;
use crate::{hook, js};

/// The StopFailure errors that stop the agent until a human acts.
const INTERRUPTING: [&str; 6] = [
    "rate_limit",
    "authentication_failed",
    "oauth_org_not_allowed",
    "billing_error",
    "account_on_hold",
    "verification_required",
];
const REPEAT_MS: i64 = 60 * 60 * 1000;

/// Changed or untracked paths in the checkout, `None` when git cannot tell.
fn dirty_count(cwd: &str) -> Option<usize> {
    let args = ["status", "--porcelain", "--untracked-files=normal"];
    let out = git_within(cwd, &args, Duration::from_millis(3000))?;
    Some(out.split('\n').filter(|l| !js::trim(l).is_empty()).count())
}

pub fn run() -> ExitCode {
    hook::run("interrupted", |input| {
        let error = text_of(input, "error");
        if !INTERRUPTING.contains(&error) {
            return Ok(());
        }
        let session_id = text_of(input, "session_id");
        let state = load_state(session_id);
        let actor = session_actor(input, &state);
        let Some(agent_id) = actor.agent_id.filter(|a| !a.is_empty()) else {
            return Ok(());
        };

        // The agent's in_progress tasks; without a project (or an unreachable board) its current task.
        let mut task_ids: Vec<String> = Vec::new();
        let project = js::get(&state, "projectId");
        if js::truthy(project) {
            let path = format!(
                "/api/projects/{}/tasks?agent={}&status=in_progress",
                js::encode_uri_component(&js::string(project)),
                js::encode_uri_component(&agent_id)
            );
            match api("GET", &path, Request::default()) {
                Ok(open) => {
                    let open = open.as_array().map(Vec::as_slice).unwrap_or_default();
                    task_ids = open.iter().map(|t| template(t.get("id"))).collect();
                }
                Err(err) => debug(format_args!("list tasks failed: {err}")),
            }
        }
        if task_ids.is_empty()
            && let Some(current) = actor.task_id.filter(|t| !t.is_empty())
        {
            task_ids.push(current);
        }
        if task_ids.is_empty() {
            return Ok(());
        }

        let now = js::now_ms();
        let mut noted = js::get(&state, "interruptNoted")
            .as_object()
            .cloned()
            .unwrap_or_default();
        task_ids.retain(|id| {
            js::get(&noted, &format!("{id}:{error}"))
                .as_str()
                .and_then(js::date_parse)
                .is_none_or(|at| now - at >= REPEAT_MS)
        });
        if task_ids.is_empty() {
            return Ok(());
        }

        let dirty = dirty_count(&super::cwd_of(input));
        let place = match text_of(input, "cwd") {
            "" => String::new(),
            cwd => format!(" in {cwd}"),
        };
        let at = js::to_iso(now);
        let subagent = if actor.in_subagent { " (subagent)" } else { "" };
        let files = dirty.map_or(String::new(), |n| {
            format!(" Uncommitted files{place}: {n}.")
        });
        let text = format!(
            "Interrupted by {error} at {at}{subagent}.{files} Next session: /awm:awm-resume --recover (re-claim or \
             release this task, commit the work first)."
        );
        for id in task_ids {
            let path = format!("/api/tasks/{}/notes", js::encode_uri_component(&id));
            match send_or_queue(
                "POST",
                &path,
                json!({ "text": text }),
                &agent_id,
                session_id,
            ) {
                Ok(_) => {
                    noted.insert(format!("{id}:{error}"), at.clone().into());
                }
                Err(err) => debug(format_args!("note {id} failed: {err}")),
            }
        }
        save_state(
            session_id,
            Map::from_iter([
                ("interruptNoted".to_owned(), Value::Object(noted)),
                ("interruptedAt".to_owned(), at.into()),
            ]),
        )?;
        Ok(())
    })
}
