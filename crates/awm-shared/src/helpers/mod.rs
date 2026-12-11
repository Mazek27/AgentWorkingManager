//! Pure helper functions of `packages/shared/src` (AWM-718): cron, notify, pathPatterns, repoUrl, trace, task keys,
//! mentions, commit meta, model prices, counters. Behaviour mirrors the TypeScript, including JS string quirks.

pub mod commit_meta;
pub mod counters;
pub mod cron;
pub mod mentions;
pub mod model_prices;
pub mod notify;
pub mod path_patterns;
pub mod repo_url;
#[cfg(test)]
mod shared_cases; // same case table as packages/shared/src/helpers.cases.test.ts
pub mod task_key;
pub mod trace;

/// JS `\s` / `String.prototype.trim` whitespace (differs from Rust's: U+FEFF is in, U+0085 is out).
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// JS `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// The JS whitespace set as the inside of a regex character class.
pub(crate) const JS_SPACE_CLASS: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// JS regex `.` (no `s` flag): anything but a line terminator, as a character class.
pub(crate) const JS_DOT: &str = r"[^\n\r\x{2028}\x{2029}]";
