//! Probe area of toast.rs, transcript_digest.rs, task_key.rs and tool_trace.rs.

use awm_client::{task_key, toast, tool_trace, transcript_digest};
use serde_json::{Value, json};

use crate::Outcome;

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let strings = |i: usize| -> Vec<String> {
        let list = args.get(i).and_then(Value::as_array);
        list.into_iter()
            .flatten()
            .map(|v| v.as_str().unwrap_or_default().to_owned())
            .collect()
    };
    let value = match name {
        "toastText" => {
            let (title, body) = toast::toast_text(s(0), s(1));
            json!({"title": title, "body": body})
        }
        "toastCommand" => toast::toast_command(s(0), s(1), s(2)).map_or(Value::Null, |c| {
            let env: serde_json::Map<String, Value> = c
                .env
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.into()))
                .collect();
            json!({"command": c.command, "args": c.args, "env": env})
        }),
        "digest" => {
            let d = transcript_digest::digest(&strings(0));
            json!({
                "toolCalls": d.tool_calls,
                "edits": d.edits,
                "bashCommits": d.bash_commits,
                "awmCalls": d.awm_calls,
                "todoWrites": d.todo_writes,
                "uncommittedEdits": d.uncommitted_edits,
                "since": d.since,
            })
        }
        "fileList" => transcript_digest::file_list(&strings(0), s(1)).into(),
        "findTaskKeys" => task_key::find_task_keys(s(0)).into(),
        "summarize" => tool_trace::summarize(s(0), args.get(1).unwrap_or(&Value::Null)).into(),
        "commandVerb" => tool_trace::command_verb(s(0)).into(),
        "traceRecord" => {
            tool_trace::trace_record(args.first().unwrap_or(&Value::Null)).unwrap_or_default()
        }
        "startRecord" => {
            tool_trace::start_record(args.first().unwrap_or(&Value::Null)).unwrap_or_default()
        }
        "isDue" => {
            let records = args.first().and_then(Value::as_array);
            tool_trace::is_due(records.map_or(&[][..], Vec::as_slice)).into()
        }
        _ => return None,
    };
    Some(Ok(Some(value)))
}
