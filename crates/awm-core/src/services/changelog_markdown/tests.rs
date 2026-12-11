//! Ported from `changelog.test.ts` ("renderChangelogMarkdown", "changelog cost"): the renderer output is compared with
//! what Node printed for the same inputs (`golden/changelog-markdown.json`, recorded by
//! `golden/changelog-markdown-record.mjs`; never hand-edited, never re-recorded to make Rust pass).

use super::*;

struct Case {
    name: String,
    input: ProjectChangelog,
    expected: String,
}

fn cases() -> Vec<Case> {
    let all: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../golden/changelog-markdown.json")).unwrap();
    all.into_iter()
        .map(|c| Case {
            name: c["name"].as_str().unwrap().to_string(),
            input: serde_json::from_value(c["input"].clone()).unwrap(),
            expected: c["expected"].as_str().unwrap().to_string(),
        })
        .collect()
}

// Ported from changelog.test.ts "renders the empty-range line", "header variants", "groups by UTC date, ...",
// "is deterministic (no generatedAt) and ends with a newline", "prices each entry ... shows cost in Markdown only when
// priced": every fixture of the recorder.
#[test]
fn matches_the_node_renderer_byte_for_byte() {
    let cases = cases();
    assert!(cases.len() >= 15);
    for c in cases {
        assert_eq!(
            render_changelog_markdown(&c.input),
            c.expected,
            "{}",
            c.name
        );
    }
}

#[test]
fn to_fixed_rounds_ties_up_like_js() {
    assert_eq!(to_fixed(0.03125, 4), "0.0313");
    assert_eq!(to_fixed(1.125, 2), "1.13");
    assert_eq!(to_fixed(0.0123, 4), "0.0123");
    assert_eq!(to_fixed(1.0, 2), "1.00");
}

// Ported from changelog.test.ts "is deterministic (no generatedAt) and ends with a newline"
#[test]
fn ignores_generated_at_and_ends_with_a_newline() {
    let mut c = cases().remove(0).input;
    let md = render_changelog_markdown(&c);
    c.generated_at = "2030-01-01T00:00:00.000Z".into();
    assert_eq!(render_changelog_markdown(&c), md);
    assert!(md.ends_with('\n') && !md.contains('\r'));
}
