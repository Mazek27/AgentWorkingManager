//! Human output of the CLI (`cli/format.ts`): one line per task, the status line, the task detail text.
//! Output is ASCII-only apart from user text (Windows consoles). Widths count `char`s (Node counts UTF-16 units;
//! they differ only for astral characters).

use awm_shared::model_a::{TaskCounts, TaskWithCounts};
use awm_shared::model_b::{ProjectWithCounts, TaskDetail};
use serde::Serialize;

pub const SHORT_ID_LENGTH: usize = 8;
/// Width of the task key column (`AWM-12`); longer keys push the line right.
pub const KEY_COLUMN: usize = 8;
pub const DEFAULT_COLUMNS: usize = 100;
const CLI_NOTE_ENTRIES: usize = 5;

/// A serde enum (`Status`, `SubtaskStatus`) as its wire string.
pub fn enum_str<T: Serialize>(v: &T) -> String {
    match serde_json::to_value(v) {
        Ok(serde_json::Value::String(s)) => s,
        _ => String::new(),
    }
}

pub fn short_id(id: &str) -> String {
    id.chars().take(SHORT_ID_LENGTH).collect()
}

fn pad_end(s: &str, width: usize) -> String {
    format!("{s:<width$}")
}

fn pad_start(s: &str, width: usize) -> String {
    format!("{s:>width$}")
}

/// Cuts `text` to `max` chars, ending in `...` when cut.
pub fn truncate(text: &str, max: usize) -> String {
    if max <= 3 {
        return text.chars().take(max).collect();
    }
    if text.chars().count() <= max {
        return text.to_string();
    }
    format!("{}...", text.chars().take(max - 3).collect::<String>())
}

/// Whitespace runs -> one space, trimmed (`text.replace(/\s+/g, ' ').trim()`).
pub fn one_line(text: &str) -> String {
    text.split(|c: char| c.is_whitespace() || c == '\u{feff}')
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// JS `trim()` of a block of text.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

pub fn agent_label(task: &TaskWithCounts) -> String {
    task.assigned_agent
        .as_ref()
        .map_or_else(|| "-".into(), |a| format!("@{}", a.name))
}

/// `[<key>]  <id8>  <status>  <done>/<total>  <@agent|->  <title>` (the key column only when the task has one), the
/// agent padded to `agent_width`, the title cut to fit `columns`.
pub fn task_line(task: &TaskWithCounts, columns: usize, agent_width: usize) -> String {
    let counts = format!("{}/{}", task.subtask_counts.done, task.subtask_counts.total);
    let agent = pad_end(&agent_label(task), agent_width);
    let flags: Vec<&str> = [
        task.orphaned.then_some("[orphaned]"),
        (!task.is_ready).then_some("[waiting]"),
        (task.open_questions > 0).then_some("[question]"),
    ]
    .into_iter()
    .flatten()
    .collect();
    let key = task
        .key
        .as_deref()
        .map_or_else(String::new, |k| format!("{}  ", pad_end(k, KEY_COLUMN)));
    let flags = if flags.is_empty() {
        String::new()
    } else {
        format!("{} ", flags.join(" "))
    };
    let head = format!(
        "{key}{}  {}  {}  {agent}  {flags}",
        pad_end(&short_id(&task.id), SHORT_ID_LENGTH),
        pad_end(&enum_str(&task.status), 11),
        pad_start(&counts, 5),
    );
    let room = columns.saturating_sub(head.chars().count() + 1).max(20);
    head + &truncate(&one_line(&task.title), room)
}

/// Counts in prompt order; zero parts omitted.
pub fn status_line(name: &str, c: &TaskCounts) -> String {
    let parts: Vec<String> = [
        (c.in_progress, "doing"),
        (c.in_review, "in review"),
        (c.todo, "todo"),
        (c.blocked, "blocked"),
    ]
    .into_iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, l)| format!("{n} {l}"))
    .collect();
    format!(
        "awm {name}: {}",
        if parts.is_empty() {
            "idle".into()
        } else {
            parts.join(", ")
        }
    )
}

pub fn project_status_line(p: &ProjectWithCounts) -> String {
    status_line(&p.project.name, &p.task_counts)
}

fn subtask_mark(status: &str) -> &'static str {
    match status {
        "todo" => " ",
        "in_progress" => "~",
        "done" => "x",
        "blocked" => "!",
        _ => "?",
    }
}

/// Multi-line human view of one task for `awm task show`.
pub fn task_detail_text(d: &TaskDetail) -> String {
    let task = &d.task;
    let mut lines: Vec<String> = vec![
        format!(
            "{}{}  {}  {}",
            task.key
                .as_deref()
                .map_or_else(String::new, |k| format!("{k}  ")),
            task.id,
            enum_str(&task.status),
            one_line(&task.title)
        ),
        format!(
            "assignee: {}{}",
            task.assigned_agent
                .as_ref()
                .map_or("-", |a| a.name.as_str()),
            if task.orphaned { " (orphaned)" } else { "" }
        ),
        format!(
            "subtasks: {}/{} done",
            task.subtask_counts.done, task.subtask_counts.total
        ),
    ];
    if let Some(a) = &task.archived_at {
        lines.push(format!("archived: {a}"));
    }
    if !d.blocked_by_tasks.is_empty() {
        let items: Vec<String> = d
            .blocked_by_tasks
            .iter()
            .map(|t| {
                format!(
                    "{} ({}) {}",
                    t.key.clone().unwrap_or_else(|| short_id(&t.id)),
                    enum_str(&t.status),
                    one_line(&t.title)
                )
            })
            .collect();
        lines.push(format!("blocked by: {}", items.join("; ")));
    }
    if task.open_questions > 0 {
        lines.push(format!("open questions: {}", task.open_questions));
    }
    if let Some(desc) = task.description.as_deref().filter(|d| !d.is_empty()) {
        lines.push(String::new());
        lines.push(trim(desc).to_string());
    }
    if !d.subtasks.is_empty() {
        lines.push(String::new());
        lines.push("Subtasks:".into());
        for s in &d.subtasks {
            lines.push(format!(
                "  [{}] {}  {}",
                subtask_mark(&enum_str(&s.status)),
                s.id,
                one_line(&s.title)
            ));
        }
    }
    if let Some(n) = d.notes.as_deref().filter(|n| !n.is_empty()) {
        lines.push(String::new());
        lines.push("Notes:".into());
        lines.push(trim(n).to_string());
    }
    let shown = &d.note_entries[d.note_entries.len().saturating_sub(CLI_NOTE_ENTRIES)..];
    if !shown.is_empty() {
        lines.push(String::new());
        lines.push(if d.note_entries_total > shown.len() as i64 {
            format!(
                "Note entries (newest {} of {}):",
                shown.len(),
                d.note_entries_total
            )
        } else {
            "Note entries:".into()
        });
        for e in shown {
            lines.push(format!(
                "  [{}] {}: {}",
                e.created_at,
                e.agent_name.as_deref().unwrap_or("human"),
                one_line(&e.body)
            ));
        }
    }
    if let Some(s) = &d.summary {
        lines.push(String::new());
        lines.push(format!("Handoff: {}", s.changed));
        let remaining = s.remaining_text();
        if !remaining.is_empty() {
            lines.push(format!("Remaining: {remaining}"));
        }
    }
    format!("{}\n", lines.join("\n"))
}
