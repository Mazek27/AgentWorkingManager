//! Commit helpers of `index.ts` (`shaMatches`).

use super::js_trim;

/// Port of `shaMatches`: true when SHAs `a` and `b` name the same commit: equal, or one is a prefix of the other
/// (trimmed, case-insensitive).
pub fn sha_matches(a: &str, b: &str) -> bool {
    let x = js_trim(a).to_lowercase();
    let y = js_trim(b).to_lowercase();
    x.starts_with(&y) || y.starts_with(&x)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "abcdef1234567890abcdef1234567890abcdef12";

    #[test]
    fn matches_equal_shas_and_prefixes_either_way_case_insensitive() {
        assert!(sha_matches(SHA, SHA));
        assert!(sha_matches("ABCDEF1", SHA));
        assert!(sha_matches(SHA, "abcdef1"));
        assert!(!sha_matches("abcdef2", SHA));
    }
}
