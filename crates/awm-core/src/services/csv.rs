//! Pure CSV helpers (RFC 4180) for the task export and import (`services/csv.ts`); no state, no I/O.
//! Cells are `String`s of chars; the Node code walks UTF-16 units, which only differs for lone surrogates (never in a
//! Rust `String`). Golden: `crates/awm-core/golden/project-export/csv-cases.json` (record-project-export.mjs).

use regex::Regex;
use std::sync::LazyLock;

/// The three delimiters a CSV file may use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CsvDelimiter {
    Comma,
    Semicolon,
    Tab,
}

impl CsvDelimiter {
    const ALL: [CsvDelimiter; 3] = [Self::Comma, Self::Semicolon, Self::Tab];

    pub fn as_char(self) -> char {
        match self {
            Self::Comma => ',',
            Self::Semicolon => ';',
            Self::Tab => '\t',
        }
    }

    pub fn from_char(c: char) -> Option<Self> {
        Self::ALL.into_iter().find(|d| d.as_char() == c)
    }
}

const BOM: char = '\u{feff}';

fn strip_bom(text: &str) -> &str {
    text.strip_prefix(BOM).unwrap_or(text)
}

/// Delimiter of a CSV text: the most frequent of `, ; TAB` outside quotes in the first line (`,` on a tie or none).
pub fn sniff_delimiter(text: &str) -> CsvDelimiter {
    let mut counts = [0usize; 3];
    let mut in_quotes = false;
    for ch in strip_bom(text).chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && (ch == '\n' || ch == '\r') {
            break;
        } else if !in_quotes
            && let Some(i) = CsvDelimiter::ALL.iter().position(|d| d.as_char() == ch)
        {
            counts[i] += 1;
        }
    }
    let mut best = 0;
    for i in 1..3 {
        if counts[i] > counts[best] {
            best = i;
        }
    }
    CsvDelimiter::ALL[best]
}

/// Parses CSV text into rows of cells. Handles a BOM, quoted cells with doubled quotes and embedded newlines,
/// CRLF / LF / CR row ends. Blank lines are dropped; rows are NOT padded (ragged rows stay ragged).
/// Without `delimiter` it is sniffed from the first line.
pub fn parse_csv(text: &str, delimiter: Option<CsvDelimiter>) -> Vec<Vec<String>> {
    let src = strip_bom(text);
    let delim = delimiter.unwrap_or_else(|| sniff_delimiter(src)).as_char();
    let chars: Vec<char> = src.chars().collect();
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_quotes = false;
    let mut quoted = false; // the current cell had quotes (`""` is an empty cell, not a blank line)
    let mut row_has_content = false;

    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if chars.get(i + 1) == Some(&'"') {
                    cell.push('"');
                    i += 1;
                } else {
                    in_quotes = false;
                }
            } else {
                cell.push(ch);
            }
            i += 1;
            continue;
        }
        if ch == '"' && cell.is_empty() && !quoted {
            in_quotes = true;
            quoted = true;
            row_has_content = true;
        } else if ch == delim {
            row.push(std::mem::take(&mut cell));
            quoted = false;
            row_has_content = true;
        } else if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.get(i + 1) == Some(&'\n') {
                i += 1;
            }
            end_row(
                &mut rows,
                &mut row,
                &mut cell,
                &mut quoted,
                &mut row_has_content,
            );
        } else {
            cell.push(ch);
            row_has_content = true;
        }
        i += 1;
    }
    if !cell.is_empty() || quoted || !row.is_empty() || row_has_content {
        end_row(
            &mut rows,
            &mut row,
            &mut cell,
            &mut quoted,
            &mut row_has_content,
        );
    }
    rows
}

fn end_row(
    rows: &mut Vec<Vec<String>>,
    row: &mut Vec<String>,
    cell: &mut String,
    quoted: &mut bool,
    row_has_content: &mut bool,
) {
    row.push(std::mem::take(cell));
    *quoted = false;
    if *row_has_content || row.len() > 1 {
        rows.push(std::mem::take(row));
    } else {
        row.clear();
    }
    *row_has_content = false;
}

fn quote_cell(value: &str, delim: char) -> String {
    if value.contains(['"', '\r', '\n']) || value.contains(delim) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

/// Serialises rows as CSV with `\r\n` row ends (including the last), quoting where needed.
pub fn stringify_csv<R: AsRef<[S]>, S: AsRef<str>>(rows: &[R], delimiter: CsvDelimiter) -> String {
    let d = delimiter.as_char();
    let sep = d.to_string();
    let mut out = String::new();
    for r in rows {
        let cells: Vec<String> = r
            .as_ref()
            .iter()
            .map(|c| quote_cell(c.as_ref(), d))
            .collect();
        out.push_str(&cells.join(&sep));
        out.push_str("\r\n");
    }
    out
}

/// Items joined with `; `; `\` and `;` inside items are escaped so any list round-trips through [`split_list`].
pub fn join_list<S: AsRef<str>>(items: &[S]) -> String {
    items
        .iter()
        .map(|s| s.as_ref().replace('\\', "\\\\").replace(';', "\\;"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// JS `String.prototype.trim` (white space plus U+FEFF, but not U+0085).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == BOM)
}

/// Inverse of [`join_list`]: splits on unescaped `;`, trims, drops empty items.
pub fn split_list(cell: &str) -> Vec<String> {
    let chars: Vec<char> = cell.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' && i + 1 < chars.len() {
            cur.push(chars[i + 1]);
            i += 1;
        } else if ch == ';' {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
        i += 1;
    }
    out.push(cur);
    out.into_iter()
        .map(|s| js_trim(&s).to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

static GUARD_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^'*[=+\-@\t\r]").unwrap());

/// Spreadsheet-injection guard: a text starting with `= + - @ TAB CR` (optionally behind `'`s) gets a leading `'`.
pub fn guard_cell(value: &str) -> String {
    if GUARD_START.is_match(value) {
        format!("'{value}")
    } else {
        value.to_string()
    }
}

/// Inverse of [`guard_cell`]: strips ONE leading `'` when what follows would have been guarded.
pub fn unguard_cell(value: &str) -> String {
    match value.strip_prefix('\'') {
        Some(rest) if GUARD_START.is_match(rest) => rest.to_string(),
        _ => value.to_string(),
    }
}

#[cfg(test)]
mod tests;
