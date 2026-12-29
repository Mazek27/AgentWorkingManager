//! Probe area of outbox.rs.

use std::cell::Cell;

use awm_client::{env, js, outbox};
use serde_json::{Value, json};

use crate::Outcome;

fn replay_name(r: outbox::Replay) -> &'static str {
    match r {
        outbox::Replay::Empty => "empty",
        outbox::Replay::Drained => "drained",
        outbox::Replay::Partial => "partial",
        outbox::Replay::Offline => "offline",
    }
}

/// `replayOutbox({maxEntries, budgetMs, clock})`; `clock` is the list of its readings, the last one repeats.
fn replay(opts: &Value) -> &'static str {
    let max = opts["maxEntries"].as_u64().map_or(25, |n| n as usize);
    let budget = opts["budgetMs"].as_i64().unwrap_or(2500);
    let reads = Cell::new(0);
    let clock = || match opts["clock"].as_array() {
        Some(list) => {
            let i = reads.replace(reads.get() + 1).min(list.len() - 1);
            list[i].as_i64().unwrap_or_default()
        }
        None => js::now_ms(),
    };
    replay_name(outbox::replay_outbox_with(max, budget, clock))
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let value = match name {
        "outboxPath" => outbox::outbox_path().into(),
        "outboxFailedPath" => outbox::outbox_failed_path().into(),
        "failedWritesLine" => outbox::failed_writes_line().into(),
        "outboxHasEntries" => outbox::outbox_has_entries().into(),
        "enqueue" => outbox::enqueue(&arg(0)).into(),
        "replayOutbox" => json!([
            outbox::outbox_replayed_this_run(),
            replay(&arg(0)),
            outbox::outbox_replayed_this_run()
        ]),
        // sendOrQueue(path, {method, body, agentId, sessionId}), as in JavaScript.
        "sendOrQueue" => {
            let init = arg(1);
            let s = |v: &Value| v.as_str().unwrap_or_default().to_owned();
            match outbox::send_or_queue(
                &s(&init["method"]),
                &s(&arg(0)),
                init["body"].clone(),
                &s(&init["agentId"]),
                &s(&init["sessionId"]),
            ) {
                Ok(outbox::Outcome::Sent(result)) => json!({"status": "sent", "result": result}),
                Ok(outbox::Outcome::Queued(reason)) => {
                    json!({"status": "queued", "reason": reason})
                }
                Err(e) => return Some(Err(e.to_string())),
            }
        }
        // [held, lock file there while held]
        "withOutboxLock" => outbox::with_outbox_lock(arg(0).as_i64().unwrap_or(250), |held| {
            let file = js::join(&[&env::awm_home(), "outbox.lock"]);
            json!([held, std::path::Path::new(&file).exists()])
        }),
        // Many writes one after the other from one process: how many were taken.
        "enqueueMany" => (0..arg(1).as_u64().unwrap_or_default())
            .filter(|i| {
                outbox::enqueue(&json!({
                    "method": "POST",
                    "path": "/api/tasks/t1/notes",
                    "body": {"text": format!("{}-{i}", js::string(&arg(0)))},
                }))
            })
            .count()
            .into(),
        "replayMany" => (0..arg(0).as_u64().unwrap_or_default())
            .map(|_| replay(&arg(1)))
            .collect(),
        _ => return None,
    };
    Some(Ok(Some(value)))
}
