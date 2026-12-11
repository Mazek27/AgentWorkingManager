//! Ported from `digest.test.ts` ("renderDigestMarkdown": sections in order, escaping, "Nothing to report", the cut;
//! the Markdown lines the other digest cases assert) and every branch of the renderer: the output is compared with what
//! Node printed for the same inputs (`golden/digest-markdown.json`, recorded by `golden/digest-markdown-record.mjs`;
//! never hand-edited, never re-recorded to make Rust pass).

use super::*;

// Ported from digest.test.ts "renders sections in order ...", "escapes user text ...", "says so when nothing happened
// and cuts an over-long report" and the Markdown lines of the sprint, cost, overdue, review and in-review cases.
#[test]
fn matches_the_node_renderer_byte_for_byte() {
    let all: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../golden/digest-markdown.json")).unwrap();
    assert!(all.len() >= 20);
    for c in all {
        let name = c["name"].as_str().unwrap();
        let expected = c["expected"].as_str().unwrap();
        let got = match c["input"].as_str() {
            Some(text) => md_escape(text),
            None => {
                let d: ProjectDigest = serde_json::from_value(c["input"].clone())
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                render_digest_markdown(&d)
            }
        };
        assert_eq!(got, expected, "{name}");
    }
}

// Ported from digest.test.ts "escapes user text so a title cannot break the bold, link or mention" (the `mdEscape` lines).
#[test]
fn md_escape_leaves_plain_text_and_escapes_markup() {
    assert_eq!(md_escape("plain text 1.5 (ok)"), "plain text 1.5 (ok)");
    assert_eq!(md_escape("a\\b`c`~d"), "a\\\\b\\`c\\`\\~d");
}

// Ported from digest.test.ts "says so when nothing happened and cuts an over-long report" (length and ending).
#[test]
fn a_cut_report_keeps_the_limit_and_ends_with_the_note() {
    let d: ProjectDigest = serde_json::from_value(serde_json::json!({
        "project": {"id": "p", "name": "demo"},
        "since": "2026-01-01T00:00:00.000Z", "until": "2026-01-02T00:00:00.000Z",
        "generatedAt": "2026-10-05T08:00:00.000Z", "costUsd": null,
        "statusCounts": {"todo": 0, "in_progress": 0, "in_review": 0, "blocked": 0, "done": 0},
        "closed": {"total": 1, "items": [{"taskId": "t", "title": "x".repeat(32_000), "completedAt": "2026-01-01T00:00:00.000Z",
            "completedBy": null, "summary": null, "remaining": "", "commits": 0}]},
        "opened": {"total": 0, "items": []}, "blocked": {"total": 0, "items": []},
        "questions": {"total": 0, "items": []}, "inReview": {"total": 0, "items": []},
        "orphaned": {"total": 0, "items": []}, "overdue": {"total": 0, "items": []},
        "activeSprint": null, "completedSprints": {"total": 0, "items": []},
        "agents": {"total": 0, "items": []}, "review": null
    }))
    .unwrap();
    let md = render_digest_markdown(&d);
    assert!(utf16_len(&md) <= digest_limits::MARKDOWN_MAX);
    assert!(md.ends_with("fetch the full digest from AWM._"));
}
