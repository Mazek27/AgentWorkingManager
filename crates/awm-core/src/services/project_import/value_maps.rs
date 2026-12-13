//! Shared value maps of the importers (`services/project-import/value-maps.ts`): file values (CSV cells, Trello list
//! names, AWM JSON fields) to AWM values. Pure; every source parser uses them so a status or an estimate reads the
//! same everywhere.

use awm_shared::model_a::{
    ESTIMATE_MAX_MINUTES, ESTIMATE_SIZES, Estimate, EstimateSize, PRIORITIES, Priority, STATUSES,
    Status,
};
use chrono::{
    DateTime, Datelike, FixedOffset, Local, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat,
    TimeZone, Utc,
};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};

#[cfg(test)]
mod tests;

/// The result of reading a file value: `Blank` is Node's `null`, `Invalid` its `undefined`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parsed<T> {
    Blank,
    Invalid,
    Value(T),
}

/// JS `String.prototype.trim` whitespace: Unicode spaces and BOM, but not U+0085.
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// Lower-case, trimmed, `_` / `-` / runs of spaces collapsed to one space: `In_Progress` -> `in progress`.
pub fn normalise_value(raw: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in js_trim(raw).to_lowercase().chars() {
        if is_js_space(c) || c == '_' || c == '-' {
            if !in_run {
                out.push(' ');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

const STATUS_SYNONYMS: &[(Status, &[&str])] = &[
    (
        Status::Todo,
        &[
            "to do",
            "todo",
            "open",
            "backlog",
            "new",
            "ready",
            "selected for development",
            "reopened",
        ],
    ),
    (
        Status::InProgress,
        &[
            "in progress",
            "inprogress",
            "doing",
            "wip",
            "started",
            "active",
            "ongoing",
            "in development",
            "in dev",
        ],
    ),
    (
        Status::InReview,
        &[
            "in review",
            "review",
            "reviewing",
            "code review",
            "qa",
            "testing",
            "in qa",
            "in testing",
        ],
    ),
    (
        Status::Blocked,
        &[
            "blocked", "on hold", "waiting", "paused", "stuck", "impeded",
        ],
    ),
    (
        Status::Done,
        &[
            "done",
            "closed",
            "complete",
            "completed",
            "resolved",
            "shipped",
            "finished",
            "released",
            "fixed",
        ],
    ),
];

const PRIORITY_SYNONYMS: &[(Priority, &[&str])] = &[
    (
        Priority::P0,
        &[
            "p0",
            "urgent",
            "critical",
            "highest",
            "blocker",
            "immediate",
        ],
    ),
    (Priority::P1, &["p1", "high", "major", "important"]),
    (
        Priority::P2,
        &["p2", "medium", "normal", "default", "moderate"],
    ),
    (
        Priority::P3,
        &["p3", "low", "lowest", "minor", "trivial", "p4"],
    ),
];

/// `user_map` lookup, case- and spacing-insensitive (the exact key first).
fn from_user_map<T: Copy>(raw: &str, user_map: Option<&HashMap<String, T>>) -> Option<T> {
    let m = user_map?;
    if let Some(v) = m.get(raw) {
        return Some(*v);
    }
    let key = normalise_value(raw);
    m.iter()
        .find(|(k, _)| normalise_value(k) == key)
        .map(|(_, v)| *v)
}

fn synonym<T: Copy>(table: &[(T, &[&str])], v: &str) -> Option<T> {
    table
        .iter()
        .find(|(_, words)| words.contains(&v))
        .map(|(t, _)| *t)
}

fn status_from_name(name: &str) -> Option<Status> {
    let i = STATUSES.iter().position(|s| *s == name)?;
    Some(
        [
            Status::Todo,
            Status::InProgress,
            Status::InReview,
            Status::Done,
            Status::Blocked,
        ][i],
    )
}

fn priority_from_name(name: &str) -> Option<Priority> {
    let i = PRIORITIES.iter().position(|s| *s == name)?;
    Some([Priority::P0, Priority::P1, Priority::P2, Priority::P3][i])
}

/// A status from a file value: `user_map` (file value -> status, case-insensitive) first, then the AWM status names,
/// then the synonyms (`to do`, `doing`, `qa`, `on hold`, `closed`, ...). None = not recognised (blank included).
pub fn map_status(raw: &str, user_map: Option<&HashMap<String, Status>>) -> Option<Status> {
    if let Some(m) = from_user_map(raw, user_map) {
        return Some(m);
    }
    let v = normalise_value(raw);
    if v.is_empty() {
        return None;
    }
    status_from_name(&v.replace(' ', "_")).or_else(|| synonym(STATUS_SYNONYMS, &v))
}

/// A priority from a file value: `user_map` first, then `p0`..`p3` and the synonyms (Jira Highest/High/Medium/Low/
/// Lowest, urgent, critical, ...). None = not recognised (blank included).
pub fn map_priority(raw: &str, user_map: Option<&HashMap<String, Priority>>) -> Option<Priority> {
    if let Some(m) = from_user_map(raw, user_map) {
        return Some(m);
    }
    let v = normalise_value(raw);
    if v.is_empty() {
        return None;
    }
    priority_from_name(&v).or_else(|| synonym(PRIORITY_SYNONYMS, &v))
}

fn unit_minutes(unit: &str) -> Option<f64> {
    Some(match unit {
        "m" | "min" | "mins" => 1.0,
        "h" | "hr" | "hrs" => 60.0,
        "d" => 1440.0,
        "w" => 7.0 * 1440.0,
        _ => return None,
    })
}

// ASCII digits only (JS `\d`; Rust's is Unicode).
static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]+(\.[0-9]+)?$").expect("valid regex"));
static DURATION_PART: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([0-9]+(?:\.[0-9]+)?)\s*([a-z]+)").expect("valid regex"));

/// An estimate from a file value: `S|M|L|XL` (any case), minutes as a bare number (seconds with `seconds: true`,
/// Jira's `Original Estimate`), or durations such as `30m`, `2h`, `1.5h`, `1d` (= 24 h, like XL), `1h 30m`.
/// `Blank` = no estimate; `Invalid` = not an estimate (or out of range: 1 minute to `ESTIMATE_MAX_MINUTES`).
pub fn parse_estimate(raw: &str, seconds: bool) -> Parsed<Estimate> {
    let v = js_trim(raw);
    if v.is_empty() {
        return Parsed::Blank;
    }
    let upper = v.to_uppercase();
    if let Some(i) = ESTIMATE_SIZES.iter().position(|s| *s == upper) {
        let size = [
            EstimateSize::S,
            EstimateSize::M,
            EstimateSize::L,
            EstimateSize::Xl,
        ][i];
        return Parsed::Value(Estimate::Size(size));
    }
    let minutes: f64 = if NUMBER.is_match(v) {
        let n: f64 = v.parse().unwrap_or(f64::NAN);
        if seconds { n / 60.0 } else { n }
    } else {
        let lower = v.to_lowercase();
        let rest = DURATION_PART.replace_all(&lower, "");
        let mut total = 0.0;
        let mut any = false;
        for c in DURATION_PART.captures_iter(&lower) {
            any = true;
            let Some(factor) = unit_minutes(&c[2]) else {
                return Parsed::Invalid;
            };
            total += c[1].parse::<f64>().unwrap_or(f64::NAN) * factor;
        }
        if !any || !js_trim(&rest).is_empty() {
            return Parsed::Invalid;
        }
        total
    };
    // Math.round: halves go up.
    let rounded = (minutes + 0.5).floor();
    if !rounded.is_finite() || rounded < 1.0 || rounded > ESTIMATE_MAX_MINUTES as f64 {
        return Parsed::Invalid;
    }
    Parsed::Value(Estimate::Minutes(rounded as i64))
}

/// `true|yes|y|1|x` -> true, `false|no|n|0` and blank -> false (any case); anything else None.
pub fn parse_bool(raw: &str) -> Option<bool> {
    match js_trim(raw).to_lowercase().as_str() {
        "true" | "yes" | "y" | "1" | "x" => Some(true),
        "false" | "no" | "n" | "0" | "" => Some(false),
        _ => None,
    }
}

// `.` of JS excludes \n \r U+2028 U+2029.
static ISO_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ][^\n\r\u{2028}\u{2029}]*)?$")
        .expect("valid regex")
});
/// The ECMAScript date-time string format (also with a space instead of `T`, as V8 accepts).
static ES_ISO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]+))?)?)?\s*(Z|[+-][0-9]{2}:?[0-9]{2})?$",
    )
    .expect("valid regex")
});

const DATE_FORMATS: &[&str] = &[
    "%b %d, %Y",
    "%b %d %Y",
    "%d %b %Y",
    "%d %b, %Y",
    "%a %b %d %Y",
    "%a, %b %d, %Y",
    "%a, %d %b %Y",
    "%m/%d/%Y",
    "%Y/%m/%d",
    "%d/%b/%Y",
    "%d/%b/%y",
];
const TIME_FORMATS: &[&str] = &["%H:%M:%S", "%H:%M", "%I:%M %p", "%I:%M:%S %p"];

fn local_to_utc(n: NaiveDateTime) -> Option<DateTime<Utc>> {
    Some(
        Local
            .from_local_datetime(&n)
            .earliest()?
            .with_timezone(&Utc),
    )
}

/// A subset of V8's `Date.parse`: the ISO format (date-only = UTC, date-time without offset = local) plus the common
/// English forms (`Oct 12, 2026`, `12 Oct 2026 10:00`, `10/12/2026`, RFC 2822). Unknown shapes are None.
fn js_date(v: &str) -> Option<DateTime<Utc>> {
    if let Some(c) = ES_ISO.captures(v) {
        let num = |i: usize, d: u32| c.get(i).map_or(d, |m| m.as_str().parse().unwrap_or(d));
        let date = NaiveDate::from_ymd_opt(num(1, 1970) as i32, num(2, 1), num(3, 1))?;
        if c.get(4).is_none() {
            // Date-only forms are UTC even without an offset.
            return Some(Utc.from_utc_datetime(&date.and_time(NaiveTime::MIN)));
        }
        let (h, mi, s) = (num(4, 0), num(5, 0), num(6, 0));
        let frac = c.get(7).map_or(0, |m| {
            let f: String = m.as_str().chars().chain("000".chars()).take(3).collect();
            f.parse().unwrap_or(0)
        });
        // 24:00:00 is allowed by ES only as the end of the day.
        let (naive, _) = if h == 24 && mi == 0 && s == 0 && frac == 0 {
            (date.succ_opt()?.and_time(NaiveTime::MIN), ())
        } else {
            (date.and_hms_milli_opt(h, mi, s, frac)?, ())
        };
        return match c.get(8).map(|m| m.as_str()) {
            None => local_to_utc(naive),
            Some("Z") => Some(Utc.from_utc_datetime(&naive)),
            Some(off) => {
                let sign = if off.starts_with('-') { -1 } else { 1 };
                let digits: String = off[1..].chars().filter(|c| *c != ':').collect();
                let secs =
                    digits[..2].parse::<i32>().ok()? * 3600 + digits[2..].parse::<i32>().ok()? * 60;
                let tz = FixedOffset::east_opt(sign * secs)?;
                Some(tz.from_local_datetime(&naive).single()?.with_timezone(&Utc))
            }
        };
    }
    if let Ok(d) = DateTime::parse_from_rfc2822(v) {
        return Some(d.with_timezone(&Utc));
    }
    for df in DATE_FORMATS {
        if let Ok(d) = NaiveDate::parse_from_str(v, df) {
            return local_to_utc(d.and_time(NaiveTime::MIN));
        }
        for tf in TIME_FORMATS {
            if let Ok(n) = NaiveDateTime::parse_from_str(v, &format!("{df} {tf}")) {
                return local_to_utc(n);
            }
        }
    }
    None
}

/// A due date `YYYY-MM-DD` from a file value: ISO dates and date-times keep their date part, anything the date reader
/// knows (`Oct 12, 2026`) uses its local calendar day. `Blank` = blank, `Invalid` = not a date.
pub fn parse_date_only(raw: &str) -> Parsed<String> {
    let v = js_trim(raw);
    if v.is_empty() {
        return Parsed::Blank;
    }
    if let Some(c) = ISO_DATE.captures(v) {
        let (y, m, d) = (
            c[1].parse::<i32>().unwrap_or(0),
            c[2].parse::<u32>().unwrap_or(0),
            c[3].parse::<u32>().unwrap_or(0),
        );
        return match NaiveDate::from_ymd_opt(y, m, d) {
            Some(_) => Parsed::Value(format!("{}-{}-{}", &c[1], &c[2], &c[3])),
            None => Parsed::Invalid,
        };
    }
    match js_date(v) {
        Some(t) => {
            let l = t.with_timezone(&Local);
            Parsed::Value(format!("{:04}-{:02}-{:02}", l.year(), l.month(), l.day()))
        }
        None => Parsed::Invalid,
    }
}

/// An ISO-8601 timestamp (UTC, milliseconds) from a file value the date reader knows. `Blank` = blank,
/// `Invalid` = not a timestamp.
pub fn parse_timestamp(raw: &str) -> Parsed<String> {
    let v = js_trim(raw);
    if v.is_empty() {
        return Parsed::Blank;
    }
    match js_date(v) {
        Some(t) => Parsed::Value(t.to_rfc3339_opts(SecondsFormat::Millis, true)),
        None => Parsed::Invalid,
    }
}
