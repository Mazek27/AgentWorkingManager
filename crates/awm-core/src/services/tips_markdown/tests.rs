//! Ported from `tips.test.ts` "renders an empty report with totals and a plain note" and the renderer branches: the
//! output is compared with what Node printed for the same inputs (`golden/tips-markdown.json`, recorded by
//! `golden/tips-markdown-record.mjs`; never hand-edited, never re-recorded to make Rust pass).

use super::*;

// Ported from tips.test.ts "renders an empty report with totals and a plain note" (fixture "empty report" of the
// recorder) plus every other branch of the renderer.
#[test]
fn matches_the_node_renderer_byte_for_byte() {
    let all: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../golden/tips-markdown.json")).unwrap();
    assert!(all.len() >= 8);
    for c in all {
        let data: TipsReportData = serde_json::from_value(c["input"]["data"].clone()).unwrap();
        assert_eq!(
            render_tips_markdown(&data, c["input"]["title"].as_str().unwrap()),
            c["expected"].as_str().unwrap(),
            "{}",
            c["name"]
        );
    }
}

#[test]
fn flat_collapses_js_whitespace_and_trims() {
    assert_eq!(flat("  a \n\t b\u{a0}\u{feff}c  "), "a b c");
    assert_eq!(flat("\u{85}x"), "\u{85}x");
    assert_eq!(flat("   "), "");
}
