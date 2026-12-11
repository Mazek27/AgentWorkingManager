//! Port of `services/tips-markdown.ts`: the Markdown of a tips report (pure): title, window, totals, then one heading per
//! non-empty section. No SQL (so no `repo/tips_markdown.rs` content). Byte-identity with Node is checked against
//! `golden/tips-markdown.json` (`golden/tips-markdown-record.mjs`).
//!
//! STAND-IN: `mdEscape` of `digest-markdown.ts` (not ported yet) is [`md_escape`] below; the digest port replaces it.

use awm_shared::model_b::{TipsReportData, TipsSectionId};

/// JS `\s` (`String.prototype.trim` set): Rust's `is_whitespace` minus U+0085, plus U+FEFF.
pub(super) fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// STAND-IN (digest-markdown): `mdEscape`, a backslash before each of `\ * _ ~ ` [ ] < >`.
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

/// `text.replace(/\s+/g, ' ').trim()`.
pub(super) fn flat(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if is_js_space(c) {
            in_space = true;
        } else {
            if in_space {
                out.push(' ');
            }
            in_space = false;
            out.push(c);
        }
    }
    // A leading run became a single space (and a trailing one is dropped above): `trim` removes the former.
    out.trim_matches(' ').to_string()
}

/// One line of user text: whitespace collapsed, Markdown escaped.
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

/// What an item's count means, per section.
fn count_noun(id: TipsSectionId) -> &'static str {
    match id {
        TipsSectionId::Friction => "handoff",
        TipsSectionId::Checks => "failed run",
        TipsSectionId::Flaky => "retried pass",
        TipsSectionId::Budget | TipsSectionId::Overlaps => "warning",
        TipsSectionId::PathConflicts => "conflict",
        TipsSectionId::AutoResume => "attempt",
    }
}

/// `renderTipsMarkdown(data, { title })`.
pub fn render_tips_markdown(data: &TipsReportData, title: &str) -> String {
    let t = &data.totals;
    let mut lines: Vec<String> = vec![
        format!("# {}", one_line(title)),
        format!(
            "_{} to {} UTC_",
            stamp(&data.window_start),
            stamp(&data.window_end)
        ),
        String::new(),
        format!(
            "**Totals:** {}",
            [
                plural(t.checks, "check"),
                format!("{} failed", t.check_failures),
                plural(t.flaky_tests, "flaky test"),
                plural(t.retros, "retro"),
                plural(t.warnings, "warning"),
            ]
            .join(" · ")
        ),
    ];
    if data.sections.is_empty() {
        lines.push(String::new());
        lines.push("Nothing to improve in this window.".into());
        return lines.join("\n");
    }
    for s in &data.sections {
        lines.push(String::new());
        lines.push(format!("## {}", one_line(&s.title)));
        for item in &s.items {
            let detail = match item.detail.as_deref().filter(|d| !d.is_empty()) {
                Some(d) => format!(": {}", one_line(d)),
                None => String::new(),
            };
            lines.push(format!(
                "- **{}** ({}){detail}",
                one_line(&item.label),
                plural(item.count, count_noun(s.id))
            ));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests;
