//! Port of `repoUrl.ts`: canonical form of a git remote URL (CONTRACT "Projects"). The TS, the plugin copy and this
//! file all run the case table `packages/shared/src/repoUrl.cases.json`.

use super::{JS_DOT, JS_SPACE_CLASS, is_js_space, js_trim};
use fancy_regex::Regex;
use regex::Regex as PlainRegex;
use std::sync::LazyLock;

/// URL schemes git uses for network remotes; anything else is not a repository identity.
const NETWORK_SCHEMES: [&str; 6] = ["https", "http", "ssh", "git+ssh", "ssh+git", "git"];

/// `scheme://[userinfo@]host[:port][/path][?query][#fragment]`.
static URL_FORM_RE: LazyLock<PlainRegex> = LazyLock::new(|| {
    PlainRegex::new(&format!(
        r"^([A-Za-z][A-Za-z0-9+.-]*)://(?:[^/?#]*@)?([^/?#:@]+)(?::([0-9]*))?(/[^?#]*)?(?:[?#]{JS_DOT}*)?$"
    ))
    .unwrap()
});

/// scp-like `[user@]host:path` (git's rule: no `/` before the first `:`). Needs the look-ahead and the backtracking
/// of the JS engine, hence fancy-regex.
static SCP_FORM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^(?:[^@/{JS_SPACE_CLASS}]+@)?([^:/{JS_SPACE_CLASS}@]+):(?!//)({JS_DOT}+)$"
    ))
    .unwrap()
});

static HOST_RE: LazyLock<PlainRegex> = LazyLock::new(|| {
    PlainRegex::new(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$")
        .unwrap()
});

fn canonical_path(raw_path: &str) -> Option<String> {
    if raw_path.chars().any(|c| is_js_space(c) || c == '\\') {
        return None;
    }
    let mut segments: Vec<String> = raw_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if let Some(last) = segments.last_mut() {
        // `.replace(/\.git$/i, '')`: ASCII case-insensitive; an emptied last segment is dropped.
        let n = last.len();
        if n >= 4 && last.is_char_boundary(n - 4) && last[n - 4..].eq_ignore_ascii_case(".git") {
            last.truncate(n - 4);
        }
        if last.is_empty() {
            segments.pop();
        }
    }
    if segments.is_empty() || segments.iter().any(|s| s == "." || s == "..") {
        return None;
    }
    Some(segments.join("/"))
}

/// Port of `canonicalRepoUrl`: any git remote (`git@github.com:Owner/Repo.git`, `ssh://git@host:22/o/r`,
/// `https://user:token@host/o/r.git/`) into `https://<host>/<path>`: host lower-cased (`www.github.com` ->
/// `github.com`), userinfo, port, query and fragment dropped, path case kept, no trailing `/` and no `.git`.
/// None for empty or unparseable input and for local remotes. Never panics.
pub fn canonical_repo_url(raw: Option<&str>) -> Option<String> {
    let s = js_trim(raw?);
    if s.is_empty() {
        return None;
    }
    let (host, path): (String, String);
    if let Some(url) = URL_FORM_RE.captures(s) {
        if !NETWORK_SCHEMES.contains(&url[1].to_lowercase().as_str()) {
            return None;
        }
        host = url[2].to_string();
        path = url.get(4).map_or("", |m| m.as_str()).to_string();
    } else if !s.contains("://") {
        let scp = SCP_FORM_RE.captures(s).ok().flatten()?;
        host = scp[1].to_string();
        path = scp[2].to_string();
        // A bare `host:path` without a dot in the host is a Windows drive or an ssh alias, not a resolvable host.
        if !host.contains('.') && host.to_lowercase() != "localhost" {
            return None;
        }
    } else {
        return None;
    }
    let mut host = host.to_lowercase();
    if host.ends_with('.') {
        host.pop();
    }
    if !HOST_RE.is_match(&host) {
        return None;
    }
    if host == "www.github.com" {
        host = "github.com".to_string();
    }
    let canonical = canonical_path(&path)?;
    Some(format!("https://{host}/{canonical}"))
}

/// Port of `sameRepoUrl`: true when both remotes canonicalise and match case-insensitively.
pub fn same_repo_url(a: Option<&str>, b: Option<&str>) -> bool {
    match (canonical_repo_url(a), canonical_repo_url(b)) {
        (Some(ca), Some(cb)) => ca.to_lowercase() == cb.to_lowercase(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// The one case table, shared with the TS test and the plugin copy.
    fn cases() -> Value {
        serde_json::from_str(include_str!(
            "../../../../packages/shared/src/repoUrl.cases.json"
        ))
        .unwrap()
    }

    /// A JSON case value as the TS input: a string stays one, null is `null`; anything else is "not a string".
    fn as_input(v: &Value) -> Option<&str> {
        v.as_str()
    }

    #[test]
    fn canonical_repo_url_table() {
        let cases = cases();
        let table = cases["canonical"].as_array().unwrap();
        assert!(!table.is_empty());
        for pair in table {
            let (raw, expected) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
            assert_eq!(
                canonical_repo_url(Some(raw)).as_deref(),
                Some(expected),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn invalid_inputs_are_none() {
        let cases = cases();
        let invalid = cases["invalid"].as_array().unwrap();
        assert!(!invalid.is_empty());
        for raw in invalid {
            assert_eq!(canonical_repo_url(as_input(raw)), None, "{raw:?}");
        }
        assert_eq!(canonical_repo_url(None), None);
    }

    #[test]
    fn never_panics_on_odd_input() {
        let cases = cases();
        for raw in cases["odd"].as_array().unwrap() {
            let _ = canonical_repo_url(as_input(raw));
        }
        let _ = canonical_repo_url(Some(&"x".repeat(10_000)));
    }

    #[test]
    fn same_repo_url_table() {
        let cases = cases();
        let table = cases["same"].as_array().unwrap();
        assert!(!table.is_empty());
        for row in table {
            let (a, b, expected) = (
                as_input(&row[0]),
                as_input(&row[1]),
                row[2].as_bool().unwrap(),
            );
            assert_eq!(same_repo_url(a, b), expected, "{a:?} vs {b:?}");
        }
    }

    #[test]
    fn same_repo_url_is_false_when_either_side_is_missing() {
        assert!(!same_repo_url(Some("https://github.com/o/r"), None));
        assert!(!same_repo_url(None, None));
    }
}
