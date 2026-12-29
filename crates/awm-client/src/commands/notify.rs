//! `notify.mjs` (Notification): one desktop toast per open question to the human on the session's current task.

use std::process::ExitCode;

use serde_json::{Map, Value};

use crate::api::{Request, api};
use crate::settings::hook_enabled;
use crate::state::{load_state, save_state};
use crate::subagent::text_of;
use crate::text::template;
use crate::toast::show_toast;
use crate::{hook, js};

const TOASTED_MAX: usize = 20;

pub fn run() -> ExitCode {
    hook::run("notify", |input| {
        if !hook_enabled(&super::cwd_of(input), "notify") {
            return Ok(());
        }
        let session = text_of(input, "session_id");
        if session.is_empty() {
            return Ok(());
        }
        let state = load_state(session);
        let task_id = js::get(&state, "taskId");
        if !js::truthy(task_id) {
            return Ok(());
        }
        let task_id = js::string(task_id);

        // Errors (server down, task gone) end here.
        let path = format!(
            "/api/tasks/{}?activityLimit=0",
            js::encode_uri_component(&task_id)
        );
        let task = api("GET", &path, Request::default())?;
        let mut toasted = js::get(&state, "toastedQuestionIds")
            .as_array()
            .cloned()
            .unwrap_or_default();
        // Newest first.
        let Some(question) = task["questions"].as_array().and_then(|all| {
            all.iter().find(|q| {
                q["status"] == "open" && !q.get("id").is_some_and(|id| toasted.contains(id))
            })
        }) else {
            return Ok(());
        };

        let options = match question["options"].as_array() {
            Some(options) if !options.is_empty() => {
                let names: Vec<String> = options
                    .iter()
                    .map(|o| match o {
                        Value::Null => String::new(),
                        o => template(Some(o)),
                    })
                    .collect();
                format!(" [{}]", names.join(" / "))
            }
            _ => String::new(),
        };
        show_toast(
            &format!("AWM: input needed on #{task_id}"),
            &format!("{}{options}", template(question.get("question"))),
        );
        toasted.push(question["id"].clone());
        toasted.drain(..toasted.len().saturating_sub(TOASTED_MAX));
        save_state(
            session,
            Map::from_iter([("toastedQuestionIds".to_owned(), toasted.into())]),
        )?;
        Ok(())
    })
}
