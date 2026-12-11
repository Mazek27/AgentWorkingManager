//! JavaScript string and JSON semantics the webhook bodies depend on (byte-identical output to the Node server):
//! `length` / `slice` count UTF-16 code units and `JSON.stringify` prints numbers the JS way.

use serde_json::{Number, Value};

/// JS `s.length`.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `s.slice(0, units)`, except that a cut inside a surrogate pair drops the whole character (a Rust `String` cannot
/// hold a lone surrogate; Node would emit it as a `\udXXX` escape).
pub fn prefix16(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (i, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &s[..i];
        }
    }
    s
}

/// JS ``text.length > max ? `${text.slice(0, max - 1)}…` : text``.
pub fn clip(text: &str, max: usize) -> String {
    if utf16_len(text) <= max {
        return text.to_string();
    }
    format!("{}…", prefix16(text, max.saturating_sub(1)))
}

/// JS `String(n)` of a JSON number. shortcut: non-integral or >= 1e21 floats use Rust's shortest form (exponent
/// thresholds differ from JS); activity payloads carry counts and versions, so only integral values occur.
pub fn number_string(n: &Number) -> String {
    if !n.is_i64()
        && !n.is_u64()
        && let Some(f) = n.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && f.abs() < 1e21
    {
        return (f as i128).to_string();
    }
    n.to_string()
}

/// JS `JSON.stringify(value)` (no spacing, insertion-ordered keys; control characters as lowercase `\u00xx`).
pub fn stringify(v: &Value) -> String {
    let mut out = String::new();
    write(v, &mut out);
    out
}

fn write(v: &Value, out: &mut String) {
    match v {
        Value::Number(n) => out.push_str(&number_string(n)),
        Value::String(s) => out.push_str(&quote(s)),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(x, out);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            // A JS object lists integer-like keys ("0", "17") first, ascending, then the others in insertion order.
            let index = |k: &str| {
                k.parse::<u32>()
                    .ok()
                    .filter(|n| *n != u32::MAX && n.to_string() == k)
            };
            let mut entries: Vec<_> = m.iter().collect();
            entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
            for (i, (k, x)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&quote(k));
                out.push(':');
                write(x, out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// A JSON string literal (serde_json escapes exactly as `JSON.stringify` for valid UTF-8).
pub fn quote(s: &str) -> String {
    Value::String(s.to_string()).to_string()
}
