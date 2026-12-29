//! One desktop toast for the awm-ask skill (`plugin/scripts/awm-notify.mjs`). With `--task` / `--question` the text is
//! read from the board, so no free text is on a command line.

use std::process::ExitCode;

use serde_json::{Value, json};

use crate::cli::{self, CliError, usage};
use crate::toast::show_toast;
use crate::{env, js};

const USAGE: &str = "usage: node awm-notify.mjs (--task <id> --question <id> | --title <text> --message <text>) [--awm-url <url>]";

/// `(title, body)` for question `question_id` of the task.
fn question_toast(task_id: &str, task: &Value, question_id: &str) -> Option<(String, String)> {
    let q = task["questions"]
        .as_array()?
        .iter()
        .find(|q| q["id"].as_str() == Some(question_id))?;
    let question = q["question"].as_str()?;
    let options = match q["options"].as_array() {
        Some(list) if !list.is_empty() => {
            let list: Vec<String> = list
                .iter()
                .map(|o| {
                    if o.is_null() {
                        String::new()
                    } else {
                        js::string(o)
                    }
                })
                .collect();
            format!(" [{}]", list.join(" / "))
        }
        _ => String::new(),
    };
    Some((
        format!("AWM: question on #{task_id}"),
        format!("{question}{options}"),
    ))
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(
        argv,
        &["title", "message", "task", "question", "awm-url"],
        &[],
    )?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    let (task, question) = (args.get("task"), args.get("question"));
    let (title, message) = (args.get("title"), args.get("message"));
    let by_question = task.is_some() || question.is_some();
    if by_question && (title.is_some() || message.is_some()) {
        return Err(usage(
            "use either --task/--question or --title/--message, not both",
        ));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let shown = if by_question {
        let task = task.ok_or_else(|| usage("--task is required with --question"))?;
        let question = question.ok_or_else(|| usage("--question is required with --task"))?;
        env::var("AWM_NOTIFY") != "0"
            // Server down or task unknown: the question is on the board either way.
            && cli::fetch_task(task, cli::FETCH_TIMEOUT_MS)
                .ok()
                .and_then(|t| question_toast(task, &t, question))
                .is_some_and(|(title, body)| show_toast(&title, &body))
    } else {
        let title = title.ok_or_else(|| usage("--title is required"))?;
        let message = message.ok_or_else(|| usage("--message is required"))?;
        show_toast(title, message)
    };
    Ok(json!({ "shown": shown }))
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-notify", USAGE, body)
}
