//! JavaScript semantics the port depends on: the Node hook scripts and this client read and write the same files, so
//! JSON text, timestamps, string lengths (UTF-16) and paths must come out the same.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

/// `Date.now()`.
pub fn now_ms() -> i64 {
    ms_of(SystemTime::now()).floor() as i64
}

/// A file time as Node's `mtimeMs` (fractional milliseconds).
pub fn ms_of(t: SystemTime) -> f64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs_f64() * 1000.0,
        Err(e) => -(e.duration().as_secs_f64() * 1000.0),
    }
}

/// `statSync(path).mtimeMs`.
pub fn mtime_ms(path: &str) -> Option<f64> {
    Some(ms_of(std::fs::metadata(path).ok()?.modified().ok()?))
}

/// The `SystemTime` of a (non-negative) `Date.now()` value.
pub fn system_time(ms: i64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(ms.max(0) as u64)
}

/// `new Date(ms).toISOString()` for the years 0000-9999.
pub fn to_iso(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Civil date from days since the epoch (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

/// `Date.parse(s)` for ISO 8601 text; `None` = NaN.
// shortcut: only ISO forms, and a date-time without an offset counts as UTC (V8: local time); every timestamp on the
// board and in the state files ends in `Z`. Extend it when a script has to read another format.
pub fn date_parse(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |from: usize, to: usize| -> Option<i64> {
        let part = b.get(from..to)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(part).ok()?.parse().ok()
    };
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    if b[4] != b'-' || b[7] != b'-' || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let mut ms = days * 86_400_000;
    if b.len() == 10 {
        return Some(ms);
    }
    if !matches!(b[10], b'T' | b't' | b' ') || *b.get(13)? != b':' {
        return None;
    }
    let (hour, minute) = (num(11, 13)?, num(14, 16)?);
    let mut at = 16;
    let mut second = 0;
    if b.get(at) == Some(&b':') {
        second = num(17, 19)?;
        at = 19;
        if b.get(at) == Some(&b'.') {
            let digits = b[at + 1..]
                .iter()
                .take_while(|c| c.is_ascii_digit())
                .count();
            if digits == 0 {
                return None;
            }
            let frac: String = s[at + 1..at + 1 + digits]
                .chars()
                .chain("00".chars())
                .take(3)
                .collect();
            ms += frac.parse::<i64>().ok()?;
            at += 1 + digits;
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute > 0 || second > 0)) {
        return None;
    }
    ms += hour * 3_600_000 + minute * 60_000 + second * 1000;
    match b.get(at) {
        None => Some(ms),
        Some(b'Z' | b'z') if b.len() == at + 1 => Some(ms),
        Some(sign @ (b'+' | b'-')) => {
            let (h, m) = match b.len() - at {
                6 if b[at + 3] == b':' => (num(at + 1, at + 3)?, num(at + 4, at + 6)?),
                5 => (num(at + 1, at + 3)?, num(at + 3, at + 5)?),
                _ => return None,
            };
            let offset = (h * 60 + m) * 60_000;
            Some(if *sign == b'+' {
                ms - offset
            } else {
                ms + offset
            })
        }
        _ => None,
    }
}

/// `JSON.parse`. A lone surrogate escape (Node cuts strings by UTF-16 units, so its files can hold half an emoji)
/// reads as U+FFFD instead of failing the whole file.
pub fn parse(text: &str) -> Option<Value> {
    serde_json::from_str(text)
        .ok()
        .or_else(|| serde_json::from_str(&replace_lone_surrogates(text)?).ok())
}

fn replace_lone_surrogates(text: &str) -> Option<String> {
    let b = text.as_bytes();
    let unit = |i: usize| -> Option<u32> {
        if b.get(i) != Some(&b'\\') || b.get(i + 1) != Some(&b'u') {
            return None;
        }
        u32::from_str_radix(text.get(i + 2..i + 6)?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let (mut i, mut copied, mut found) = (0, 0, false);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        match unit(i) {
            Some(0xD800..=0xDBFF) if matches!(unit(i + 6), Some(0xDC00..=0xDFFF)) => i += 12,
            Some(0xD800..=0xDFFF) => {
                out.push_str(&text[copied..i]);
                out.push_str("\\ufffd");
                i += 6;
                copied = i;
                found = true;
            }
            Some(_) => i += 6,
            None => i += 2,
        }
    }
    out.push_str(&text[copied..]);
    found.then_some(out)
}

/// `JSON.stringify(v)`, to the byte: also the numbers and the key order of JavaScript.
pub fn stringify(v: &Value) -> String {
    let mut out = String::new();
    write_json(v, None, &mut out);
    out
}

/// `JSON.stringify(v, null, 2)`.
pub fn stringify_pretty(v: &Value) -> String {
    let mut out = String::new();
    write_json(v, Some(0), &mut out);
    out
}

/// `depth`: the nesting level when indenting by 2, `None` = compact.
fn write_json(v: &Value, depth: Option<usize>, out: &mut String) {
    let inner = depth.map(|d| d + 1);
    let new_line = |depth: Option<usize>, out: &mut String| {
        if let Some(d) = depth {
            out.push('\n');
            out.push_str(&"  ".repeat(d));
        }
    };
    match v {
        Value::Number(n) => out.push_str(&number_text(n.as_f64().unwrap_or_default())),
        Value::Array(a) if !a.is_empty() => {
            out.push('[');
            for (i, item) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                new_line(inner, out);
                write_json(item, inner, out);
            }
            new_line(depth, out);
            out.push(']');
        }
        Value::Object(o) if !o.is_empty() => {
            let mut entries: Vec<_> = o.iter().collect();
            // JavaScript lists integer-like keys first, ascending; the sort is stable.
            entries.sort_by_key(|(k, _)| array_index(k).unwrap_or(u32::MAX));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                new_line(inner, out);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(if depth.is_some() { ": " } else { ":" });
                write_json(item, inner, out);
            }
            new_line(depth, out);
            out.push('}');
        }
        _ => out.push_str(&v.to_string()),
    }
}

fn array_index(key: &str) -> Option<u32> {
    key.parse().ok().filter(|n: &u32| n.to_string() == key)
}

/// `String(n)` of a finite number.
fn number_text(n: f64) -> String {
    if n == 0.0 {
        return "0".to_owned();
    }
    // `{:e}` gives the shortest digits that read back as `n`, as JavaScript picks them.
    let sci = format!("{:e}", n.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    // Position of the decimal point from the first digit.
    let point = exp.parse::<i32>().unwrap_or_default() + 1;
    let body = if k <= point && point <= 21 {
        digits + &"0".repeat((point - k) as usize)
    } else if 0 < point && point <= 21 {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { "" } else { "+" };
        let dot = if k > 1 { "." } else { "" };
        format!("{}{dot}{}e{sign}{e}", &digits[..1], &digits[1..])
    };
    if n < 0.0 { format!("-{body}") } else { body }
}

/// `Boolean(v)`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `typeof v === 'string' && v ? v : null`.
pub fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// `map[key]`, `Null` when absent.
pub fn get<'a>(map: &'a Map<String, Value>, key: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    map.get(key).unwrap_or(&NULL)
}

/// `String(v)`.
pub fn string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
        _ => stringify(v),
    }
}

/// The value when `Number.isInteger(v)` (`5.0` included).
pub fn integer(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| {
            n.as_f64()
                .filter(|f| f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0)
                .map(|f| f as i64)
        }),
        _ => None,
    }
}

/// `\s` of a JavaScript regular expression, also what `trim()` strips.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `s.trim()`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.replace(/\s+/g, ' ').trim()`.
pub fn flat(s: &str) -> String {
    s.split(is_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `s.length` (UTF-16 units).
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` in UTF-16 units; a character cut in half becomes U+FFFD, as Node writes it to a pipe.
pub fn slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `s.length > max ? s.slice(0, max - 1) + '…' : s`.
pub fn clip(s: &str, max: usize) -> String {
    if len(s) > max {
        format!("{}…", slice(s, max.saturating_sub(1)))
    } else {
        s.to_owned()
    }
}

/// `encodeURIComponent(s)`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `path.join(...)`: joined and normalized (`..`, `.`, repeated separators), with the separator of the platform.
pub fn join(parts: &[&str]) -> String {
    let sep = std::path::MAIN_SEPARATOR;
    let is_sep = |c: char| c == '/' || c == sep;
    let joined = parts
        .iter()
        .filter(|p| !p.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join("/");
    if joined.is_empty() {
        return ".".to_owned();
    }
    // `C:` or `\\server` stays as it is on Windows.
    let prefix_len = match joined.as_bytes() {
        [d, b':', ..] if cfg!(windows) && d.is_ascii_alphabetic() => 2,
        [a, b, ..] if cfg!(windows) && is_sep(*a as char) && is_sep(*b as char) => 1,
        _ => 0,
    };
    let (prefix, rest) = joined.split_at(prefix_len);
    let absolute = rest.starts_with(is_sep);
    let mut out: Vec<&str> = Vec::new();
    for part in rest.split(is_sep) {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|l| *l != "..") => {
                out.pop();
            }
            ".." if absolute => {}
            _ => out.push(part),
        }
    }
    let mut res = prefix.replace('/', &sep.to_string());
    if absolute {
        res.push(sep);
    }
    res.push_str(&out.join(&sep.to_string()));
    if rest.ends_with(is_sep) && !out.is_empty() {
        res.push(sep);
    }
    if res.is_empty() { ".".to_owned() } else { res }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates_round_trip() {
        for (ms, iso) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (951_782_400_123, "2000-02-29T00:00:00.123Z"),
            (-1, "1969-12-31T23:59:59.999Z"),
            (1_798_570_431_001, "2026-12-29T18:53:51.001Z"),
        ] {
            assert_eq!(to_iso(ms), iso);
            assert_eq!(date_parse(iso), Some(ms));
        }
        assert_eq!(date_parse("1970-01-01"), Some(0));
        assert_eq!(date_parse("1970-01-01T02:00:00+02:00"), Some(0));
        assert_eq!(date_parse("1970-01-01T00:00:00.5Z"), Some(500));
        for bad in [
            "",
            "x",
            "2026-13-01",
            "2026-01-01T",
            "2026-01-01T00:00:00Zx",
            "2026-01-01T0ä:00Z",
            "1234567ä90",
        ] {
            assert_eq!(date_parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn json_reads_and_writes_like_node() {
        assert_eq!(
            stringify(&parse("{\"b\":1.0,\"a\":[1.5,2]}").unwrap()),
            "{\"b\":1,\"a\":[1.5,2]}"
        );
        assert_eq!(
            parse(r#"{"t":"\\ud83d \ud83d…","ok":"\ud83d\ude00"}"#),
            Some(json!({"t":"\\ud83d \u{fffd}…","ok":"😀"}))
        );
        assert_eq!(parse("{\"t\":"), None);
    }

    #[test]
    fn integer_keys_come_first() {
        assert_eq!(
            stringify(&json!({"b":1,"10":{"x":1,"0":2},"2":3,"01":4,"4294967295":5})),
            r#"{"2":3,"10":{"0":2,"x":1},"b":1,"01":4,"4294967295":5}"#
        );
    }

    #[test]
    fn strings_count_utf16_units() {
        assert_eq!(len("a😀"), 3);
        assert_eq!(clip("abcd", 4), "abcd");
        assert_eq!(clip("abcde", 4), "abc…");
        assert_eq!(slice("a😀", 2), "a\u{fffd}");
        assert_eq!(flat(" a\n\u{a0} b\u{feff}"), "a b");
        assert_eq!(encode_uri_component("a/b ä.(1)"), "a%2Fb%20%C3%A4.(1)");
    }

    #[cfg(unix)]
    #[test]
    fn join_normalizes() {
        assert_eq!(join(&["/a/", "b//c", "../d"]), "/a/b/d");
        assert_eq!(join(&["/..", "x"]), "/x");
        assert_eq!(join(&["", ""]), ".");
        assert_eq!(join(&["../a", ".."]), "..");
    }

    #[test]
    fn numbers_as_javascript_prints_them() {
        for (n, text) in [
            (-0.0, "0"),
            (100.0, "100"),
            (-1.5, "-1.5"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (1e21, "1e+21"),
            (1.25e22, "1.25e+22"),
            (1e20, "100000000000000000000"),
            (12_345_678_901_234_567_890.0, "12345678901234567000"),
        ] {
            assert_eq!(number_text(n), text);
        }
    }

    #[test]
    fn pretty_json_like_node() {
        assert_eq!(
            stringify_pretty(&json!({"b": [], "a": {}, "1": [0.00003, {"x": null}]})),
            "{\n  \"1\": [\n    0.00003,\n    {\n      \"x\": null\n    }\n  ],\n  \"b\": [],\n  \"a\": {}\n}"
        );
    }
}
