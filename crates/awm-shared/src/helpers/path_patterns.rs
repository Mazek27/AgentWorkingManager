//! Port of `pathPatterns.ts`: path patterns of advisory path reservations (reserve_paths).
//!
//! - Paths are repo-relative; backslashes become `/`, leading `./`, `.` segments, repeated and trailing slashes go.
//! - `*` and `?` match within one segment; a whole `**` segment matches zero or more segments.
//! - A pattern without glob chars is a directory prefix; a glob matches only the paths it describes.
//!
//! Segment globs are matched over UTF-16 units, as the TS regexes (no `u` flag) do.

use super::js_trim;
use std::collections::HashMap;

/// Port of `normalizePathPattern`: `/` separators, no leading `./`, no empty or `.` segments.
pub fn normalize_path_pattern(raw: &str) -> String {
    js_trim(raw)
        .replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

/// Port of `isGlobPattern`: whether a pattern contains `*` or `?`.
pub fn is_glob_pattern(pattern: &str) -> bool {
    pattern.contains(['*', '?'])
}

fn split_segments(norm: &str) -> Vec<String> {
    if norm.is_empty() {
        Vec::new()
    } else {
        norm.split('/').map(str::to_string).collect()
    }
}

/// Segments of a pattern; a literal pattern gets a trailing `**` (it covers everything below it).
fn pattern_segments(pattern: &str) -> Vec<String> {
    let norm = normalize_path_pattern(pattern);
    let mut segs = split_segments(&norm);
    if !is_glob_pattern(&norm) {
        segs.push("**".to_string());
    }
    segs
}

/// One glob segment against one path segment (`*` / `**` = any run, `?` = one UTF-16 unit; everything else literal).
fn segment_matches(seg: &str, text: &str) -> bool {
    let p: Vec<u16> = seg.encode_utf16().collect();
    let t: Vec<u16> = text.encode_utf16().collect();
    let (star, q) = (b'*' as u16, b'?' as u16);
    let (mut i, mut j) = (0, 0);
    let mut backtrack: Option<(usize, usize)> = None;
    while j < t.len() {
        if i < p.len() && p[i] == star {
            backtrack = Some((i, j));
            i += 1;
        } else if i < p.len() && (p[i] == q || p[i] == t[j]) {
            i += 1;
            j += 1;
        } else if let Some((si, sj)) = backtrack {
            backtrack = Some((si, sj + 1));
            i = si + 1;
            j = sj + 1;
        } else {
            return false;
        }
    }
    p[i..].iter().all(|&u| u == star)
}

/// Literal text before the first and after the last glob char of a segment.
fn literal_ends(seg: &str) -> (&str, &str) {
    let first = seg.find(['*', '?']).unwrap_or(0);
    let last = seg.rfind(['*', '?']).map_or(0, |i| i + 1);
    (&seg[..first], &seg[last..])
}

/// Whether two segments can name the same entry (exact for literal/glob pairs, approximate for two globs).
fn segments_overlap(a: &str, b: &str) -> bool {
    match (is_glob_pattern(a), is_glob_pattern(b)) {
        (false, false) => a == b,
        (false, true) => segment_matches(b, a),
        (true, false) => segment_matches(a, b),
        (true, true) => {
            let ((pre_a, suf_a), (pre_b, suf_b)) = (literal_ends(a), literal_ends(b));
            (pre_a.starts_with(pre_b) || pre_b.starts_with(pre_a))
                && (suf_a.ends_with(suf_b) || suf_b.ends_with(suf_a))
        }
    }
}

fn lists_overlap(
    a: &[String],
    b: &[String],
    i: usize,
    j: usize,
    memo: &mut HashMap<(usize, usize), bool>,
) -> bool {
    if let Some(&hit) = memo.get(&(i, j)) {
        return hit;
    }
    let res = if i == a.len() && j == b.len() {
        true
    } else if i < a.len() && a[i] == "**" {
        lists_overlap(a, b, i + 1, j, memo) || (j < b.len() && lists_overlap(a, b, i, j + 1, memo))
    } else if j < b.len() && b[j] == "**" {
        lists_overlap(a, b, i, j + 1, memo) || (i < a.len() && lists_overlap(a, b, i + 1, j, memo))
    } else if i == a.len() || j == b.len() {
        false
    } else {
        segments_overlap(&a[i], &b[j]) && lists_overlap(a, b, i + 1, j + 1, memo)
    };
    memo.insert((i, j), res);
    res
}

/// Port of `pathMatchesPattern`: whether `path` falls under `pattern` (a literal pattern matches itself and
/// everything below it, a glob pattern the paths it describes). Glob chars in `path` are taken literally.
pub fn path_matches_pattern(path: &str, pattern: &str) -> bool {
    let path_segs = split_segments(&normalize_path_pattern(path));
    let pat = pattern_segments(pattern);
    fn go(
        path: &[String],
        pat: &[String],
        i: usize,
        j: usize,
        memo: &mut HashMap<(usize, usize), bool>,
    ) -> bool {
        if let Some(&hit) = memo.get(&(i, j)) {
            return hit;
        }
        let res = if j == pat.len() {
            i == path.len()
        } else if pat[j] == "**" {
            go(path, pat, i, j + 1, memo) || (i < path.len() && go(path, pat, i + 1, j, memo))
        } else if i == path.len() {
            false
        } else {
            let seg = &pat[j];
            let ok = if is_glob_pattern(seg) {
                segment_matches(seg, &path[i])
            } else {
                *seg == path[i]
            };
            ok && go(path, pat, i + 1, j + 1, memo)
        };
        memo.insert((i, j), res);
        res
    }
    go(&path_segs, &pat, 0, 0, &mut HashMap::new())
}

/// Port of `pathPatternsOverlap`: whether two reservation patterns can cover a common path (advisory: overlap of
/// two globs is approximate and errs towards a warning).
pub fn path_patterns_overlap(a: &str, b: &str) -> bool {
    if normalize_path_pattern(a) == normalize_path_pattern(b) {
        return true;
    }
    lists_overlap(
        &pattern_segments(a),
        &pattern_segments(b),
        0,
        0,
        &mut HashMap::new(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize() {
        let cases = [
            ("./src/a.ts", "src/a.ts"),
            (".\\src\\a.ts", "src/a.ts"),
            ("src//web/", "src/web"),
            ("  src/./a.ts ", "src/a.ts"),
            ("./", ""),
        ];
        for (raw, want) in cases {
            assert_eq!(normalize_path_pattern(raw), want, "{raw}");
        }
    }

    #[test]
    fn matches() {
        let cases = [
            // literal = itself and everything below it
            ("src/a.ts", "src/a.ts", true),
            ("src/web/a.ts", "src/web", true),
            ("src/web/a.ts", "./src/web/", true),
            ("src\\web\\a.ts", "src/web", true),
            ("src/webx/a.ts", "src/web", false),
            ("src", "src/web", false),
            // * and ? stay within one segment
            ("src/a.ts", "src/*.ts", true),
            ("src/web/a.ts", "src/*.ts", false),
            ("src/a.ts", "src/?.ts", true),
            ("src/ab.ts", "src/?.ts", false),
            // ** spans segments, including none
            ("src/a.ts", "src/**/*.ts", true),
            ("src/web/deep/a.ts", "src/**/*.ts", true),
            ("src/web/a.tsx", "src/**/*.ts", false),
            ("src/web/a.tsx", "src/**", true),
            ("README.md", "**/*.md", true),
            ("docs/x/y.md", "**/*.md", true),
            // a glob matches only what it describes, not what is below it
            ("src/web/a.ts", "src/*", false),
            ("src/web", "src/*", true),
            // regex specials are literal
            ("a+b/(x).ts", "a+b/(x).ts", true),
            ("a+b/x.ts", "a+b/*.ts", true),
            ("aab/x.ts", "a+b/*.ts", false),
        ];
        for (path, pattern, want) in cases {
            assert_eq!(
                path_matches_pattern(path, pattern),
                want,
                "{path} under {pattern}"
            );
        }
    }

    #[test]
    fn overlap() {
        let cases = [
            ("src/a.ts", "./src/a.ts", true),
            ("src", "src/web/a.ts", true),
            ("src/web", "src/api", false),
            ("src/a.ts", "src/b.ts", false),
            ("src/**", "src/web/*.tsx", true),
            ("src/web", "src/**/*.ts", true),
            ("docs", "src/**/*.ts", false),
            ("*.md", "src/**", false),
            ("**/*.md", "src/*.ts", false),
            ("**/*.md", "docs/a.md", true),
            ("src/*/foo.ts", "src/web/*.ts", true),
            ("src/**/*.ts", "src/web/*.tsx", false),
            ("packages/*/src", "packages/server", true),
            ("packages/*/src", "packages/server/test", false),
            ("", "anything/at/all", true),
        ];
        for (a, b, want) in cases {
            assert_eq!(path_patterns_overlap(a, b), want, "{a} vs {b}");
            assert_eq!(path_patterns_overlap(b, a), want, "{b} vs {a}");
        }
    }

    #[test]
    fn stays_fast_on_many_double_star_segments() {
        let a = vec!["**"; 40].join("/");
        let b = format!("{}/x", vec!["**"; 40].join("/"));
        assert!(!path_patterns_overlap(&format!("{a}/y"), &b));
    }

    #[test]
    fn segment_glob_edge_cases() {
        assert!(segment_matches("*", ""));
        assert!(segment_matches("a*b*c", "aXXbYYc"));
        assert!(!segment_matches("a*b*c", "aXXbYY"));
        assert!(segment_matches("**", "anything"));
        // `?` is one UTF-16 unit, like the JS regex without the `u` flag: it does not cover an astral char.
        assert!(!segment_matches("a?b", "a\u{1F600}b"));
        assert!(segment_matches("a??b", "a\u{1F600}b"));
    }
}
