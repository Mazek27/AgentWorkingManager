//! Port of `services/handoff-overflow.ts`: cutting an over-long handoff field and the handoff document body.

use awm_shared::model_b::SUMMARY_TEXT_MAX;

/// Where the cut of an over-long handoff field ends (leaves room for the pointer line).
const CUT_AT: usize = 1800;

/// Cuts `text` to at most SUMMARY_TEXT_MAX chars (UTF-16 units, as JS): the first ~1800, ended at the last paragraph
/// boundary (else the last newline, else the last space, else hard), plus a pointer to the document with the full
/// text. Text within the limit is returned unchanged.
pub fn cut_summary_text(text: &str, doc_name: &str) -> String {
    let u: Vec<u16> = text.encode_utf16().collect();
    if u.len() <= SUMMARY_TEXT_MAX {
        return text.to_string();
    }
    let head = &u[..CUT_AT];
    let last = |pat: &[u16]| head.windows(pat.len()).rposition(|w| w == pat);
    let nl = u16::from(b'\n');
    let at = [last(&[nl, nl]), last(&[nl]), last(&[u16::from(b' ')])]
        .into_iter()
        .flatten()
        .find(|i| *i > 0);
    let kept = String::from_utf16_lossy(&head[..at.unwrap_or(head.len())]);
    format!("{}\n\n(full text in document `{doc_name}`)", kept.trim())
}

/// Markdown body of the handoff document.
pub fn handoff_document(date: &str, changed: &str, remaining: &str, files: &[String]) -> String {
    let files = if files.is_empty() {
        "None".to_string()
    } else {
        files
            .iter()
            .map(|f| format!("- `{f}`"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let remaining = if remaining.is_empty() {
        "None"
    } else {
        remaining
    };
    format!(
        "# Handoff {date}\n\n## Changed\n\n{changed}\n\n## Remaining\n\n{remaining}\n\n## Files\n\n{files}\n"
    )
}

#[cfg(test)]
mod tests;
