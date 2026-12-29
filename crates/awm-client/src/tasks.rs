//! The counts summary and the rows of a task list (`plugin/scripts/lib/tasks.mjs`).

use serde_json::Value;

use crate::delegate::{clean, interp, or_empty};
use crate::js;

pub const DEFAULT_LIMIT: f64 = 20.0;
const TOP: usize = 8;
const STATUSES: [&str; 5] = ["todo", "in_progress", "blocked", "in_review", "done"];

/// `text` on one line, cut to `max` UTF-16 units.
fn cut(text: &Value, max: usize) -> String {
    js::clip(&clean(text), max)
}

/// `name: a 3, b 2, +k more (n tasks)`; `order` fixes the order, else the largest groups come first.
fn group(name: &str, tasks: &[Value], key_of: impl Fn(&Value) -> Value, order: &[&str]) -> String {
    let mut counts: Vec<(Value, usize)> = Vec::new();
    for t in tasks {
        let key = key_of(t);
        match counts.iter_mut().find(|(k, _)| *k == key) {
            Some((_, n)) => *n += 1,
            None => counts.push((key, 1)),
        }
    }
    if order.is_empty() {
        counts.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    } else {
        // `indexOf`: an unknown key (-1) comes first.
        counts.sort_by_key(|(k, _)| order.iter().position(|o| k == o).map_or(0, |i| i + 1));
    }
    let mut parts: Vec<String> = counts
        .iter()
        .take(TOP)
        .map(|(key, n)| format!("{} {n}", cut(key, 30)))
        .collect();
    let rest = counts.get(TOP..).unwrap_or_default();
    if !rest.is_empty() {
        let tasks: usize = rest.iter().map(|(_, n)| n).sum();
        parts.push(format!("+{} more ({tasks} tasks)", rest.len()));
    }
    let parts = parts.join(", ");
    format!("{name}: {}", if parts.is_empty() { "-" } else { &parts })
}

fn header(project: &Value, archived: bool) -> String {
    let archived = if archived {
        "included"
    } else {
        "excluded, use --archived"
    };
    format!(
        "project {} (done included; archived {archived})",
        cut(&project["name"], 40)
    )
}

/// `v || fallback`.
fn or(v: &Value, fallback: &str) -> Value {
    if js::truthy(v) {
        v.clone()
    } else {
        fallback.into()
    }
}

pub fn render_counts(
    project: &Value,
    tasks: &[Value],
    milestones: &[Value],
    archived: bool,
) -> String {
    let milestone = |t: &Value| {
        let id = &t["milestoneId"];
        if !js::truthy(id) {
            return "none".into();
        }
        let named = milestones.iter().rev().find(|m| m["id"] == *id);
        match named {
            Some(m) if js::truthy(&m["name"]) => m["name"].clone(),
            _ => id.clone(),
        }
    };
    [
        header(project, archived),
        format!("total: {}", tasks.len()),
        group("status", tasks, |t| t["status"].clone(), &STATUSES),
        group(
            "priority",
            tasks,
            |t| or(&t["priority"], "none"),
            &["p0", "p1", "p2", "p3", "none"],
        ),
        group("milestone", tasks, milestone, &[]),
        group(
            "assignee",
            tasks,
            |t| or(&t["assignedAgent"]["name"], "none"),
            &[],
        ),
    ]
    .join("\n")
}

/// Tasks of `assignee`: an agent name (case-insensitive) or id, or `none` for unassigned ones.
pub fn by_assignee(tasks: &[Value], assignee: Option<&str>) -> Vec<Value> {
    let Some(assignee) = assignee else {
        return tasks.to_vec();
    };
    let want = assignee.to_lowercase();
    let matches = |t: &&Value| {
        let agent = &t["assignedAgent"];
        if want == "none" {
            return !js::truthy(agent);
        }
        agent["id"] == assignee
            || agent["name"]
                .as_str()
                .is_some_and(|n| n.to_lowercase() == want)
    };
    tasks.iter().filter(matches).cloned().collect()
}

pub fn render_list(project: &Value, tasks: &[Value], limit: f64, archived: bool) -> String {
    let rows: Vec<String> = tasks
        .iter()
        .take(limit as usize)
        .map(|t| {
            let key = if js::truthy(&t["key"]) {
                js::string(&t["key"])
            } else {
                or_empty(&t["id"])
            };
            let priority = or(&t["priority"], "-");
            [
                key,
                or_empty(&t["status"]),
                js::string(&priority),
                cut(&or(&t["assignedAgent"]["name"], "-"), 16),
                cut(&t["title"], 45),
            ]
            .join(" | ")
        })
        .collect();
    let mut out = vec![
        header(project, archived),
        format!("shown {} of {}", rows.len(), tasks.len()),
    ];
    out.extend(rows);
    out.join("\n")
}

/// `project.id` as it goes into a path: `encodeURIComponent`.
pub fn path_id(project: &Value) -> String {
    js::encode_uri_component(&interp(project, "id"))
}
