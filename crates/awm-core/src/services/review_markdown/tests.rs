//! Ported from `review.test.ts` (the `renderReviewMarkdown` use: "## Stale in progress (1)") and every branch of the
//! renderer: the output is compared with what Node printed for the same inputs (`golden/review-markdown.json`,
//! recorded by `golden/review-markdown-record.mjs`; never hand-edited, never re-recorded to make Rust pass).

use super::*;

// Ported from review.test.ts "flags each rule and ignores ..." (the Markdown heading) plus every other branch.
#[test]
fn matches_the_node_renderer_byte_for_byte() {
    let all: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../golden/review-markdown.json")).unwrap();
    assert!(all.len() >= 6);
    for c in all {
        let report: ReviewReport = serde_json::from_value(c["input"].clone()).unwrap();
        let name = c["name"].as_str().unwrap();
        let expected = &c["expected"];
        assert_eq!(
            render_review_markdown(&report),
            expected["markdown"].as_str().unwrap(),
            "{name}: markdown"
        );
        assert_eq!(
            review_counts_text(&report),
            expected["counts"].as_str().unwrap(),
            "{name}: counts"
        );
        let lines: Vec<String> = report
            .findings
            .items
            .iter()
            .map(review_finding_line)
            .collect();
        let want: Vec<&str> = expected["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l.as_str().unwrap())
            .collect();
        assert_eq!(lines, want, "{name}: lines");
    }
}

#[test]
fn kind_names_follow_the_wire_order() {
    for (k, s) in REVIEW_FINDING_KINDS
        .iter()
        .zip(awm_shared::model_d::REVIEW_FINDING_KINDS)
    {
        assert_eq!(kind_str(*k), *s);
        assert_eq!(serde_json::to_value(k).unwrap(), serde_json::json!(s));
    }
}
