//! `JSON.stringify(value, null, 2)` for a `serde_json::Value`, byte for byte: 2-space indent, `[]` / `{}` for empty
//! containers, JS number formatting (`3`, not `3.0`; `1e+21`; `1e-7`). `serde_json`'s own pretty printer differs
//! only in float formatting, which the export file (a format users keep) must not.

use serde_json::Value;

/// JS `String(number)` / `JSON.stringify(number)` of a finite `f64`.
pub fn js_number_string(n: f64) -> String {
    if n == 0.0 {
        return "0".into(); // also -0
    }
    let a = n.abs();
    // `{:e}` is the shortest round-trip form, the same digits JS picks: `d.ddde<exp>`.
    let sci = format!("{a:e}");
    let (mant, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let point = exp + 1; // digits before the decimal point
    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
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
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    if n < 0.0 { format!("-{body}") } else { body }
}

/// `JSON.stringify(v, null, 2)` with every line indented by `base` more spaces after the first (the first line is
/// written at the cursor, so the caller adds its own leading indent).
pub fn write_json(v: &Value, base: usize, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else {
                out.push_str(&js_number_string(n.as_f64().unwrap_or(0.0)));
            }
        }
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap_or_default()),
        Value::Array(a) if a.is_empty() => out.push_str("[]"),
        Value::Array(a) => {
            out.push_str("[\n");
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&" ".repeat(base + 2));
                write_json(x, base + 2, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(base));
            out.push(']');
        }
        Value::Object(m) if m.is_empty() => out.push_str("{}"),
        Value::Object(m) => {
            out.push_str("{\n");
            for (i, (k, x)) in m.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&" ".repeat(base + 2));
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push_str(": ");
                write_json(x, base + 2, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(base));
            out.push('}');
        }
    }
}

/// `JSON.stringify(v, null, 2)`.
pub fn to_pretty(v: &Value) -> String {
    let mut s = String::new();
    write_json(v, 0, &mut s);
    s
}
