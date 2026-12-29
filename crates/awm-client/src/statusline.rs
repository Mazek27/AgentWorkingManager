//! The text of the statusline segment (`plugin/statusline/format.mjs`). Pure.

use serde_json::Value;

use crate::js;
use crate::text::AGENT_STALE_AFTER_MS;

const TITLE_MAX: usize = 40;
const MIN_MS: f64 = 60_000.0;

/// `String(v ?? '')` on one line.
fn flatten(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::flat(&js::string(v).replace(char::is_control, " "))
    }
}

/// At most `max` code points: longer text is cut and ends in `ellipsis`.
fn clip(text: String, max: usize, ellipsis: &str) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let keep = max - ellipsis.chars().count();
    text.chars().take(keep).chain(ellipsis.chars()).collect()
}

/// `stale in <m> min` (rounded up) or `stale` (staleAt set, unparseable time, or no time left).
fn stale_label(agent: &Value, now: i64) -> String {
    let seen = agent["lastSeenAt"].as_str().and_then(js::date_parse);
    let minutes =
        seen.map(|seen| ((seen + AGENT_STALE_AFTER_MS - now) as f64 / MIN_MS).ceil() as i64);
    match minutes {
        Some(m) if m > 0 && !js::truthy(&agent["staleAt"]) => format!("stale in {m} min"),
        _ => "stale".to_owned(),
    }
}

/// `AWM ▸ <title> · <done>/<total> · ?<open questions> · <holder>`; a falsy `task` gives `AWM ▸ no task`.
pub fn format_segment(task: &Value, agent_id: &Value, now: i64, ascii: bool) -> String {
    let head = if ascii { "AWM > " } else { "AWM ▸ " };
    if !js::truthy(task) {
        return format!("{head}no task");
    }
    let ellipsis = if ascii { "..." } else { "…" };
    let mut parts = vec![clip(flatten(&task["title"]), TITLE_MAX, ellipsis)];
    let counts = &task["subtaskCounts"];
    if counts["total"].as_f64().is_some_and(|total| total > 0.0) {
        let done = match &counts["done"] {
            Value::Null => "0".to_owned(),
            done => js::string(done),
        };
        parts.push(format!("{done}/{}", js::string(&counts["total"])));
    }
    let questions = &task["openQuestions"];
    if questions.as_f64().is_some_and(|q| q > 0.0) {
        parts.push(format!("?{}", js::string(questions)));
    }
    let holder = &task["assignedAgent"];
    if js::truthy(holder) {
        if js::truthy(agent_id) && &holder["id"] == agent_id {
            parts.push(stale_label(holder, now));
        } else {
            parts.push(format!("held by {}", flatten(&holder["name"])));
        }
    }
    format!("{head}{}", parts.join(if ascii { " | " } else { " · " }))
}
