//! `packages/server/src/webhooks/format.ts`: renders a stored envelope into the request body of a webhook's format
//! (`json`, `slack`, `discord`, `ntfy`). Pure; runs at send time.
//!
//! Lengths and cuts count UTF-16 code units like the Node code (see [`super::js`]).

use std::sync::LazyLock;

use awm_shared::model_d::WebhookFormat;
use regex::{Captures, Regex};
use serde_json::{Map, Number, Value, json};
use unicode_normalization::UnicodeNormalization;

use super::envelope::Envelope;
use super::js::{clip, number_string, prefix16, quote, stringify, utf16_len};

/// Request body, content type and format-specific headers (in the order they are set) of one delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedBody {
    pub content_type: String,
    pub body: String,
    pub headers: Vec<(String, String)>,
}

pub const DISCORD_CONTENT_MAX: usize = 2000;
pub const NTFY_DETAIL_MAX: usize = 500;
const SLACK_DETAIL_MAX: usize = 3000;
pub const SLACK_DIGEST_MAX: usize = 8000;
pub const NTFY_DIGEST_MAX: usize = 3500;

type Data = Map<String, Value>;

/// JS `clip` with a signed `max` (`clipEscaped` can drive it negative; `slice(0, -n)` then cuts from the end).
fn clip_signed(text: &str, max: i64) -> String {
    let len = utf16_len(text) as i64;
    if len <= max {
        return text.to_string();
    }
    let mut end = max - 1;
    if end < 0 {
        end = (len + end).max(0);
    }
    format!("{}…", prefix16(text, end as usize))
}

/// Cuts `raw` (to `max` after `escape_text`) before escaping, so the cut never lands inside an escaped entity such as
/// `&amp;`; the escaped result is at most `max` characters.
pub fn clip_escaped(raw: &str, escape_text: fn(&str) -> String, max: usize) -> String {
    let max = max as i64;
    let mut keep = (utf16_len(raw) as i64).min(max);
    loop {
        let out = escape_text(&clip_signed(raw, keep));
        let over = utf16_len(&out) as i64 - max;
        if over <= 0 || keep <= 1 {
            return out;
        }
        keep -= over.max(1);
    }
}

fn str_of<'a>(data: &'a Data, key: &str) -> Option<&'a str> {
    data.get(key).and_then(Value::as_str)
}

fn num_of<'a>(data: &'a Data, key: &str) -> Option<&'a Number> {
    data.get(key).and_then(Value::as_number)
}

/// `str(d, key) ?? fallback`.
fn str_or<'a>(data: &'a Data, key: &str, fallback: &'a str) -> &'a str {
    str_of(data, key).unwrap_or(fallback)
}

/// A string that is truthy in JS (present and not empty).
fn truthy<'a>(data: &'a Data, key: &str) -> Option<&'a str> {
    str_of(data, key).filter(|s| !s.is_empty())
}

/// `typeof d[key] === 'number' ? d[key] : '?'` as text.
fn num_or_q(data: &Data, key: &str) -> String {
    num_of(data, key).map_or_else(|| "?".into(), number_string)
}

fn is_one(n: &Number) -> bool {
    n.as_f64() == Some(1.0)
}

/// Names of the mentions of a `comment.mentioned` payload (`@a, @b`).
fn mention_names(d: &Data) -> String {
    let names: Vec<String> = d
        .get("mentions")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| m.get("name").and_then(Value::as_str))
                .map(|n| format!("@{n}"))
                .collect()
        })
        .unwrap_or_default();
    if names.is_empty() {
        "someone".into()
    } else {
        names.join(", ")
    }
}

/// One-line summary, e.g. `awm: claude-code task "Fix login" in_progress → done`.
pub fn summary_line(env: &Envelope) -> String {
    let (event, d, project) = (env.event.as_str(), &env.data, env.project.name.as_str());
    match event {
        "ping" => return format!("{project}: AWM test message"),
        "notification" => {
            return format!("{}: {}", str_or(d, "title", "AWM"), str_or(d, "body", ""));
        }
        "project.digest" => {
            let day = |key: &str| prefix16(str_or(d, key, ""), 10).to_string();
            return format!(
                "{project}: project digest {} → {}",
                day("since"),
                day("until")
            );
        }
        "task.due_soon" | "task.overdue" => return format!("{project}: {}", due_text(env, d)),
        _ => {}
    }
    let actor = env.agent.as_ref().map_or("UI", |a| a.name.as_str());
    let task = env
        .task
        .as_ref()
        .map_or(String::new(), |t| format!("task \"{}\"", t.title));
    let target = match &env.subtask {
        Some(s) => {
            let of = env
                .task
                .as_ref()
                .map_or(String::new(), |t| format!(" of \"{}\"", t.title));
            format!("subtask \"{}\"{of}", s.title)
        }
        None => task,
    };
    let on = if target.is_empty() {
        String::new()
    } else {
        format!(" {target}")
    };
    let q = |key: &str| str_or(d, key, "?").to_string();
    let adr = || format!("decision ADR-{} \"{}\"", num_or_q(d, "number"), q("title"));
    let what = match event {
        "task.status_changed" | "subtask.status_changed" => {
            format!("{target} {} → {}", q("from"), q("to"))
        }
        "task.created" | "subtask.created" => format!("created{on}"),
        "task.deleted" | "subtask.deleted" => format!("deleted{on}"),
        "task.updated" | "subtask.updated" => format!("updated{on}"),
        "note.added" => format!("added a note to{on}"),
        "document.attached" => {
            let v =
                num_of(d, "version").map_or(String::new(), |n| format!(" (v{})", number_string(n)));
            format!("attached document \"{}\"{v} to{on}", q("name"))
        }
        "document.deleted" => format!("deleted document \"{}\" from{on}", q("name")),
        "criterion.added" => format!("added criterion \"{}\" to{on}", q("text")),
        "criterion.updated" => {
            let changed_done = d
                .get("changed")
                .and_then(Value::as_array)
                .is_some_and(|a| a.iter().any(|c| c.as_str() == Some("done")));
            let verb = if !changed_done {
                "edited"
            } else if d.get("done") == Some(&Value::Bool(true)) {
                "ticked"
            } else {
                "unticked"
            };
            format!("{verb} criterion \"{}\" on{on}", q("text"))
        }
        "criterion.removed" => format!("removed criterion \"{}\" from{on}", q("text")),
        "question.asked" => format!("asked a question on{on}"),
        "question.answered" => format!("answered a question on{on}"),
        "question.cancelled" => format!("cancelled a question on{on}"),
        "task.claimed" => format!("claimed{on}"),
        "task.released" => format!("released{on}"),
        "task.handoff" => format!("handed off{on}"),
        "comment.added" => format!("commented on{on}"),
        "comment.edited" => format!("edited a comment on{on}"),
        "comment.deleted" => format!("deleted a comment on{on}"),
        "comment.mentioned" => format!("mentioned {} in{on}", mention_names(d)),
        "task.returned" => format!("sent{on} back from review"),
        "task.orphaned" => format!("left{on} orphaned"),
        "task.auto_resumed" => {
            let at = match (num_of(d, "attempt"), num_of(d, "maxAttempts")) {
                (Some(a), Some(m)) => {
                    format!(" (attempt {} of {})", number_string(a), number_string(m))
                }
                _ => String::new(),
            };
            format!("auto-resumed{on}{at}")
        }
        "task.auto_resume_gave_up" => {
            let after = num_of(d, "attempts").map_or(String::new(), |n| {
                format!(
                    " after {} attempt{}",
                    number_string(n),
                    if is_one(n) { "" } else { "s" }
                )
            });
            format!("gave up auto-resuming{on}{after}")
        }
        "task.archived" => format!("archived{on}"),
        "task.unarchived" => format!("unarchived{on}"),
        "task.relations_changed" => relations_text(d, &target),
        "task.gate_checked" => gate_checked_text(d, &on),
        "task.review_recorded" => review_recorded_text(d, &on),
        "task.check_reported" => check_reported_text(d, &on),
        "message.posted" => match truthy(d, "toName") {
            Some(to) => format!("messaged {to}"),
            None => "posted a message".into(),
        },
        "decision.proposed" => format!("proposed {}", adr()),
        "decision.accepted" => format!("accepted {}", adr()),
        "decision.rejected" => format!("rejected {}", adr()),
        "decision.updated" => format!("updated {}", adr()),
        "decision.revoked" => format!("revoked {}", adr()),
        "decision.voted" => match str_of(d, "vote") {
            Some(v @ ("for" | "against")) => format!("voted {v} {}", adr()),
            _ => format!("withdrew the vote on {}", adr()),
        },
        "decision.superseded" => format!("superseded {} by ADR-{}", adr(), num_or_q(d, "byNumber")),
        "agent.registered" => "registered".into(),
        "agent.stale" => "went stale".into(),
        "agent.resumed" => "resumed".into(),
        "agent.removed" => "was removed from the agent list".into(),
        "agent.restored" => "was restored to the agent list".into(),
        "agent.role_changed" => match truthy(d, "to") {
            Some(to) => format!("set the role of {} to {to}", q("name")),
            None => format!("cleared the role of {}", q("name")),
        },
        "agent.description_changed" => {
            format!(
                "described {}: {}",
                q("name"),
                str_or(d, "to", "no description")
            )
        }
        "agent.paused" => {
            let why = truthy(d, "reason").map_or(String::new(), |r| format!(": {r}"));
            format!("paused {}{why}", q("name"))
        }
        "agent.unpaused" => format!("resumed {}", q("name")),
        "agent.stop_requested" => {
            let why = truthy(d, "reason").map_or(String::new(), |r| format!(": {r}"));
            format!("asked {} to stop{why}", q("name"))
        }
        "agent.stop_cancelled" => format!("cancelled the stop request of {}", q("name")),
        "agent.stop_acknowledged" => "stopped".into(),
        "project.restored" => {
            let n = num_of(d, "changes").map_or(String::new(), |n| {
                format!(
                    " ({} change{})",
                    number_string(n),
                    if is_one(n) { "" } else { "s" }
                )
            });
            format!("restored the board to {}{n}", q("at"))
        }
        _ => format!("{event}{on}"),
    };
    format!("{project}: {actor} {what}")
}

/// `task.due_soon` / `task.overdue` (system rows, no actor): `task "X" is due soon (due 2026-10-15)`.
fn due_text(env: &Envelope, d: &Data) -> String {
    let task = env
        .task
        .as_ref()
        .map_or("a task".to_string(), |t| format!("task \"{}\"", t.title));
    let when = truthy(d, "dueDate").map_or(String::new(), |due| format!(" (due {due})"));
    if env.event == "task.due_soon" {
        let text = match num_of(d, "daysLeft").and_then(Number::as_f64) {
            Some(0.0) => "due today",
            Some(1.0) => "due tomorrow",
            _ => "due soon",
        };
        return format!("{task} is {text}{when}");
    }
    let by = num_of(d, "daysOverdue").map_or(String::new(), |n| {
        format!(
            " by {} day{}",
            number_string(n),
            if is_one(n) { "" } else { "s" }
        )
    });
    format!("{task} is overdue{by}{when}")
}

/// `task.review_recorded`: `review passed on task "A" at abc1234 (security, opus)` / `review failed (2 confirmed) on
/// task "A" at abc1234 (security, opus)`.
fn review_recorded_text(d: &Data, on: &str) -> String {
    let result = if str_of(d, "verdict") == Some("fail") {
        let c = num_of(d, "confirmed").map_or(String::new(), |n| {
            format!(" ({} confirmed)", number_string(n))
        });
        format!("review failed{c}")
    } else {
        "review passed".into()
    };
    let sha = truthy(d, "sha").map_or(String::new(), |s| format!(" at {s}"));
    let how = [truthy(d, "focus"), truthy(d, "model")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
    let how = if how.is_empty() {
        String::new()
    } else {
        format!(" ({how})")
    };
    format!("{result} on{on}{sha}{how}")
}

/// `task.check_reported`: `test passed on task "A"` / `lint failed (2 failures) on task "A"`.
fn check_reported_text(d: &Data, on: &str) -> String {
    let kind = str_or(d, "kind", "check");
    let status = str_or(d, "status", "?");
    let failures = num_of(d, "failures")
        .filter(|n| n.as_f64() != Some(0.0))
        .map_or(String::new(), |n| {
            format!(
                " ({} failure{})",
                number_string(n),
                if is_one(n) { "" } else { "s" }
            )
        });
    format!("{kind} {status}{failures} on{on}")
}

/// `task.gate_checked`: `gates passed on task "A" at abc1234 (push)` / `gates failed (size, test) on task "A" at abc1234
/// (push)`.
fn gate_checked_text(d: &Data, on: &str) -> String {
    let failed: Vec<&str> = d
        .get("failed")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let result = if d.get("ok") == Some(&Value::Bool(false)) {
        let f = if failed.is_empty() {
            String::new()
        } else {
            format!(" ({})", failed.join(", "))
        };
        format!("gates failed{f}")
    } else {
        "gates passed".into()
    };
    let sha = truthy(d, "sha").map_or(String::new(), |s| format!(" at {s}"));
    let step = truthy(d, "step").map_or(String::new(), |s| format!(" ({s})"));
    format!("{result} on{on}{sha}{step}")
}

/// `task.relations_changed`: one change reads `marked task "A" as duplicate of "B"` / `related task "A" to "B"` /
/// `removed the relation between task "A" and "B"`; several read `changed the relations of task "A" (+2, -1)`.
fn relations_text(d: &Data, target: &str) -> String {
    // Entries that are objects (arrays count too in JS, but have no fields).
    let list = |key: &str| -> Vec<Option<&Data>> {
        d.get(key)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|c| match c {
                        Value::Object(m) => Some(Some(m)),
                        Value::Array(_) => Some(None),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let (added, removed) = (list("added"), list("removed"));
    let subject = if target.is_empty() { "a task" } else { target };
    if added.len() + removed.len() != 1 {
        return format!(
            "changed the relations of {subject} (+{}, -{})",
            added.len(),
            removed.len()
        );
    }
    let change = added.first().or(removed.first()).copied().flatten();
    let other = format!("\"{}\"", change.map_or("?", |c| str_or(c, "title", "?")));
    if removed.len() == 1 {
        return format!("removed the relation between {subject} and {other}");
    }
    match change.and_then(|c| str_of(c, "relation")) {
        Some("duplicates") => format!("marked {subject} as duplicate of {other}"),
        Some("duplicatedBy") => format!("marked {other} as duplicate of {subject}"),
        _ => format!("related {subject} to {other}"),
    }
}

/// `Tasks: "A", "B" and 3 more` of a `project.restored` envelope; None without affected tasks.
fn restored_detail(d: &Data) -> Option<String> {
    let titles: Vec<String> = d
        .get("affectedTasks")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|t| t.get("title").and_then(Value::as_str))
                .map(|t| format!("\"{t}\""))
                .collect()
        })
        .unwrap_or_default();
    if titles.is_empty() {
        return None;
    }
    let total = num_of(d, "affectedTasksTotal")
        .and_then(Number::as_f64)
        .unwrap_or(titles.len() as f64);
    let more = total - titles.len() as f64;
    let more = if more > 0.0 {
        format!(" and {} more", number_string(&Number::from(more as i64)))
    } else {
        String::new()
    };
    Some(format!("Tasks: {}{more}", titles.join(", ")))
}

/// Longer text worth showing under the summary (note, question, answer, message, handoff), else None.
pub fn detail_text(env: &Envelope) -> Option<String> {
    let d = &env.data;
    let key = match env.event.as_str() {
        "note.added" | "message.posted" => "text",
        "question.asked" => "question",
        "question.answered" => "answer",
        "task.handoff" => "changed",
        "task.returned" => "comment",
        "comment.added" | "comment.edited" | "comment.mentioned" => "excerpt",
        "project.restored" => return restored_detail(d),
        _ => return None,
    };
    str_of(d, key).map(str::to_string)
}

fn digest_markdown(env: &Envelope) -> &str {
    str_of(&env.data, "markdown").unwrap_or("")
}

static ESCAPED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\([\\*_~`\[\]<>])").unwrap());
static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new("\u{e000}([0-9]+)\u{e001}").unwrap());
static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?mR)^#{1,6}\s+([^\n\r\u{2028}\u{2029}]*)$").unwrap());
static BOLD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\*\*([^\n\r\u{2028}\u{2029}]+?)\*\*").unwrap());
static BULLET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?mR)^- ").unwrap());

/// The digest's Markdown (`# ` headings, `**bold**`, `- ` bullets) as Slack mrkdwn (`*bold*`, `•`). Backslash escapes
/// (`\*`, `\_`, ...) protect user text from the conversions and are then dropped (Slack has no escapes).
/// shortcut: line starts/ends of U+2028 / U+2029 are not line breaks here (JS `m` flag counts them).
pub fn slack_markdown(markdown: &str) -> String {
    let mut kept: Vec<String> = Vec::new();
    let hide = ESCAPED.replace_all(markdown, |c: &Captures| {
        kept.push(c[1].to_string());
        format!("\u{e000}{}\u{e001}", kept.len() - 1)
    });
    let s = HEADING.replace_all(&hide, "*${1}*");
    let s = BOLD.replace_all(&s, "*${1}*");
    let s = BULLET.replace_all(&s, "• ");
    HIDDEN
        .replace_all(&s, |c: &Captures| {
            kept[c[1].parse::<usize>().unwrap_or(usize::MAX)].clone()
        })
        .into_owned()
}

/// Slack mrkdwn escaping (`&`, `<`, `>`).
pub fn slack_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

static MENTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)@(everyone|here)").unwrap());

/// Breaks `@everyone` / `@here` with a zero-width space (allowed_mentions already blocks the ping itself).
pub fn neutralise_mentions(text: &str) -> String {
    MENTION.replace_all(text, "@\u{200b}${1}").into_owned()
}

/// Printable ASCII only (accents stripped, the rest `?`): HTTP header values must be ASCII for ntfy.
pub fn ascii_header(text: &str, max: usize) -> String {
    let plain: String = text
        .nfkd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
        .collect();
    let out = clip(&plain, max);
    match out.strip_suffix('…') {
        Some(rest) => format!("{rest}..."),
        None => out,
    }
}

fn ntfy_tags(env: &Envelope) -> Option<&'static str> {
    let (event, d) = (env.event.as_str(), &env.data);
    if event == "ping" || event == "notification" {
        return Some("bell");
    }
    if event.ends_with(".status_changed") {
        return Some(match str_of(d, "to") {
            Some("done") => "white_check_mark",
            Some("blocked") => "warning",
            Some("in_review") => "eyes",
            _ => "arrows_counterclockwise",
        });
    }
    let pass_fail = |bad: bool| if bad { "no_entry" } else { "white_check_mark" };
    match event {
        "task.due_soon" | "task.overdue" => Some("alarm_clock"),
        "task.auto_resume_gave_up" => Some("warning"),
        "task.auto_resumed" => Some("repeat"),
        "task.returned" => Some("leftwards_arrow_with_hook"),
        _ if event.starts_with("comment.") => Some("speech_balloon"),
        "task.gate_checked" => Some(pass_fail(d.get("ok") == Some(&Value::Bool(false)))),
        "task.review_recorded" => Some(pass_fail(str_of(d, "verdict") == Some("fail"))),
        "task.check_reported" => Some(pass_fail(str_of(d, "status") == Some("failed"))),
        "note.added" | "task.handoff" => Some("memo"),
        _ if event.starts_with("question.") => Some("question"),
        _ => None,
    }
}

/// `text.replace(/^/gm, prefix)`: the prefix at the start and after every line terminator.
fn prefix_lines(text: &str, prefix: &str) -> String {
    let mut out = String::from(prefix);
    for c in text.chars() {
        out.push(c);
        if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            out.push_str(prefix);
        }
    }
    out
}

fn json_body(content_type: &str, body: String, headers: Vec<(String, String)>) -> RenderedBody {
    RenderedBody {
        content_type: content_type.into(),
        body,
        headers,
    }
}

fn json_text(text: &str) -> String {
    format!("{{\"text\":{}}}", quote(text))
}

fn discord_body(content: &str) -> String {
    stringify(&json!({"content": content, "allowed_mentions": {"parse": []}}))
}

fn pair(k: &str, v: String) -> (String, String) {
    (k.to_string(), v)
}

/// Renders a stored envelope for the webhook's format.
pub fn render_body(format: WebhookFormat, env: &Envelope) -> RenderedBody {
    if env.event == "project.digest" {
        return render_digest(format, env);
    }
    let summary = summary_line(env);
    let detail = detail_text(env).filter(|d| !d.is_empty());
    let url = env.url.as_deref().filter(|u| !u.is_empty());
    match format {
        WebhookFormat::Slack => {
            let mut text = slack_escape(&summary);
            if let Some(d) = &detail {
                text.push('\n');
                text.push_str(&prefix_lines(
                    &slack_escape(&clip(d, SLACK_DETAIL_MAX)),
                    "> ",
                ));
            }
            if let Some(u) = url {
                let label = env
                    .task
                    .as_ref()
                    .map_or("Open in AWM", |t| t.title.as_str());
                text.push_str(&format!("\n<{u}|{}>", slack_escape(label)));
            }
            json_body("application/json", json_text(&text), vec![])
        }
        WebhookFormat::Discord => {
            let link = url.map_or(String::new(), |u| format!("\n<{u}>"));
            let mut content = summary;
            if let Some(d) = &detail {
                content.push_str(&format!("\n> {}", d.replace('\n', "\n> ")));
            }
            let room = DISCORD_CONTENT_MAX.saturating_sub(utf16_len(&link));
            let content = clip(&neutralise_mentions(&content), room) + &link;
            json_body("application/json", discord_body(&content), vec![])
        }
        WebhookFormat::Ntfy => {
            let body = match &detail {
                Some(d) => format!("{summary}\n\n{}", clip(d, NTFY_DETAIL_MAX)),
                None => summary,
            };
            let mut headers = vec![pair(
                "Title",
                ascii_header(&format!("AWM: {}", env.project.name), 200),
            )];
            if let Some(tags) = ntfy_tags(env) {
                headers.push(pair("Tags", tags.into()));
            }
            if let Some(u) = url {
                headers.push(pair("Click", u.into()));
            }
            json_body("text/plain; charset=utf-8", body, headers)
        }
        WebhookFormat::Json => json_body("application/json", env.to_json(), vec![]),
    }
}

/// `project.digest`: the report itself as the message (cut to what the target accepts), not a one-line summary.
fn render_digest(format: WebhookFormat, env: &Envelope) -> RenderedBody {
    let markdown = digest_markdown(env);
    let url = env.url.as_deref().filter(|u| !u.is_empty());
    match format {
        WebhookFormat::Slack => {
            let mut text = clip_escaped(&slack_markdown(markdown), slack_escape, SLACK_DIGEST_MAX);
            if let Some(u) = url {
                text.push_str(&format!("\n<{u}|Open in AWM>"));
            }
            json_body("application/json", json_text(&text), vec![])
        }
        WebhookFormat::Discord => {
            let link = url.map_or(String::new(), |u| format!("\n<{u}>"));
            let room = DISCORD_CONTENT_MAX.saturating_sub(utf16_len(&link));
            let content = clip(&neutralise_mentions(markdown), room) + &link;
            json_body("application/json", discord_body(&content), vec![])
        }
        WebhookFormat::Ntfy => {
            let mut headers = vec![
                pair(
                    "Title",
                    ascii_header(&format!("AWM: {} digest", env.project.name), 200),
                ),
                pair("Markdown", "yes".into()),
                pair("Tags", "bar_chart".into()),
            ];
            if let Some(u) = url {
                headers.push(pair("Click", u.into()));
            }
            json_body(
                "text/plain; charset=utf-8",
                clip(markdown, NTFY_DIGEST_MAX),
                headers,
            )
        }
        WebhookFormat::Json => json_body("application/json", env.to_json(), vec![]),
    }
}
