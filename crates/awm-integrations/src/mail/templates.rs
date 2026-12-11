//! `mail/templates.ts`: subjects and bodies of the mails (pure). Byte-identical to Node: the output is compared with
//! what Node renders for the same inputs (`golden/mail-templates.json`, recorded by `golden/mail-templates-record.mjs`;
//! never hand-edited, never re-recorded to make Rust pass).

use awm_core::services::digest_markdown::render_digest_markdown;
use awm_core::services::mail::subject_line;
use awm_core::services::review_markdown::review_kind_label;
use awm_shared::model_a::Status;
use awm_shared::model_d::{DigestSection, MailNotificationItem, ProjectDigest, digest_limits};
use serde_json::Value;

/// A rendered mail (what the transport sends, minus the recipient).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedMail {
    pub subject: String,
    pub text: String,
    pub html: String,
}

pub struct MailContext {
    /// Base URL of the board, a trailing slash is ignored.
    pub public_url: String,
}

pub const MAIL_ITEM_CAP: usize = 20;

/// `escapeHtml`.
pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}
use escape_html as e;

fn base(ctx: &MailContext) -> &str {
    ctx.public_url.trim_end_matches('/')
}

fn abs_link(ctx: &MailContext, path: &str) -> Option<String> {
    (path.starts_with('/') && !path.starts_with("//")).then(|| format!("{}{path}", base(ctx)))
}

fn settings_url(ctx: &MailContext) -> String {
    format!("{}/settings/notifications", base(ctx))
}

const FONT: &str = "font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif";

fn shell(ctx: &MailContext, heading: &str, inner: &str) -> String {
    format!(
        "<!doctype html><html><body style=\"margin:0;padding:0;background:#f4f4f5;{FONT};color:#18181b\">\
<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background:#f4f4f5\"><tr><td align=\"center\" style=\"padding:24px 12px\">\
<table role=\"presentation\" width=\"600\" cellpadding=\"0\" cellspacing=\"0\" style=\"max-width:600px;width:100%;background:#ffffff;border:1px solid #e4e4e7;border-radius:8px\">\
<tr><td style=\"padding:20px 24px;border-bottom:1px solid #e4e4e7;font-size:18px;font-weight:600\">{}</td></tr>\
<tr><td style=\"padding:16px 24px;font-size:14px;line-height:1.5\">{inner}</td></tr>\
<tr><td style=\"padding:16px 24px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a\">\
<a href=\"{}\" style=\"color:#71717a\">Manage notifications</a></td></tr>\
</table></td></tr></table></body></html>",
        e(heading),
        e(&settings_url(ctx))
    )
}

fn footer_text(ctx: &MailContext) -> String {
    format!("\n--\nManage notifications: {}", settings_url(ctx))
}

/// `[projectName, actorName].filter(Boolean).join(' · ')`.
fn meta_of(it: &MailNotificationItem) -> String {
    [it.project_name.as_deref(), it.actor_name.as_deref()]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

pub fn render_notification_mail(items: &[MailNotificationItem], ctx: &MailContext) -> RenderedMail {
    let shown = &items[..items.len().min(MAIL_ITEM_CAP)];
    let more = items.len() - shown.len();
    let subject = if items.len() == 1 {
        subject_line(&format!("AWM: {}", items[0].title))
    } else {
        subject_line(&format!("AWM: {} updates", items.len()))
    };

    let mut text_parts: Vec<String> = shown
        .iter()
        .map(|it| {
            let meta = meta_of(it);
            [
                Some(it.title.clone()),
                Some(it.body.clone()),
                Some(meta),
                abs_link(ctx, &it.url),
            ]
            .into_iter()
            .flatten()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
        })
        .collect();
    if more > 0 {
        text_parts.push(format!("+{more} more"));
    }
    let text = format!("{}\n{}", text_parts.join("\n\n"), footer_text(ctx));

    let rows: String = shown
        .iter()
        .map(|it| {
            let title = match abs_link(ctx, &it.url) {
                Some(link) => format!(
                    "<a href=\"{}\" style=\"color:#2563eb;text-decoration:none;font-weight:600\">{}</a>",
                    e(&link),
                    e(&it.title)
                ),
                None => format!("<span style=\"font-weight:600\">{}</span>", e(&it.title)),
            };
            let meta = meta_of(it);
            format!(
                "<tr><td style=\"padding:10px 0;border-bottom:1px solid #f4f4f5\">{title}{}{}</td></tr>",
                if it.body.is_empty() {
                    String::new()
                } else {
                    format!("<div style=\"color:#3f3f46\">{}</div>", e(&it.body))
                },
                if meta.is_empty() {
                    String::new()
                } else {
                    format!("<div style=\"font-size:12px;color:#71717a\">{}</div>", e(&meta))
                }
            )
        })
        .collect();
    let more_row = if more > 0 {
        format!("<tr><td style=\"padding:10px 0;color:#71717a\">+{more} more</td></tr>")
    } else {
        String::new()
    };
    let heading = if items.len() == 1 {
        items[0].title.clone()
    } else {
        format!("{} updates", items.len())
    };
    let html = shell(
        ctx,
        &heading,
        &format!(
            "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\">{rows}{more_row}</table>"
        ),
    );
    RenderedMail {
        subject,
        text,
        html,
    }
}

/// `STATUS_LABEL` in its key order (todo, in progress, in review, blocked, done: not the order of the Markdown).
const STATUS_ORDER: [(Status, &str); 5] = [
    (Status::Todo, "todo"),
    (Status::InProgress, "in progress"),
    (Status::InReview, "in review"),
    (Status::Blocked, "blocked"),
    (Status::Done, "done"),
];

fn status_label(s: Status) -> &'static str {
    STATUS_ORDER
        .iter()
        .find(|(st, _)| *st == s)
        .map_or("", |(_, l)| l)
}

fn stamp(iso: &str) -> String {
    let at = |from: usize, to: usize| iso.chars().skip(from).take(to - from).collect::<String>();
    format!("{} {}", at(0, 10), at(11, 16))
}

fn plural(n: i64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn b(s: &str) -> String {
    format!("<strong>{}</strong>", e(s))
}

fn html_section<T>(
    title: &str,
    s: &DigestSection<T>,
    line: impl Fn(&T) -> String,
    noun: &str,
) -> String {
    html_section_of(title, s.total, &s.items, line, noun)
}

fn html_section_of<T>(
    title: &str,
    total: u32,
    items: &[T],
    line: impl Fn(&T) -> String,
    noun: &str,
) -> String {
    if total == 0 {
        return String::new();
    }
    let lis: String = items
        .iter()
        .map(|i| format!("<li style=\"margin:0 0 6px\">{}</li>", line(i)))
        .collect();
    let more = if total as usize > items.len() {
        format!(
            "<li style=\"margin:0 0 6px;color:#71717a\">… and {} more {noun}</li>",
            total as usize - items.len()
        )
    } else {
        String::new()
    };
    format!(
        "<h3 style=\"margin:16px 0 6px;font-size:15px\">{} ({total})</h3><ul style=\"margin:0;padding-left:20px\">{lis}{more}</ul>",
        e(title)
    )
}

/// `` `${Math.round((min / 60) * 10) / 10}h` ``.
fn hours(min: i64) -> String {
    format!("{}h", ((min as f64 / 60.0) * 10.0).round() / 10.0)
}

pub fn render_digest_mail(d: &ProjectDigest, ctx: &MailContext) -> RenderedMail {
    let subject = subject_line(&format!("AWM: {} digest", d.project.name));
    let text = format!("{}\n{}", render_digest_markdown(d), footer_text(ctx));
    let count = |st: Status| d.status_counts.get(&st).copied().unwrap_or(0);
    let board = STATUS_ORDER
        .iter()
        .filter(|(st, _)| *st != Status::InReview || count(*st) > 0)
        .map(|(st, label)| format!("{label} {}", count(*st)))
        .collect::<Vec<_>>()
        .join(" · ");
    let mut inner = format!(
        "<div style=\"color:#71717a;font-size:12px\">{} to {} UTC</div>",
        e(&stamp(&d.since)),
        e(&stamp(&d.until))
    );
    inner += &format!(
        "<p style=\"margin:12px 0\">{} {}</p>",
        b("Board now:"),
        e(&board)
    );
    if let Some(a) = &d.active_sprint {
        inner += &format!(
            "<h3 style=\"margin:16px 0 6px;font-size:15px\">Sprint {}</h3><div>ends {} ({} left): {}/{} tasks, {} of {} estimated</div>",
            e(&a.name),
            e(&a.end_date),
            plural(i64::from(a.days_left), "day"),
            a.stats.done,
            a.stats.total,
            hours(a.stats.done_minutes),
            hours(a.stats.estimated_minutes)
        );
    }
    inner += &html_section(
        "Closed",
        &d.closed,
        |t| {
            let by = [
                t.completed_by
                    .as_deref()
                    .filter(|c| !c.is_empty())
                    .map(|c| format!("by {c}")),
                (t.commits > 0).then(|| plural(i64::from(t.commits), "commit")),
            ]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
            format!(
                "{}{}{}{}",
                b(&t.title),
                t.summary
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |s| format!(" — {}", e(s))),
                if by.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", e(&by))
                },
                if t.remaining.is_empty() {
                    String::new()
                } else {
                    format!(" Left: {}", e(&t.remaining))
                }
            )
        },
        "tasks",
    );
    inner += &html_section(
        "Opened",
        &d.opened,
        |t| format!("{} ({})", b(&t.title), e(status_label(t.status))),
        "tasks",
    );
    inner += &html_section(
        "Blocked",
        &d.blocked,
        |x| {
            format!(
                "{}{}{}{}",
                b(&x.title),
                if x.subtask_id.is_some() {
                    format!(" (step of {})", e(&x.task_title))
                } else {
                    String::new()
                },
                x.reason
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |r| format!(" — {}", e(r))),
                x.agent_name
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |a| format!(" ({})", e(a)))
            )
        },
        "blocked items",
    );
    inner += &html_section(
        "Open questions",
        &d.questions,
        |q| {
            format!(
                "{} — on {}{}",
                e(&q.question),
                b(&q.task_title),
                q.asked_by
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |a| format!(", asked by {}", e(a)))
            )
        },
        "questions",
    );
    inner += &html_section(
        "In review",
        &d.in_review,
        |t| {
            format!(
                "{}{}{}, waiting since {}",
                b(&t.title),
                t.summary
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |s| format!(" — {}", e(s))),
                t.agent_name
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |a| format!(" ({})", e(a))),
                e(&stamp(&t.waiting_since))
            )
        },
        "tasks",
    );
    inner += &html_section(
        "Orphaned",
        &d.orphaned,
        |o| {
            format!(
                "{} — {} stopped responding {}",
                b(&o.title),
                e(&o.agent_name),
                e(&stamp(&o.stale_since))
            )
        },
        "tasks",
    );
    inner += &html_section(
        "Overdue",
        &d.overdue,
        |o| {
            format!(
                "{} — due {} ({} overdue){}",
                b(&o.title),
                e(&o.due_date),
                plural(i64::from(o.days_overdue), "day"),
                o.agent_name
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map_or(String::new(), |a| format!(" ({})", e(a)))
            )
        },
        "tasks",
    );
    inner += &html_section(
        "Agents",
        &d.agents,
        |a| {
            format!(
                "{} — {}, {} closed, {}",
                b(&a.name),
                plural(i64::from(a.changes), "change"),
                plural(i64::from(a.tasks_closed), "task"),
                plural(i64::from(a.commits), "commit")
            )
        },
        "agents",
    );
    inner += &html_section(
        "Sprints completed",
        &d.completed_sprints,
        |c| {
            format!(
                "{} — {}/{} tasks done{}",
                b(&c.name),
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
    let review = d
        .review
        .as_ref()
        .and_then(|r| r.as_ref())
        .filter(|r| r.total > 0);
    if let Some(r) = review {
        // Like the markdown digest: at most listMax findings, the full report is behind GET /api/projects/:id/review.
        let shown = &r.findings.items[..r.findings.items.len().min(digest_limits::LIST_MAX)];
        inner += &html_section_of(
            "Board review",
            r.total,
            shown,
            |f| {
                format!(
                    "{} ({}{}): {}",
                    b(&f.title),
                    e(review_kind_label(f.kind)),
                    f.age_days.map_or(String::new(), |a| format!(", {a} d")),
                    e(&f.detail)
                )
            },
            "findings",
        );
    }
    let empty = d.completed_sprints.total == 0
        && d.closed.total == 0
        && d.opened.total == 0
        && d.blocked.total == 0
        && d.questions.total == 0
        && d.in_review.total == 0
        && d.orphaned.total == 0
        && d.overdue.total == 0
        && d.agents.total == 0;
    if d.active_sprint.is_none() && review.is_none() && empty {
        inner += "<p style=\"color:#71717a\"><em>Nothing to report for this period.</em></p>";
    }
    RenderedMail {
        subject,
        text,
        html: shell(ctx, &format!("{} digest", d.project.name), &inner),
    }
}

pub fn render_test_mail(ctx: &MailContext, to_email: &str) -> RenderedMail {
    let line = format!(
        "This is a test mail from AWM ({}). Email notifications for {to_email} are working.",
        base(ctx)
    );
    RenderedMail {
        subject: "AWM: test mail".into(),
        text: format!("{line}\n{}", footer_text(ctx)),
        html: shell(
            ctx,
            "Test mail",
            &format!("<p style=\"margin:0\">{}</p>", e(&line)),
        ),
    }
}

/// A `message` row's mail from its payload, unchanged; `Err` when the payload is not a {subject, text, html} object.
pub fn render_message_mail(payload: &Value) -> Result<RenderedMail, String> {
    let field = |k: &str| payload.get(k).and_then(Value::as_str).map(str::to_string);
    match (field("subject"), field("text"), field("html")) {
        (Some(subject), Some(text), Some(html)) => Ok(RenderedMail {
            subject,
            text,
            html,
        }),
        _ => Err("message payload needs subject, text and html".into()),
    }
}
