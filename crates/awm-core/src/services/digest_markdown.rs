//! Port of `services/digest-markdown.ts`: the Markdown of a project digest (pure; empty sections are left out) and
//! `mdEscape`, which the tips and board-review renderers share. No SQL (so no `repo/digest_markdown.rs` content).
//! Byte-identity with Node is checked against `golden/digest-markdown.json` (`golden/digest-markdown-record.mjs`).

use super::changelog_markdown::to_fixed;
use super::review_markdown::review_finding_line;
use super::tips_markdown::{flat, is_js_space};
use crate::webhooks::js::{prefix16, utf16_len};
use awm_shared::model_a::Status;
use awm_shared::model_d::{DigestSection, ProjectDigest, digest_limits};

/// `STATUSES` order.
const STATUSES: [Status; 5] = [
    Status::Todo,
    Status::InProgress,
    Status::InReview,
    Status::Done,
    Status::Blocked,
];

fn status_label(s: Status) -> &'static str {
    match s {
        Status::Todo => "todo",
        Status::InProgress => "in progress",
        Status::InReview => "in review",
        Status::Blocked => "blocked",
        Status::Done => "done",
    }
}

/// Backslash-escapes what would format or link user text in Markdown (`\ * _ ~ ` [ ] < >`): a title with `**` cannot
/// break the bold, `[x](url)` is no link, `<@123>` no mention. `slackMarkdown` undoes the escapes for Slack.
pub fn md_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if "\\*_~`[]<>".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// User text for one line of the report: whitespace collapsed, Markdown escaped.
fn one_line(text: &str) -> String {
    md_escape(&flat(text))
}

/// `2026-03-01 10:00` (UTC) from an ISO timestamp.
fn stamp(iso: &str) -> String {
    let at = |from: usize, to: usize| iso.chars().skip(from).take(to - from).collect::<String>();
    format!("{} {}", at(0, 10), at(11, 16))
}

fn plural(n: i64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn section<T>(
    lines: &mut Vec<String>,
    title: &str,
    total: u32,
    items: &[T],
    line: impl Fn(&T) -> String,
    noun: &str,
) {
    if total == 0 {
        return;
    }
    lines.push(String::new());
    lines.push(format!("## {title} ({total})"));
    for item in items {
        lines.push(format!("- {}", line(item)));
    }
    if total as usize > items.len() {
        lines.push(format!(
            "- … and {} more {noun}",
            total as usize - items.len()
        ));
    }
}

fn sec<T>(
    lines: &mut Vec<String>,
    title: &str,
    s: &DigestSection<T>,
    line: impl Fn(&T) -> String,
    noun: &str,
) {
    section(lines, title, s.total, &s.items, line, noun);
}

/// Markdown of a digest. Cut at `DIGEST_LIMITS.markdownMax` with a note.
pub fn render_digest_markdown(d: &ProjectDigest) -> String {
    let mut lines: Vec<String> = vec![
        format!("# {} digest", one_line(&d.project.name)),
        format!("_{} to {} UTC_", stamp(&d.since), stamp(&d.until)),
    ];
    let count = |st: Status| d.status_counts.get(&st).copied().unwrap_or(0);
    // `in review` only while tasks are in review (a project without the review gate reads as before).
    let board: Vec<String> = STATUSES
        .iter()
        .filter(|st| **st != Status::InReview || count(**st) > 0)
        .map(|st| format!("{} {}", status_label(*st), count(*st)))
        .collect();
    lines.push(String::new());
    lines.push(format!("**Board now:** {}", board.join(" · ")));
    if let Some(Some(cost)) = d.cost_usd {
        lines.push(String::new());
        let shown = if cost < 1.0 {
            format!("${}", to_fixed(cost, 4))
        } else {
            format!("${}", to_fixed(cost, 2))
        };
        lines.push(format!(
            "**Cost:** ~{shown} (estimate from captured tokens)"
        ));
    }

    if let Some(a) = &d.active_sprint {
        let hours = |min: i64| format!("{}h", ((min as f64 / 60.0) * 10.0).round() / 10.0);
        lines.push(String::new());
        lines.push(format!("## Sprint {}", one_line(&a.name)));
        lines.push(format!(
            "ends {} ({} left): {}/{} tasks, {} of {} estimated",
            a.end_date,
            plural(a.days_left.into(), "day"),
            a.stats.done,
            a.stats.total,
            hours(a.stats.done_minutes),
            hours(a.stats.estimated_minutes)
        ));
    }
    sec(
        &mut lines,
        "Closed",
        &d.closed,
        |t| {
            let by: Vec<String> = [
                t.completed_by
                    .as_ref()
                    .filter(|c| !c.is_empty())
                    .map(|c| format!("by {}", one_line(c))),
                (t.commits > 0).then(|| plural(t.commits.into(), "commit")),
            ]
            .into_iter()
            .flatten()
            .collect();
            let by = by.join(", ");
            format!(
                "**{}**{}{}{}",
                one_line(&t.title),
                t.summary
                    .as_ref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |s| format!(" — {}", one_line(s))),
                if by.is_empty() {
                    String::new()
                } else {
                    format!(" ({by})")
                },
                if t.remaining.is_empty() {
                    String::new()
                } else {
                    format!(" Left: {}", one_line(&t.remaining))
                }
            )
        },
        "tasks",
    );
    sec(
        &mut lines,
        "Opened",
        &d.opened,
        |t| format!("**{}** ({})", one_line(&t.title), status_label(t.status)),
        "tasks",
    );
    sec(
        &mut lines,
        "Blocked",
        &d.blocked,
        |b| {
            format!(
                "**{}**{}{}{}",
                one_line(&b.title),
                if b.subtask_id.is_some() {
                    format!(" (step of {})", one_line(&b.task_title))
                } else {
                    String::new()
                },
                b.reason
                    .as_ref()
                    .filter(|r| !r.is_empty())
                    .map_or(String::new(), |r| format!(" — {}", one_line(r))),
                b.agent_name
                    .as_ref()
                    .filter(|n| !n.is_empty())
                    .map_or(String::new(), |n| format!(" ({})", one_line(n)))
            )
        },
        "blocked items",
    );
    sec(
        &mut lines,
        "Open questions",
        &d.questions,
        |q| {
            format!(
                "{} — on **{}**{}",
                one_line(&q.question),
                one_line(&q.task_title),
                q.asked_by
                    .as_ref()
                    .filter(|n| !n.is_empty())
                    .map_or(String::new(), |n| format!(", asked by {}", one_line(n)))
            )
        },
        "questions",
    );
    sec(
        &mut lines,
        "In review",
        &d.in_review,
        |t| {
            format!(
                "**{}**{}{}, waiting since {}",
                one_line(&t.title),
                t.summary
                    .as_ref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |s| format!(" — {}", one_line(s))),
                t.agent_name
                    .as_ref()
                    .filter(|n| !n.is_empty())
                    .map_or(String::new(), |n| format!(" ({})", one_line(n))),
                stamp(&t.waiting_since)
            )
        },
        "tasks",
    );
    sec(
        &mut lines,
        "Orphaned",
        &d.orphaned,
        |o| {
            format!(
                "**{}** — {} stopped responding {}",
                one_line(&o.title),
                one_line(&o.agent_name),
                stamp(&o.stale_since)
            )
        },
        "tasks",
    );
    sec(
        &mut lines,
        "Overdue",
        &d.overdue,
        |o| {
            format!(
                "**{}** — due {} ({} overdue){}",
                one_line(&o.title),
                o.due_date,
                plural(o.days_overdue.into(), "day"),
                o.agent_name
                    .as_ref()
                    .filter(|n| !n.is_empty())
                    .map_or(String::new(), |n| format!(" ({})", one_line(n)))
            )
        },
        "tasks",
    );
    sec(
        &mut lines,
        "Agents",
        &d.agents,
        |a| {
            format!(
                "**{}** — {}, {} closed, {}",
                one_line(&a.name),
                plural(a.changes.into(), "change"),
                plural(a.tasks_closed.into(), "task"),
                plural(a.commits.into(), "commit")
            )
        },
        "agents",
    );
    sec(
        &mut lines,
        "Sprints completed",
        &d.completed_sprints,
        |c| {
            format!(
                "**{}** — {}/{} tasks done{}",
                one_line(&c.name),
                c.stats.stats.done,
                c.stats.stats.total,
                if c.stats.carried_over > 0 {
                    format!(", {} carried over", c.stats.carried_over)
                } else {
                    String::new()
                }
            )
        },
        "sprints",
    );
    let review = d.review.as_ref().and_then(Option::as_ref);
    if let Some(r) = review.filter(|r| r.total > 0) {
        // At most listMax findings in the digest; the full report is behind GET /api/projects/:id/review.
        let shown = &r.findings.items[..r.findings.items.len().min(digest_limits::LIST_MAX)];
        section(
            &mut lines,
            "Board review",
            r.total,
            shown,
            review_finding_line,
            "findings",
        );
    }
    let totals = [
        d.completed_sprints.total,
        d.closed.total,
        d.opened.total,
        d.blocked.total,
        d.questions.total,
        d.in_review.total,
        d.orphaned.total,
        d.overdue.total,
        d.agents.total,
        review.map_or(0, |r| r.total),
    ];
    if d.active_sprint.is_none() && totals.iter().all(|t| *t == 0) {
        lines.push(String::new());
        lines.push("_Nothing to report for this period._".into());
    }

    let text = lines.join("\n");
    let max = digest_limits::MARKDOWN_MAX;
    if utf16_len(&text) <= max {
        return text;
    }
    let note = "\n\n_… cut, fetch the full digest from AWM._";
    let head = prefix16(&text, max - utf16_len(note));
    format!("{}{note}", head.trim_end_matches(is_js_space))
}

#[cfg(test)]
mod tests;
