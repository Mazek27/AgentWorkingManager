//! Ported from `review-heuristics.test.ts`.

use super::*;

// Ported from review-heuristics.test.ts "normaliseTitle"
#[test]
fn normalise_title_lowercases_strips_punctuation_and_collapses_spaces() {
    assert_eq!(normalise_title("  Add   Login-Page!! "), "add login page");
}

#[test]
fn normalise_title_strips_conventional_prefixes() {
    assert_eq!(normalise_title("feat: Add login"), "add login");
    assert_eq!(normalise_title("fix(web): Broken button"), "broken button");
    assert_eq!(normalise_title("#abc123 Broken button"), "broken button");
    assert_eq!(normalise_title("proposal: Add login"), "add login");
    assert_eq!(normalise_title("feat(api)!: fix(x): Thing"), "thing");
}

#[test]
fn normalise_title_strips_accents_and_keeps_non_latin_letters() {
    assert_eq!(
        normalise_title("Zażółć gęślą jaźń café"),
        "zazołc gesla jazn cafe"
    );
    assert_eq!(normalise_title("日本語 テスト"), "日本語 テスト");
}

#[test]
fn normalise_title_drops_stop_words_but_keeps_verbs() {
    assert_eq!(
        normalise_title("Add the tests to a module"),
        "add tests module"
    );
    assert_eq!(title_tokens("Remove the cache"), ["remove", "cache"]);
}

#[test]
fn normalise_title_returns_empty_for_empty_ish_titles() {
    assert_eq!(normalise_title("feat:"), "");
    assert_eq!(normalise_title("!!! the of"), "");
}

// Ported from review-heuristics.test.ts "titleSimilarity"
#[test]
fn similarity_is_1_for_identical_and_case_punctuation_variants() {
    assert_eq!(title_similarity("Add login page", "Add login page"), 1.0);
    assert_eq!(title_similarity("Add login page", "add LOGIN-page!"), 1.0);
    assert_eq!(
        title_similarity("feat: Add login page", "Add login page"),
        1.0
    );
}

#[test]
fn similarity_uses_containment_for_add_x_vs_add_x_to_y() {
    assert_eq!(
        title_similarity(
            "Add review heuristics",
            "Add review heuristics to the digest module"
        ),
        1.0
    );
}

#[test]
fn similarity_keeps_unrelated_titles_below_0_8() {
    assert!(title_similarity("Add login page", "Refactor database migrations") < 0.8);
}

#[test]
fn similarity_does_not_merge_opposite_verbs() {
    assert!(title_similarity("Add cache", "Remove cache") < 0.8);
}

#[test]
fn similarity_is_0_for_empty_titles() {
    assert_eq!(title_similarity("", ""), 0.0);
    assert_eq!(title_similarity("feat:", "feat:"), 0.0);
}

#[test]
fn similarity_treats_accent_variants_as_equal() {
    assert_eq!(title_similarity("Café menu", "cafe menu"), 1.0);
}

// Ported from review-heuristics.test.ts "findDuplicates"
fn t(n: i64) -> String {
    use chrono::{SecondsFormat, TimeZone, Utc};
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0)
        .unwrap()
        .checked_add_signed(chrono::Duration::minutes(n))
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn item(id: &str, title: &str, at: String) -> DuplicateItem {
    DuplicateItem {
        id: id.into(),
        title: title.into(),
        created_at: at,
    }
}

fn pair(task: &str, other: &str, score: f64) -> DuplicatePair {
    DuplicatePair {
        task_id: task.into(),
        other_task_id: other.into(),
        score,
    }
}

#[test]
fn reports_each_pair_once_newer_as_task_id() {
    let r = find_duplicates(
        &[
            item("old", "Add login page", t(1)),
            item("new", "add login page.", t(2)),
            item("other", "Refactor migrations", t(3)),
        ],
        0.8,
        1000,
    );
    assert_eq!(r, [pair("new", "old", 1.0)]);
}

#[test]
fn sorts_by_score_desc_then_task_id() {
    let r = find_duplicates(
        &[
            item("a", "Implement websocket reconnect backoff", t(1)),
            item("b", "Implement websocket reconnect backoff logic", t(2)),
            item("c", "Write docs for plugin install", t(3)),
            item("d", "Write docs for plugin install", t(4)),
        ],
        0.8,
        1000,
    );
    let ids: Vec<String> = r
        .iter()
        .map(|p| format!("{}:{}", p.task_id, p.other_task_id))
        .collect();
    assert_eq!(ids, ["b:a", "d:c"]);
    assert!(r.iter().all(|p| p.score >= 0.8));
}

#[test]
fn never_matches_empty_normalised_titles() {
    let r = find_duplicates(&[item("a", "feat:", t(1)), item("b", "!!!", t(2))], 0.5, 10);
    assert!(r.is_empty());
}

#[test]
fn keeps_only_the_newest_max_tasks() {
    let items = [
        item("oldest", "Same title here", t(1)),
        item("mid", "Same title here", t(2)),
        item("newest", "Same title here", t(3)),
    ];
    assert_eq!(
        find_duplicates(&items, 0.8, 2),
        [pair("newest", "mid", 1.0)]
    );
    assert!(find_duplicates(&items, 0.8, 1).is_empty());
    assert!(find_duplicates(&items, 0.8, 0).is_empty());
}

#[test]
fn handles_1000_items_quickly() {
    let words = [
        "alpha", "beta", "gamma", "delta", "omega", "sigma", "kappa", "theta", "zeta", "lambda",
    ];
    let items: Vec<DuplicateItem> = (0..1000usize)
        .map(|i| {
            item(
                &format!("t{i}"),
                &format!(
                    "Task {} {} number {i} {}",
                    words[i % 10],
                    words[(i * 7) % 10],
                    words[(i * 3) % 10]
                ),
                t(i as i64),
            )
        })
        .collect();
    let start = std::time::Instant::now();
    let _ = find_duplicates(&items, 0.8, 1000);
    // A guard against a runaway algorithm, not a benchmark: generous so a loaded host does not trip it.
    assert!(start.elapsed().as_secs() < 120);
}
