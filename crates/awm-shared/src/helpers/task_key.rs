//! Task keys (`AWM-12`) of `index.ts`: `PROJECT_KEY_RE`, `ProjectKeySchema`, `TASK_KEY_RE`, `parseTaskKey`,
//! `formatTaskKey`, `findTaskKeys`, `deriveProjectKey`.

use super::js_trim;
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// Error message of `ProjectKeySchema`.
pub const PROJECT_KEY_MESSAGE: &str =
    "Project key must be 2-10 letters/digits starting with a letter";

static PROJECT_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z][A-Z0-9]{1,9}$").unwrap());
// `TASK_KEY_RE` is case-insensitive in JS (ASCII only); spelled out so Rust's Unicode case folding cannot widen it.
static TASK_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})$").unwrap());
// `TASK_KEY_IN_TEXT_SOURCE` without its look-arounds; `find_task_keys` checks the neighbours itself.
static TASK_KEY_IN_TEXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})").unwrap());

/// Port of `PROJECT_KEY_RE.test`: 2-10 upper-case letters/digits, starting with a letter.
pub fn is_project_key(s: &str) -> bool {
    PROJECT_KEY_RE.is_match(s)
}

/// Port of `ProjectKeySchema`: trimmed and upper-cased, then checked against `PROJECT_KEY_RE`.
pub fn parse_project_key(raw: &str) -> Result<String, &'static str> {
    let key = js_trim(raw).to_uppercase();
    if is_project_key(&key) {
        Ok(key)
    } else {
        Err(PROJECT_KEY_MESSAGE)
    }
}

/// Port of `TASK_KEY_RE.test`: a whole string is a task key `KEY-N`.
pub fn is_task_key(s: &str) -> bool {
    TASK_KEY_RE.is_match(s)
}

/// A parsed task key reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTaskKey {
    pub project_key: String,
    pub number: u64,
}

/// Port of `parseTaskKey`: a whole task key reference (`AWM-12`, `awm-12`; surrounding whitespace ignored).
pub fn parse_task_key(reference: &str) -> Option<ParsedTaskKey> {
    let m = TASK_KEY_RE.captures(js_trim(reference))?;
    Some(ParsedTaskKey {
        project_key: m[1].to_ascii_uppercase(),
        number: m[2].parse().ok()?,
    })
}

/// Port of `formatTaskKey`: `AWM`, 12 -> `AWM-12`.
pub fn format_task_key(project_key: &str, number: u64) -> String {
    format!("{project_key}-{number}")
}

/// Port of `findTaskKeys`: task keys mentioned in free text (normalised to upper case), unique, in order of first
/// appearance. Same as the JS `(?<![A-Za-z0-9])...(?![A-Za-z0-9])` matcher: a match must not touch an ASCII
/// letter/digit on either side.
pub fn find_task_keys(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in TASK_KEY_IN_TEXT_RE.captures_iter(text) {
        let whole = m.get(0).unwrap();
        let before = text[..whole.start()].chars().next_back();
        let after = text[whole.end()..].chars().next();
        if before.is_some_and(|c| c.is_ascii_alphanumeric())
            || after.is_some_and(|c| c.is_ascii_alphanumeric())
        {
            continue;
        }
        let Ok(n) = m[2].parse::<u64>() else { continue };
        let key = format_task_key(&m[1].to_ascii_uppercase(), n);
        if !out.contains(&key) {
            out.push(key);
        }
    }
    out
}

static CAMEL_1: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-z])([A-Z])").unwrap());
static CAMEL_2: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([A-Z]+)([A-Z][a-z])").unwrap());
static NON_ALNUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9]+").unwrap());

/// Port of `deriveProjectKey`: a project key from its name; always a valid project key and not in `taken`
/// (compared case-insensitively).
pub fn derive_project_key<I, S>(name: &str, taken: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let used: HashSet<String> = taken
        .into_iter()
        .map(|t| t.as_ref().to_uppercase())
        .collect();
    // NFD, then drop the combining marks U+0300..U+036F.
    let ascii: String = name
        .nfd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .collect();
    let spaced = CAMEL_1.replace_all(&ascii, "$1 $2");
    let spaced = CAMEL_2.replace_all(&spaced, "$1 $2");
    let words: Vec<&str> = NON_ALNUM.split(&spaced).filter(|w| !w.is_empty()).collect();
    let mut base: String = if words.len() > 1 {
        words
            .iter()
            .take(5)
            .filter_map(|w| w.chars().next())
            .collect()
    } else {
        words
            .first()
            .map(|w| w.chars().take(3).collect())
            .unwrap_or_default()
    };
    base = base.to_uppercase();
    if base.is_empty() {
        base = "PX".to_string();
    }
    if !base.starts_with(|c: char| c.is_ascii_uppercase()) {
        base = format!("P{base}");
    }
    if base.len() < 2 {
        base.push('X');
    }
    let mut key = base.clone();
    let mut n = 2;
    while used.contains(&key) {
        let suffix = n.to_string();
        key = format!("{}{suffix}", &base[..base.len().min(10 - suffix.len())]);
        n += 1;
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_task_keys_cases() {
        let cases: &[(&str, &[&str])] = &[
            ("feat/awm-12-x", &["AWM-12"]),
            ("AWM-12: fix", &["AWM-12"]),
            ("[AWM-12]", &["AWM-12"]),
            ("(awm-3)", &["AWM-3"]),
            ("fooAWM-12", &["FOOAWM-12"]),
            ("abcdefghijkAWM-12", &[]),
            ("1AWM-12", &[]),
            ("AWM-12x", &[]),
            ("AWM-012", &[]),
            ("a-1", &[]),
            ("AWM-0", &[]),
            ("AWM-1234567890", &[]),
            ("", &[]),
        ];
        for (text, expected) in cases {
            assert_eq!(find_task_keys(text), *expected, "{text:?}");
        }
    }

    #[test]
    fn finds_several_keys_in_order_and_de_duplicates() {
        assert_eq!(
            find_task_keys("fix ORB-7 and awm-12, see AWM-12 again; also x2-5"),
            ["ORB-7", "AWM-12", "X2-5"]
        );
    }

    #[test]
    fn matches_the_ts_on_non_ascii_neighbours_and_unicode_names() {
        assert_eq!(
            find_task_keys("a-AWM-12 AWM-12-3 AWM-1\u{e9}"),
            ["AWM-12", "AWM-1"]
        );
        assert_eq!(
            derive_project_key("\u{dc}n\u{ef}code W\u{f6}rld", [] as [&str; 0]),
            "UW"
        );
    }

    #[test]
    fn is_stateless_across_calls() {
        assert_eq!(find_task_keys("AWM-1"), ["AWM-1"]);
        assert_eq!(find_task_keys("AWM-1"), ["AWM-1"]);
    }

    #[test]
    fn parse_task_key_parses_and_upper_cases() {
        let k = |p: &str, n| {
            Some(ParsedTaskKey {
                project_key: p.to_string(),
                number: n,
            })
        };
        assert_eq!(parse_task_key("AWM-12"), k("AWM", 12));
        assert_eq!(parse_task_key("awm-12"), k("AWM", 12));
        assert_eq!(parse_task_key("  Awm-1 "), k("AWM", 1));
    }

    #[test]
    fn parse_task_key_rejects() {
        for r in [
            "#AWM-12",
            "AWM-012",
            "AWM-0",
            "AWM-",
            "A-1",
            "AWM-12x",
            "x AWM-12",
            "AWM-1234567890",
            "abc",
            "",
        ] {
            assert_eq!(parse_task_key(r), None, "{r:?}");
        }
    }

    #[test]
    fn formats() {
        assert_eq!(format_task_key("AWM", 12), "AWM-12");
        assert_eq!(
            parse_task_key(&format_task_key("AB1", 999999999)),
            Some(ParsedTaskKey {
                project_key: "AB1".to_string(),
                number: 999999999
            })
        );
    }

    #[test]
    fn project_key_schema_trims_and_upper_cases() {
        assert_eq!(parse_project_key(" awm ").as_deref(), Ok("AWM"));
        for v in ["a", "1ab", "ab-c", "abcdefghijk", ""] {
            assert_eq!(parse_project_key(v), Err(PROJECT_KEY_MESSAGE), "{v:?}");
        }
    }

    #[test]
    fn derive_project_key_cases() {
        let cases = [
            ("AgentWorkingManager", "AWM"),
            ("my project", "MP"),
            ("board", "BOA"),
            ("42 things", "P4T"),
            ("2024", "P202"),
            ("a", "AX"),
            ("", "PX"),
            ("!!!", "PX"),
            ("Café Münster", "CM"),
            ("one two three four five six seven", "OTTFF"),
            ("XMLParser", "XP"),
            ("agent-working_manager", "AWM"),
        ];
        for (name, key) in cases {
            let got = derive_project_key(name, [] as [&str; 0]);
            assert_eq!(got, key, "{name:?}");
            assert!(is_project_key(&got));
        }
    }

    #[test]
    fn appends_2_3_on_collision_case_insensitive() {
        assert_eq!(derive_project_key("AgentWorkingManager", ["awm"]), "AWM2");
        assert_eq!(
            derive_project_key("AgentWorkingManager", ["AWM", "AWM2"]),
            "AWM3"
        );
        assert_eq!(derive_project_key("board", HashSet::from(["BOA"])), "BOA2");
    }

    #[test]
    fn keeps_the_key_within_10_characters() {
        assert_eq!(derive_project_key("a b c d e f", ["ABCDE"]), "ABCDE2");
        let many: Vec<String> = std::iter::once("AWM".to_string())
            .chain((0..8).map(|i| format!("AWM{}", i + 2)))
            .collect();
        assert_eq!(derive_project_key("AgentWorkingManager", many), "AWM10");
    }
}
