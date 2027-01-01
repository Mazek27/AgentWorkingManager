//! Recognizing git / gh commands (`awm-shell`) and their output.

use std::sync::LazyLock;

use regex_lite::{Captures, Regex};

pub use awm_shell::{
    MergeTarget, gate_command, gh_pr_merge_targets, is_gh_pr_create, is_gh_pr_merge, is_git_commit,
};

/// JavaScript's `\s`, as the inside of a class.
const S: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// Compiles a pattern where `\s` / `\S` stand for JavaScript's (never used inside a class here).
pub(crate) fn re(pattern: &str) -> Regex {
    let pattern = pattern
        .replace(r"\s", &format!("[{S}]"))
        .replace(r"\S", &format!("[^{S}]"));
    Regex::new(&pattern).expect("regex")
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// The index of the first byte at or after `from` that is not in `set`.
fn skip(b: &[u8], mut from: usize, set: &[u8]) -> usize {
    while b.get(from).is_some_and(|c| set.contains(c)) {
        from += 1;
    }
    from
}

/// A heredoc at `at` (`<<EOF`): `(end of the header line, end of the terminator line)`.
fn heredoc(b: &[u8], at: usize) -> Option<(usize, usize)> {
    if !b[at..].starts_with(b"<<") {
        return None;
    }
    let mut i = at + 2;
    if b.get(i) == Some(&b'-') {
        i += 1;
    }
    i = skip(b, i, b" \t");
    let quote = b.get(i).copied().filter(|c| *c == b'\'' || *c == b'"');
    i += usize::from(quote.is_some());
    let word_end = i + b[i..].iter().take_while(|c| is_word(**c)).count();
    let word = &b[i..word_end];
    if word.is_empty() || quote.is_some_and(|q| b.get(word_end) != Some(&q)) {
        return None;
    }
    let header_end = word_end + b[word_end..].iter().position(|c| *c == b'\n')?;
    // Without quotes the delimiter may be any prefix of the word: the longest one with a terminator line wins, then
    // the earliest line.
    let mut best: Option<(usize, usize)> = None;
    let mut line = header_end + 1;
    while let Some(nl) = b[line..].iter().position(|c| *c == b'\n') {
        line += nl + 1;
        let from = skip(b, line, b" \t");
        let to = from + b[from..].iter().take_while(|c| is_word(**c)).count();
        let end = skip(b, to, b" \t");
        let delim = &b[from..to];
        let fits = if quote.is_some() {
            delim == word
        } else {
            !delim.is_empty() && word.starts_with(delim)
        };
        if fits
            && matches!(b.get(end), None | Some(b'\n'))
            && best.is_none_or(|x| delim.len() > x.0)
        {
            best = Some((delim.len(), end));
            if delim == word {
                break;
            }
        }
    }
    best.map(|(_, end)| (header_end, end))
}

/// The end of the quoted string or here-string that starts at `at`.
fn quoted(b: &[u8], at: usize) -> Option<usize> {
    let find = |from: usize, what: &[u8]| {
        let rest = b.get(from..)?;
        let n = rest.windows(what.len()).position(|w| w == what)?;
        Some(from + n + what.len())
    };
    match (b[at], b.get(at + 1)) {
        (b'@', Some(&q @ (b'\'' | b'"'))) => find(at + 2, &[q, b'@']),
        (b'\'', _) => find(at + 1, b"'"),
        (b'"', _) => {
            let mut i = at + 1;
            loop {
                match *b.get(i)? {
                    b'"' => return Some(i + 1),
                    b'\\' => {
                        // `\\.`: not before a line terminator (LF, CR, U+2028, U+2029) or the end.
                        let next = &b[i + 1..];
                        if next.is_empty()
                            || next.starts_with(b"\n")
                            || next.starts_with(b"\r")
                            || next.starts_with("\u{2028}".as_bytes())
                            || next.starts_with("\u{2029}".as_bytes())
                        {
                            return None;
                        }
                        i += 2;
                    }
                    _ => i += 1,
                }
            }
        }
        _ => None,
    }
}

/// The command with the contents of quoted strings and heredoc bodies removed, so quoted text never matches (for
/// `test_parsers::detect_runner`).
pub fn blank_quoted(command: &str) -> String {
    let b = command.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i..].starts_with(b"<<<") {
            // A here-string: no body follows.
            out.extend_from_slice(b"<<<");
            i += 3;
        } else if let Some((header_end, end)) = heredoc(b, i) {
            out.extend_from_slice(&b[i..header_end]);
            i = end;
        } else if let Some(end) = quoted(b, i) {
            out.extend_from_slice(b"\"\"");
            i = end;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    // Only whole ASCII-delimited ranges are dropped, so this stays UTF-8.
    String::from_utf8_lossy(&out).into_owned()
}

/// The last pull request URL in a text, or `''`.
pub fn pr_url_from(text: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| re(&pr_url_pattern()));
    RE.find_iter(text)
        .last()
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default()
}

fn pr_url_pattern() -> String {
    format!(r#"https?://[^{S}"'<>]+/pull/[0-9]+"#)
}

fn group(caps: Option<Captures<'_>>) -> String {
    caps.and_then(|c| c.get(1))
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default()
}

/// PR number of the last PR URL, else of gh's `pull request OWNER/REPO#<n>`, or `''`.
pub fn pr_number_from(text: &str) -> String {
    static WORDS: LazyLock<Regex> =
        LazyLock::new(|| re(r"(?i)pull request (?:[0-9a-z_.-]+/[0-9a-z_.-]+)?#([0-9]+)"));
    let url = pr_url_from(text);
    if !url.is_empty() {
        let digits = url.trim_end_matches(|c: char| c.is_ascii_digit()).len();
        return url[digits..].to_owned();
    }
    group(WORDS.captures(text))
}

/// Task reference of `[awm:<taskId>]` or `[AWM-12]` in a message, or `''`.
pub fn commit_marker(message: &str) -> String {
    static ID: LazyLock<Regex> = LazyLock::new(|| re(r"\[awm:([A-Za-z0-9_-]{4,32})\]"));
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| re(r"\[([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8})\]"));
    group(ID.captures(message).or_else(|| KEY.captures(message)))
}

/// SHA of git's `[branch abc1234] message` line, or `''`.
pub fn commit_sha_from(text: &str) -> String {
    // `^` with JavaScript's `m` flag: after any line terminator.
    static RE: LazyLock<Regex> =
        LazyLock::new(|| re(r"(?:^|[\r\n\u{2028}\u{2029}])\[(?:[^\]\n]*\s)?([0-9a-f]{7,40})\]"));
    group(RE.captures(text))
}
