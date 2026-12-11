use super::*;

// Ported from handoff-overflow.test.ts "returns text within the limit unchanged"
#[test]
fn within_limit_unchanged() {
    let t = "a".repeat(SUMMARY_TEXT_MAX);
    assert_eq!(cut_summary_text(&t, "h.md"), t);
}

// Ported from handoff-overflow.test.ts "cuts at the last paragraph boundary and appends the pointer"
#[test]
fn cuts_at_paragraph() {
    let t = format!(
        "{}\n\n{}\n\n{}",
        "a".repeat(1000),
        "b".repeat(500),
        "c".repeat(3000)
    );
    let out = cut_summary_text(&t, "handoff-x.md");
    assert_eq!(
        out,
        format!(
            "{}\n\n{}\n\n(full text in document `handoff-x.md`)",
            "a".repeat(1000),
            "b".repeat(500)
        )
    );
    assert!(out.encode_utf16().count() <= SUMMARY_TEXT_MAX);
}

// Ported from handoff-overflow.test.ts "falls back to newline, space, then a hard cut"
#[test]
fn falls_back() {
    let a = "a".repeat(100);
    let b = "b".repeat(3000);
    for sep in ["\n", " "] {
        assert!(
            cut_summary_text(&format!("{a}{sep}{b}"), "d").starts_with(&format!("{a}\n\n(full"))
        );
    }
    let hard = cut_summary_text(&"z".repeat(5000), "d");
    assert!(hard.starts_with(&"z".repeat(1800)));
    assert!(hard.encode_utf16().count() <= SUMMARY_TEXT_MAX);
}

// Ported from handoff-overflow.test.ts "renders the sections"
#[test]
fn renders_sections() {
    assert_eq!(
        handoff_document("2026-01-02", "C", "", &["a.ts".to_string()]),
        "# Handoff 2026-01-02\n\n## Changed\n\nC\n\n## Remaining\n\nNone\n\n## Files\n\n- `a.ts`\n"
    );
}
