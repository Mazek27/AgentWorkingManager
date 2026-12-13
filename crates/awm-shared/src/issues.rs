//! The error of every `validate_*`: a list of zod v4 issues (`path`, `code`, `message` and the code's extras), in the
//! order zod reports them (schema field order). `Display` is the first message, which is what the validators used to
//! return as a plain string, so callers that only want text keep working (`e.to_string()`).
//!
//! Builders (`str_len`, `arr_len`, `num_range`, ...) produce the exact issue zod 4.6.7 makes for the same check; the
//! recorder `packages/shared/scripts/record-issues.mjs` captures real zod output and `issues_cases.rs` asserts it.
use crate::errors::{Issue, PathSeg};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::fmt;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq)]
pub struct ValidationError {
    pub issues: Vec<Issue>,
}

pub type Check = Result<(), ValidationError>;

impl ValidationError {
    pub fn new(issues: Vec<Issue>) -> Self {
        debug_assert!(!issues.is_empty());
        Self { issues }
    }
    pub fn one(issue: Issue) -> Self {
        Self::new(vec![issue])
    }
    /// A `custom` issue with an empty path (a `.refine` message).
    pub fn custom(message: impl Into<String>) -> Self {
        Self::one(Issue::custom(Vec::new(), message))
    }
    /// Prepends `seg` to the path of every issue (the field the nested check belongs to).
    #[must_use]
    pub fn at(mut self, seg: impl Into<PathSeg>) -> Self {
        let seg = seg.into();
        for i in &mut self.issues {
            i.path.insert(0, seg.clone());
        }
        self
    }
    pub fn first_message(&self) -> &str {
        self.issues.first().map_or("", |i| i.message.as_str())
    }
}

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.first_message())
    }
}
impl std::error::Error for ValidationError {}

/// zod's date regex (`z.iso.date()`), reported in the `pattern` of an `invalid_format` issue.
const ISO_DATE_PATTERN: &str = r"/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))$/";

static BOUND_RX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Too (small|big): expected (string|array|number) to (?:have |be )(>=|<=|>|<|exactly )(-?[0-9.e+]+)(?: characters| items)?$")
        .expect("valid regex")
});
static REGEX_RX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Invalid string: must match pattern (/.*/)$").expect("valid regex")
});
static TYPE_RX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Invalid input: expected ([a-z]+), received ([A-Za-z]+)$").expect("valid regex")
});

impl ValidationError {
    /// The issue for a message in zod's wording (`Too small: expected string to have >=1 characters`, `Invalid URL`,
    /// ...), so the helpers that only know the text still produce zod's `code` and extras; any other text is a
    /// `custom` issue (a `.refine` message). The recorder cases keep this honest.
    pub fn from_message(m: &str) -> Self {
        if let Some(c) = BOUND_RX.captures(m) {
            let small = &c[1] == "small";
            let num: Value = c[4]
                .parse::<i64>()
                .map_or_else(|_| json!(c[4].parse::<f64>().unwrap_or(0.0)), |n| json!(n));
            let exact = &c[3] == "exactly ";
            let inclusive = matches!(&c[3], ">=" | "<=") || exact;
            let mut e = bound(&c[2], small, num, inclusive, m.to_string());
            if exact && let Some(i) = e.issues.first_mut() {
                i.extra.insert("exact".into(), json!(true));
            }
            return e;
        }
        if let Some(c) = REGEX_RX.captures(m) {
            return regex_fail(&c[1]);
        }
        if let Some(c) = TYPE_RX.captures(m) {
            return invalid_type(&c[1], &c[2]);
        }
        match m {
            "Invalid URL" => format_fail("url", m, json!({})),
            "Invalid ISO date" => format_fail(
                "date",
                m,
                json!({"origin": "string", "pattern": ISO_DATE_PATTERN}),
            ),
            "Invalid email address" => format_fail("email", m, json!({"origin": "string"})),
            _ => match m.strip_prefix("Invalid option: expected one of ").map(|r| {
                r.split('|')
                    .map(|v| v.trim_matches('"'))
                    .collect::<Vec<_>>()
            }) {
                Some(values) => invalid_option(&values),
                None => Self::custom(m),
            },
        }
    }
}

impl From<String> for ValidationError {
    fn from(m: String) -> Self {
        Self::from_message(&m)
    }
}
impl From<&str> for ValidationError {
    fn from(m: &str) -> Self {
        Self::from_message(m)
    }
}
impl From<ValidationError> for String {
    fn from(e: ValidationError) -> Self {
        e.first_message().to_string()
    }
}

/// `check.at("field")`: puts a nested check's issues under a field.
pub trait At {
    #[must_use]
    fn at(self, seg: impl Into<PathSeg>) -> Self;
}
impl<T> At for Result<T, ValidationError> {
    fn at(self, seg: impl Into<PathSeg>) -> Self {
        self.map_err(|e| e.at(seg))
    }
}

/// Collects the issues of all fields (zod reports every failing field, not the first).
#[derive(Debug, Default)]
pub struct Acc(Vec<Issue>);

impl Acc {
    pub fn new() -> Self {
        Self::default()
    }
    /// Adds the issues of `c` under the field `seg`.
    pub fn add(&mut self, seg: impl Into<PathSeg>, c: Check) {
        if let Err(e) = c {
            self.0.extend(e.at(seg).issues);
        }
    }
    /// Adds the issues of `c` as they are (already pathed, or an object level `.refine`).
    pub fn add_root(&mut self, c: Check) {
        if let Err(e) = c {
            self.0.extend(e.issues);
        }
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn finish(self) -> Check {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(ValidationError::new(self.0))
        }
    }
}

fn issue(code: &str, extra: Value, message: String) -> ValidationError {
    let Value::Object(extra) = extra else {
        unreachable!("object literal")
    };
    ValidationError::one(Issue {
        code: code.to_string(),
        path: Vec::new(),
        message,
        extra,
    })
}

/// `too_small` / `too_big` of a length or value check (`origin`: `string` | `array` | `number`).
fn bound(
    origin: &str,
    small: bool,
    limit: Value,
    inclusive: bool,
    message: String,
) -> ValidationError {
    let (code, key) = if small {
        ("too_small", "minimum")
    } else {
        ("too_big", "maximum")
    };
    let mut m = Map::new();
    m.insert("origin".into(), json!(origin));
    m.insert(key.into(), limit);
    m.insert("inclusive".into(), json!(inclusive));
    issue(code, Value::Object(m), message)
}

/// `z.string().min(min).max(max)`; `n` is the character count (UTF-16 units in zod, which only differs for astral
/// characters).
pub fn str_len(n: usize, min: usize, max: usize) -> Check {
    if n < min {
        Err(bound(
            "string",
            true,
            json!(min),
            true,
            format!("Too small: expected string to have >={min} characters"),
        ))
    } else if n > max {
        Err(bound(
            "string",
            false,
            json!(max),
            true,
            format!("Too big: expected string to have <={max} characters"),
        ))
    } else {
        Ok(())
    }
}
/// `z.string().min(min).max(max)` on text: counts UTF-16 units like JavaScript.
pub fn text_len(s: &str, min: usize, max: usize) -> Check {
    str_len(s.encode_utf16().count(), min, max)
}
/// `z.array(..).min(min).max(max)`.
pub fn arr_len(n: usize, min: usize, max: usize) -> Check {
    if n < min {
        Err(bound(
            "array",
            true,
            json!(min),
            true,
            format!("Too small: expected array to have >={min} items"),
        ))
    } else if n > max {
        Err(bound(
            "array",
            false,
            json!(max),
            true,
            format!("Too big: expected array to have <={max} items"),
        ))
    } else {
        Ok(())
    }
}
/// `z.number().int().min(min).max(max)`.
pub fn int_range(n: i64, min: i64, max: i64) -> Check {
    if n < min {
        Err(bound(
            "number",
            true,
            json!(min),
            true,
            format!("Too small: expected number to be >={min}"),
        ))
    } else if n > max {
        Err(bound(
            "number",
            false,
            json!(max),
            true,
            format!("Too big: expected number to be <={max}"),
        ))
    } else {
        Ok(())
    }
}
/// `z.number().positive()`.
pub fn positive(n: f64) -> Check {
    if n > 0.0 {
        Ok(())
    } else {
        Err(bound(
            "number",
            true,
            json!(0),
            false,
            "Too small: expected number to be >0".into(),
        ))
    }
}
/// `z.number().nonnegative()`.
pub fn non_negative(n: f64) -> Check {
    if n >= 0.0 {
        Ok(())
    } else {
        Err(bound(
            "number",
            true,
            json!(0),
            true,
            "Too small: expected number to be >=0".into(),
        ))
    }
}
/// `.regex(re)`: `source` is the JS source with its slashes, e.g. `/^[a-f]+$/`.
pub fn regex_fail(source: &str) -> ValidationError {
    issue(
        "invalid_format",
        json!({"origin": "string", "format": "regex", "pattern": source}),
        format!("Invalid string: must match pattern {source}"),
    )
}
/// A string format check that failed (`url`, `email`, `date`, `datetime`, ...): `message` is zod's text
/// (`Invalid URL`, `Invalid ISO date`, ...). zod adds `origin: "string"` and a `pattern` to the format checks that
/// have one; pass them in `extra`.
pub fn format_fail(format: &str, message: &str, extra: Value) -> ValidationError {
    let mut m = Map::new();
    if let Value::Object(e) = extra {
        m = e;
    }
    m.insert("format".into(), json!(format));
    issue("invalid_format", Value::Object(m), message.to_string())
}
/// `z.enum([...])` miss.
pub fn invalid_option(values: &[&str]) -> ValidationError {
    let quoted: Vec<String> = values.iter().map(|v| format!("{v:?}")).collect();
    let message = if values.len() == 1 {
        format!("Invalid input: expected {}", quoted[0])
    } else {
        format!("Invalid option: expected one of {}", quoted.join("|"))
    };
    issue("invalid_value", json!({"values": values}), message)
}
/// `invalid_type`: `expected` is zod's name (`string`, `number`, `int`, `array`, `object`, `boolean`), `received` what
/// `typeof`-with-array/null says (`undefined`, `null`, `string`, ...).
pub fn invalid_type(expected: &str, received: &str) -> ValidationError {
    let mut m = Map::new();
    m.insert("expected".into(), json!(expected));
    if expected == "int" {
        m.insert("format".into(), json!("safeint"));
    }
    issue(
        "invalid_type",
        Value::Object(m),
        format!("Invalid input: expected {expected}, received {received}"),
    )
}
/// A union where no alternative accepts the value: `errors` has one issue list per alternative (paths relative to the
/// union).
pub fn invalid_union(errors: &[Vec<Issue>]) -> ValidationError {
    issue(
        "invalid_union",
        json!({ "errors": errors }),
        "Invalid input".to_string(),
    )
}
/// `z.coerce.number()` of a string that is no number.
pub fn invalid_nan() -> ValidationError {
    let mut e = invalid_type("number", "NaN");
    e.issues[0].extra.insert("received".into(), json!("NaN"));
    e
}
/// `z.stringbool()` of a string that is none of its words.
pub fn invalid_stringbool() -> ValidationError {
    let values = [
        "true", "1", "yes", "on", "y", "enabled", "false", "0", "no", "off", "n", "disabled",
    ];
    let mut e = invalid_option(&values);
    e.issues[0]
        .extra
        .insert("expected".into(), json!("stringbool"));
    e
}
/// zod's `received` word for a JSON value.
pub fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}
/// A `.refine` / `superRefine` failure.
pub fn custom(message: impl Into<String>) -> ValidationError {
    ValidationError::custom(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn at_prepends_and_display_is_first_message() {
        let e = str_len(0, 1, 5).at("title").unwrap_err().at("body");
        assert_eq!(
            e.issues[0].path,
            vec![PathSeg::from("body"), PathSeg::from("title")]
        );
        assert_eq!(
            e.to_string(),
            "Too small: expected string to have >=1 characters"
        );
        assert_eq!(String::from(e.clone()), e.to_string());
    }

    #[test]
    fn acc_keeps_every_field_in_order() {
        let mut a = Acc::new();
        a.add("a", str_len(9, 0, 3));
        a.add("b", Ok(()));
        a.add("c", arr_len(0, 1, 2));
        let e = a.finish().unwrap_err();
        let paths: Vec<_> = e.issues.iter().map(|i| i.path.clone()).collect();
        assert_eq!(
            paths,
            vec![vec![PathSeg::from("a")], vec![PathSeg::from("c")]]
        );
    }

    #[test]
    fn issue_json_is_zod_shaped() {
        let e = int_range(9, 1, 5).unwrap_err();
        assert_eq!(
            serde_json::to_value(&e.issues[0]).unwrap(),
            json!({"origin":"number","code":"too_big","maximum":5,"inclusive":true,"path":[],
                   "message":"Too big: expected number to be <=5"})
        );
        assert_eq!(
            invalid_option(&["a", "b"]).first_message(),
            "Invalid option: expected one of \"a\"|\"b\""
        );
    }
}
