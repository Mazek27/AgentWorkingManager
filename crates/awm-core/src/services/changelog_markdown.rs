//! Port of `services/changelog-markdown.ts`: the Markdown changelog (CONTRACT "Changelog export"), grouped by completion
//! day (UTC), newest first. Pure and deterministic (no `generatedAt`), `\n` line endings, ends with a newline.
//! Byte-identity with Node is checked against `golden/changelog-markdown.json` (`golden/changelog-markdown-record.mjs`).

use crate::webhooks::js::prefix16;
use awm_shared::model_c::{ChangelogEntry, ProjectChangelog};

/// Commit SHAs are shown abbreviated to this many hex chars.
pub const SHORT_SHA_LENGTH: usize = 7;

/// JS `n.toFixed(digits)` for a non-negative amount: Rust rounds an exact tie (`0.125`) to even, JS up.
pub(crate) fn to_fixed(n: f64, digits: usize) -> String {
    let long = format!("{n:.30}");
    let tie = long.split_once('.').is_some_and(|(_, f)| {
        f.len() > digits
            && f[digits..].starts_with('5')
            && f[digits + 1..].bytes().all(|b| b == b'0')
    });
    if tie {
        format!("{:.digits$}", n + 10f64.powi(-(digits as i32 + 3)))
    } else {
        format!("{n:.digits$}")
    }
}

/// `$0.0123` under $1, `$12.34` from $1.
fn usd(n: f64) -> String {
    if n < 1.0 {
        format!("${}", to_fixed(n, 4))
    } else {
        format!("${}", to_fixed(n, 2))
    }
}

fn plural(n: u64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// Escapes characters that would break the `**title**` emphasis.
fn escape_title(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    for c in title.chars() {
        if c == '\\' || c == '*' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// A bound for the header: the date when it is a whole UTC day boundary, else the ISO time without millis.
fn format_bound(iso: &str, end: bool) -> String {
    if (!end && iso.ends_with("T00:00:00.000Z")) || (end && iso.ends_with("T23:59:59.999Z")) {
        return prefix16(iso, 10).to_string();
    }
    match iso.strip_suffix(".000Z") {
        Some(rest) => format!("{rest}Z"),
        None => iso.to_string(),
    }
}

fn range_text(c: &ProjectChangelog) -> String {
    let since = c
        .since
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| format_bound(s, false));
    let until = c
        .until
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| format_bound(s, true));
    match (since, until) {
        (Some(s), Some(u)) => format!("Completed {s} to {u}"),
        (Some(s), None) => format!("Completed since {s}"),
        (None, Some(u)) => format!("Completed through {u}"),
        (None, None) => "Completed (all time)".to_string(),
    }
}

/// JS `trimEnd`.
fn trim_end(s: &str) -> &str {
    s.trim_end_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Summary lines indented by 2 spaces (inside the list item); runs of blank lines collapse to one.
fn indent_summary(summary: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let text = summary.replace("\r\n", "\n").replace('\r', "\n");
    for raw in text.split('\n') {
        let line = trim_end(raw);
        if line.is_empty() {
            if out.last().is_some_and(|l| !l.is_empty()) {
                out.push(String::new());
            }
            continue;
        }
        out.push(format!("  {line}"));
    }
    while out.last().is_some_and(String::is_empty) {
        out.pop();
    }
    out
}

fn entry_lines(e: &ChangelogEntry) -> Vec<String> {
    let due = e
        .due_date
        .as_deref()
        .filter(|d| !d.is_empty())
        .map(|d| format!(" _(due {d})_"))
        .unwrap_or_default();
    let by = e
        .completed_by
        .as_deref()
        .filter(|b| !b.is_empty())
        .map(|b| format!(" ({b})"))
        .unwrap_or_default();
    let mut lines = vec![format!("- **{}**{due}{by}", escape_title(&e.title))];
    if let Some(s) = e.summary.as_deref().filter(|s| !s.is_empty()) {
        lines.extend(indent_summary(s));
    }
    if !e.commits.is_empty() {
        let shas: Vec<String> = e
            .commits
            .iter()
            .map(|sha| format!("`{}`", prefix16(sha, SHORT_SHA_LENGTH)))
            .collect();
        lines.push(format!("  Commits: {}", shas.join(", ")));
    }
    if let Some(Some(cost)) = e.cost_usd {
        lines.push(format!("  _Cost: ~{}_", usd(cost)));
    }
    if e.open_subtasks > 0 {
        lines.push(format!(
            "  _({} not done)_",
            plural(e.open_subtasks, "subtask")
        ));
    }
    for s in e.subtasks.iter().flatten() {
        lines.push(format!("  - [x] {}", s.title));
    }
    lines
}

/// `renderChangelogMarkdown`.
pub fn render_changelog_markdown(c: &ProjectChangelog) -> String {
    let cost = match c.cost_usd {
        Some(Some(n)) => format!(" · ~{}", usd(n)),
        _ => String::new(),
    };
    let mut out = vec![
        format!("# Changelog: {}", c.project.name),
        String::new(),
        format!("_{} · {}{cost}_", range_text(c), plural(c.total, "task")),
        String::new(),
    ];
    if c.entries.is_empty() {
        out.push("_No completed tasks in this range._".to_string());
        out.push(String::new());
        return out.join("\n");
    }
    let mut day: Option<&str> = None;
    for e in &c.entries {
        let d = prefix16(&e.completed_at, 10);
        if day != Some(d) {
            if day.is_some() {
                out.push(String::new());
            }
            out.push(format!("## {d}"));
            out.push(String::new());
            day = Some(d);
        }
        out.extend(entry_lines(e));
    }
    out.push(String::new());
    out.join("\n")
}

#[cfg(test)]
mod tests;
