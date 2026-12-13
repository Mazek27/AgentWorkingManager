//! Port of `cron.ts`: dependency-free 5-field cron expressions (CONTRACT "Recurring tasks"): parse once, then list the
//! next runs in an IANA time zone. The parser and the next-occurrence search follow the TypeScript step by step (the
//! ADR notes that `croner` differs in semantics, so it is ported instead).
//!
//! Instants are epoch milliseconds (`i64`), like `Date#getTime`. The JS code reads wall-clock fields through `Intl`;
//! here `jiff` (bundled tz database) supplies the UTC offset, everything else is the same arithmetic.
//!
//! Known differences: `canonical_time_zone` does not apply ICU's alias renames (`Asia/Kolkata` -> `Asia/Calcutta`;
//! it returns the IANA name in its proper case, `UTC` aliases excepted), and the tz data version is jiff's.

use super::{is_js_space, js_trim};
use jiff::Timestamp;
use jiff::tz::{Offset, TimeZone};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::fmt;

/// A cron expression that does not parse (`CronParseError`); the message is the TS message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronParseError(pub String);

impl fmt::Display for CronParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for CronParseError {}

/// Errors of `next_cron_runs` / `next_cron_run`: a bad expression, or a time zone Intl would reject (`RangeError`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CronRunError {
    Parse(CronParseError),
    UnknownTimeZone(String),
}

impl fmt::Display for CronRunError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Parse(e) => e.fmt(f),
            Self::UnknownTimeZone(z) => write!(f, "Unknown time zone: {z}"),
        }
    }
}
impl std::error::Error for CronRunError {}

impl From<CronParseError> for CronRunError {
    fn from(e: CronParseError) -> Self {
        Self::Parse(e)
    }
}

/// `CronSpec`: the allowed values of each field, sorted and de-duplicated (`days_of_week` 0-6, Sunday = 0). When both
/// day fields are restricted (neither starts with `*`) a day matches either of them (Vixie cron), otherwise both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CronSpec {
    pub minutes: Vec<u32>,
    pub hours: Vec<u32>,
    pub days_of_month: Vec<u32>,
    pub months: Vec<u32>,
    pub days_of_week: Vec<u32>,
    pub dom_restricted: bool,
    pub dow_restricted: bool,
}

/// `CRON_MACROS` in declaration order.
pub const CRON_MACROS: [(&str, &str); 7] = [
    ("@yearly", "0 0 1 1 *"),
    ("@annually", "0 0 1 1 *"),
    ("@monthly", "0 0 1 * *"),
    ("@weekly", "0 0 * * 0"),
    ("@daily", "0 0 * * *"),
    ("@midnight", "0 0 * * *"),
    ("@hourly", "0 * * * *"),
];

/// How far ahead `next_cron_runs` looks for a match (covers the 8-year leap-day gap around 2100).
pub const CRON_HORIZON_YEARS: i64 = 10;

struct Field {
    name: &'static str,
    min: u64,
    max: u64,
    /// Three-letter names (case-insensitive) mapped to `min + index`.
    names: &'static [&'static str],
}

const MONTH_NAMES: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const DAY_NAMES: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS: [Field; 5] = [
    Field {
        name: "minute",
        min: 0,
        max: 59,
        names: &[],
    },
    Field {
        name: "hour",
        min: 0,
        max: 23,
        names: &[],
    },
    Field {
        name: "day of month",
        min: 1,
        max: 31,
        names: &[],
    },
    Field {
        name: "month",
        min: 1,
        max: 12,
        names: &MONTH_NAMES,
    },
    // 7 is Sunday too (folded to 0 after expansion).
    Field {
        name: "day of week",
        min: 0,
        max: 7,
        names: &DAY_NAMES,
    },
];

type Res<T> = Result<T, String>;

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// `Number(digits)`; values beyond u64 saturate (they are out of every range anyway).
fn number(s: &str) -> u64 {
    s.parse().unwrap_or(u64::MAX)
}

fn parse_value(token: &str, field: &Field) -> Res<u64> {
    if is_digits(token) {
        let n = number(token);
        if n < field.min || n > field.max {
            return Err(format!(
                "{} value {n} is out of range {}-{}",
                field.name, field.min, field.max
            ));
        }
        return Ok(n);
    }
    let lower = token.to_lowercase();
    match field.names.iter().position(|n| *n == lower) {
        Some(i) => Ok(field.min + i as u64),
        None => Err(format!("\"{token}\" is not a valid {}", field.name)),
    }
}

fn parse_field(text: &str, field: &Field) -> Res<Vec<u64>> {
    let mut values = std::collections::BTreeSet::new();
    for part in text.split(',') {
        if part.is_empty() {
            return Err(format!("empty list item in the {} field", field.name));
        }
        let pieces: Vec<&str> = part.split('/').collect();
        let (base, step_text) = (pieces[0], pieces.get(1).copied());
        if pieces.len() > 2 || base.is_empty() {
            return Err(format!("\"{part}\" is not a valid {}", field.name));
        }
        let mut step = 1;
        if let Some(st) = step_text {
            if !is_digits(st) || number(st) == 0 {
                return Err(format!("invalid step \"{st}\" in the {} field", field.name));
            }
            step = number(st);
        }
        let (lo, hi);
        if base == "*" {
            lo = field.min;
            hi = field.max;
        } else if base.contains('-') {
            let bounds: Vec<&str> = base.split('-').collect();
            if bounds.len() != 2 || bounds[0].is_empty() || bounds[1].is_empty() {
                return Err(format!("\"{part}\" is not a valid {}", field.name));
            }
            lo = parse_value(bounds[0], field)?;
            hi = parse_value(bounds[1], field)?;
            if lo > hi {
                return Err(format!("invalid range {base} in the {} field", field.name));
            }
        } else {
            lo = parse_value(base, field)?;
            // `a/n` runs from a to the end of the field.
            hi = if step_text.is_none() { lo } else { field.max };
        }
        let mut v = lo;
        while v <= hi {
            values.insert(v);
            match v.checked_add(step) {
                Some(next) => v = next,
                None => break,
            }
        }
    }
    Ok(values.into_iter().collect())
}

/// Port of `parseCron`: `minute hour day-of-month month day-of-week` (Vixie cron syntax: `*`, `5`, `1-5`, `*/15`,
/// `1-30/10`, `5/15`, lists `1,15`; month / weekday names; weekday 7 = Sunday) or a macro (`@hourly`, `@daily` /
/// `@midnight`, `@weekly`, `@monthly`, `@yearly` / `@annually`).
pub fn parse_cron(expression: &str) -> Result<CronSpec, CronParseError> {
    let source = js_trim(expression);
    let fail = |detail: String| CronParseError(format!("Invalid cron \"{source}\": {detail}"));
    let mut text = source.to_string();
    if text.starts_with('@') {
        let lower = text.to_lowercase();
        match CRON_MACROS.iter().find(|(k, _)| *k == lower) {
            Some((_, expansion)) => text = expansion.to_string(),
            None => {
                let names = CRON_MACROS
                    .iter()
                    .map(|(k, _)| *k)
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(fail(format!("unknown macro \"{text}\" (use {names})")));
            }
        }
    }
    let parts: Vec<&str> = text.split(is_js_space).filter(|p| !p.is_empty()).collect();
    if parts.len() != 5 {
        return Err(fail(format!(
            "expected 5 fields (minute hour day-of-month month day-of-week), got {}",
            parts.len()
        )));
    }
    let mut parsed: Vec<Vec<u64>> = Vec::with_capacity(5);
    for (part, field) in parts.iter().zip(FIELDS.iter()) {
        parsed.push(parse_field(part, field).map_err(fail)?);
    }
    let to_u32 = |v: &[u64]| v.iter().map(|n| *n as u32).collect::<Vec<u32>>();
    let mut days_of_week: Vec<u32> = parsed[4].iter().map(|d| (d % 7) as u32).collect();
    days_of_week.sort_unstable();
    days_of_week.dedup();
    Ok(CronSpec {
        minutes: to_u32(&parsed[0]),
        hours: to_u32(&parsed[1]),
        days_of_month: to_u32(&parsed[2]),
        months: to_u32(&parsed[3]),
        days_of_week,
        dom_restricted: !parts[2].starts_with('*'),
        dow_restricted: !parts[4].starts_with('*'),
    })
}

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

/// A fixed offset time zone name Intl accepts: `+01`, `+01:30`, `-0130`. Returns the offset in seconds.
fn parse_offset_zone(name: &str) -> Option<i32> {
    let b = name.as_bytes();
    let sign = match b.first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits: String = name[1..].chars().filter(|c| *c != ':').collect();
    if !is_digits(&digits) || !(digits.len() == 2 || digits.len() == 4) {
        return None;
    }
    let colon_ok =
        !name[1..].contains(':') || name.as_bytes().get(3) == Some(&b':') && name.len() == 6;
    let (h, m): (i32, i32) = (
        digits[..2].parse().ok()?,
        if digits.len() == 4 {
            digits[2..].parse().ok()?
        } else {
            0
        },
    );
    (colon_ok && h <= 23 && m <= 59).then_some(sign * (h * 3600 + m * 60))
}

fn lookup_zone(name: &str) -> Option<TimeZone> {
    if name.is_empty() {
        return None;
    }
    if let Some(secs) = parse_offset_zone(name) {
        return Some(TimeZone::fixed(Offset::from_seconds(secs).ok()?));
    }
    jiff::tz::db().get(name).ok()
}

/// Port of `isValidTimeZone`: true for a time zone name the tz database knows (`UTC`, `Europe/Warsaw`).
pub fn is_valid_time_zone(time_zone: &str) -> bool {
    lookup_zone(time_zone).is_some()
}

/// Port of `canonicalTimeZone`: the standard spelling of a valid time zone name (`europe/warsaw` -> `Europe/Warsaw`,
/// `utc` / `Etc/UTC` -> `UTC`). An unknown name is returned trimmed.
pub fn canonical_time_zone(time_zone: &str) -> String {
    let name = js_trim(time_zone);
    let lower = name.to_lowercase();
    const UTC_ALIASES: [&str; 18] = [
        "utc",
        "etc/utc",
        "uct",
        "etc/uct",
        "universal",
        "etc/universal",
        "zulu",
        "etc/zulu",
        "gmt",
        "etc/gmt",
        "gmt0",
        "gmt+0",
        "gmt-0",
        "etc/gmt0",
        "etc/gmt+0",
        "etc/gmt-0",
        "greenwich",
        "etc/greenwich",
    ];
    if UTC_ALIASES.contains(&lower.as_str()) {
        return "UTC".to_string();
    }
    if let Some(secs) = parse_offset_zone(name) {
        let sign = if secs < 0 { '-' } else { '+' };
        let a = secs.abs();
        return format!("{sign}{:02}:{:02}", a / 3600, a % 3600 / 60);
    }
    match lookup_zone(name).as_ref().and_then(|tz| tz.iana_name()) {
        Some(n) => n.to_string(),
        None => name.to_string(),
    }
}

struct Zone {
    /// The literal name `UTC`: the JS skips Intl for it (and keeps milliseconds).
    literal_utc: bool,
    tz: TimeZone,
}

impl Zone {
    fn new(name: &str) -> Option<Zone> {
        Some(Zone {
            literal_utc: name == "UTC",
            tz: lookup_zone(name)?,
        })
    }

    /// `wallMs`: the wall-clock time of `instant` in the zone, as epoch ms of the same fields read as UTC (the
    /// fields come from Intl at second resolution, so milliseconds are dropped outside literal `UTC`).
    fn wall_ms(&self, instant: i64) -> i64 {
        if self.literal_utc {
            return instant;
        }
        let secs = instant.div_euclid(1000);
        match Timestamp::from_second(secs) {
            Ok(ts) => (secs + i64::from(self.tz.to_offset(ts).seconds())) * 1000,
            Err(_) => instant,
        }
    }

    /// `instantOf`: the instant of a wall-clock time (fields as UTC epoch ms) in the zone. A time repeated by a
    /// backward shift resolves to its first occurrence; a time skipped by a forward shift to the same distance after
    /// the shift (02:30 in a 02:00 -> 03:00 gap -> 03:30).
    fn instant_of(&self, wall: i64) -> i64 {
        if self.literal_utc {
            return wall;
        }
        let before = self.wall_ms(wall - DAY_MS) - (wall - DAY_MS);
        let after = self.wall_ms(wall + DAY_MS) - (wall + DAY_MS);
        let exact = [wall - before, wall - after]
            .into_iter()
            .filter(|t| self.wall_ms(*t) == wall)
            .min();
        exact.unwrap_or(wall - before)
    }
}

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Date arithmetic (proleptic Gregorian, UTC)
// ---------------------------------------------------------------------------

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `Date.UTC(y, m0, d, h, mi)`: month, day, hour and minute may overflow into the next unit.
fn date_utc(y: i64, m0: i64, d: i64, h: i64, mi: i64) -> i64 {
    let y = y + m0.div_euclid(12);
    let m = m0.rem_euclid(12) + 1;
    let days = days_from_civil(y, m, 1) + d - 1;
    ((days * 24 + h) * 60 + mi) * 60_000
}

/// The UTC fields of an epoch ms (`getUTCFullYear` .. `getUTCDay`).
struct Civil {
    y: i64,
    m0: i64,
    d: i64,
    h: i64,
    mi: i64,
    dow: usize,
}

fn civil(ms: i64) -> Civil {
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(days);
    Civil {
        y,
        m0: m - 1,
        d,
        h: rem / 3_600_000,
        mi: rem % 3_600_000 / 60_000,
        dow: (days + 4).rem_euclid(7) as usize,
    }
}

fn flags(values: &[u32], size: usize) -> Vec<bool> {
    let mut out = vec![false; size];
    for v in values {
        out[*v as usize] = true;
    }
    out
}

struct Matcher {
    minute_ok: Vec<bool>,
    hour_ok: Vec<bool>,
    dom_ok: Vec<bool>,
    month_ok: Vec<bool>,
    dow_ok: Vec<bool>,
    either: bool,
}

impl Matcher {
    fn new(spec: &CronSpec) -> Self {
        Matcher {
            minute_ok: flags(&spec.minutes, 60),
            hour_ok: flags(&spec.hours, 24),
            dom_ok: flags(&spec.days_of_month, 32),
            month_ok: flags(&spec.months, 13),
            dow_ok: flags(&spec.days_of_week, 7),
            either: spec.dom_restricted && spec.dow_restricted,
        }
    }

    fn day_ok(&self, c: &Civil) -> bool {
        let (dom, dow) = (self.dom_ok[c.d as usize], self.dow_ok[c.dow]);
        if self.either { dom || dow } else { dom && dow }
    }
}

/// `nextAfterEveryHour`: for an expression whose hour field covers every hour it fires by elapsed time, so the walk
/// goes over instants instead of wall-clock times. An hour repeated by fall-back runs in both passes; an hour skipped
/// by spring-forward has no runs.
fn next_after_every_hour(spec: &CronSpec, from: i64, zone: &Zone) -> Option<i64> {
    let m = Matcher::new(spec);
    let limit = from + CRON_HORIZON_YEARS * 366 * DAY_MS;
    let mut t = from.div_euclid(60_000) * 60_000 + 60_000;
    while t <= limit {
        let c = civil(zone.wall_ms(t));
        let next = if !m.month_ok[(c.m0 + 1) as usize] {
            zone.instant_of(date_utc(c.y, c.m0 + 1, 1, 0, 0))
        } else if !m.day_ok(&c) {
            zone.instant_of(date_utc(c.y, c.m0, c.d + 1, 0, 0))
        } else {
            let minute = c.mi as usize;
            if m.minute_ok[minute] {
                return Some(t);
            }
            let mut ahead = 1;
            while minute + ahead < 60 && !m.minute_ok[minute + ahead] {
                ahead += 1;
            }
            t + ahead as i64 * 60_000
        };
        // Always move forward (a jump to the next wall day / month never lands before `t`; guard anyway).
        t = if next > t { next } else { t + 60_000 };
    }
    None
}

/// `nextAfter`: the first run strictly after `from` (whole minutes), or None when none within the horizon.
fn next_after(spec: &CronSpec, from: i64, zone: &Zone) -> Option<i64> {
    if spec.hours.len() == 24 && !zone.literal_utc {
        return next_after_every_hour(spec, from, zone);
    }
    let m = Matcher::new(spec);
    let start = civil(zone.wall_ms(from));
    let limit = date_utc(start.y + CRON_HORIZON_YEARS, start.m0, start.d, 0, 0);
    // Wall-clock fields walked as UTC; the next whole minute after `from`'s wall time.
    let mut t = date_utc(start.y, start.m0, start.d, start.h, start.mi + 1);
    while t <= limit {
        let c = civil(t);
        if !m.month_ok[(c.m0 + 1) as usize] {
            t = date_utc(c.y, c.m0 + 1, 1, 0, 0);
            continue;
        }
        if !m.day_ok(&c) {
            t = date_utc(c.y, c.m0, c.d + 1, 0, 0);
            continue;
        }
        if !m.hour_ok[c.h as usize] {
            t = date_utc(c.y, c.m0, c.d, c.h + 1, 0);
            continue;
        }
        if !m.minute_ok[c.mi as usize] {
            t += 60_000;
            continue;
        }
        // A repeated wall time already run (its first occurrence is not after `from`) is skipped.
        let instant = zone.instant_of(t);
        if instant > from {
            return Some(instant);
        }
        t += 60_000;
    }
    None
}

/// An expression or an already parsed spec (`string | CronSpec` in the TS).
pub enum CronInput<'a> {
    Expr(&'a str),
    Spec(&'a CronSpec),
}

impl<'a> From<&'a str> for CronInput<'a> {
    fn from(s: &'a str) -> Self {
        Self::Expr(s)
    }
}
impl<'a> From<&'a String> for CronInput<'a> {
    fn from(s: &'a String) -> Self {
        Self::Expr(s)
    }
}
impl<'a> From<&'a CronSpec> for CronInput<'a> {
    fn from(s: &'a CronSpec) -> Self {
        Self::Spec(s)
    }
}

/// Port of `nextCronRuns`: the next `n` run times (epoch ms) strictly after `from_ms`, with the fields read as
/// wall-clock time in `time_zone` (IANA name; the TS default is `UTC`). Fewer (or none) when the expression has no more
/// matches within `CRON_HORIZON_YEARS`.
pub fn next_cron_runs<'a>(
    cron: impl Into<CronInput<'a>>,
    from_ms: i64,
    n: usize,
    time_zone: &str,
) -> Result<Vec<i64>, CronRunError> {
    let parsed;
    let spec = match cron.into() {
        CronInput::Expr(e) => {
            parsed = parse_cron(e)?;
            &parsed
        }
        CronInput::Spec(s) => s,
    };
    let zone =
        Zone::new(time_zone).ok_or_else(|| CronRunError::UnknownTimeZone(time_zone.to_string()))?;
    let mut out = Vec::new();
    let mut cursor = from_ms;
    while out.len() < n {
        let Some(next) = next_after(spec, cursor, &zone) else {
            break;
        };
        out.push(next);
        cursor = next;
    }
    Ok(out)
}

/// Port of `nextCronRun`: the first run strictly after `from_ms`, or None when it never fires again.
pub fn next_cron_run<'a>(
    cron: impl Into<CronInput<'a>>,
    from_ms: i64,
    time_zone: &str,
) -> Result<Option<i64>, CronRunError> {
    Ok(next_cron_runs(cron, from_ms, 1, time_zone)?
        .first()
        .copied())
}

/// `cronProblem` against an explicit "now" (epoch ms): why the expression is unusable (syntax, or it never fires),
/// or None when it is fine.
pub fn cron_problem_at(expression: &str, now_ms: i64) -> Option<String> {
    let spec = match parse_cron(expression) {
        Ok(s) => s,
        Err(e) => return Some(e.0),
    };
    match next_cron_run(&spec, now_ms, "UTC") {
        Ok(Some(_)) => None,
        _ => Some(format!(
            "Invalid cron \"{}\": never fires (no such date)",
            js_trim(expression)
        )),
    }
}

/// Port of `cronProblem` (reads the system clock).
pub fn cron_problem(expression: &str) -> Option<String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    cron_problem_at(expression, now)
}

/// Port of `zonedDate`: the calendar date `YYYY-MM-DD` of `at_ms` in the zone. None for an unknown zone (the TS throws).
pub fn zoned_date(at_ms: i64, time_zone: &str) -> Option<String> {
    let zone = Zone::new(time_zone)?;
    let c = civil(zone.wall_ms(at_ms));
    Some(format!("{:04}-{:02}-{:02}", c.y, c.m0 + 1, c.d))
}

/// Port of the scheduler's `zonedHour`: the hour of day (0-23) of `at_ms` in the zone. None for an unknown zone.
pub fn zoned_hour(at_ms: i64, time_zone: &str) -> Option<u32> {
    let zone = Zone::new(time_zone)?;
    Some((zone.wall_ms(at_ms).rem_euclid(86_400_000) / 3_600_000) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoned_hour_reads_the_wall_clock_of_the_zone() {
        assert_eq!(zoned_hour(ms("2026-01-15T05:30:00Z"), "UTC"), Some(5));
        assert_eq!(
            zoned_hour(ms("2026-01-15T05:30:00Z"), "Europe/Warsaw"),
            Some(6)
        );
        assert_eq!(
            zoned_hour(ms("2026-01-15T23:30:00Z"), "Europe/Warsaw"),
            Some(0)
        );
        assert_eq!(zoned_hour(0, "Not/AZone"), None);
    }

    fn ms(iso: &str) -> i64 {
        iso.parse::<Timestamp>().unwrap().as_millisecond()
    }
    fn iso(ms: i64) -> String {
        Timestamp::from_millisecond(ms)
            .unwrap()
            .strftime("%Y-%m-%dT%H:%M:%S.%3fZ")
            .to_string()
    }
    fn runs(expr: &str, from: &str, n: usize, tz: &str) -> Vec<String> {
        next_cron_runs(expr, ms(from), n, tz)
            .unwrap()
            .into_iter()
            .map(iso)
            .collect()
    }
    fn err(expr: &str) -> String {
        parse_cron(expr).unwrap_err().0
    }

    #[test]
    fn parses_fields_lists_ranges_steps_and_names() {
        let s = parse_cron("*/15 9-17 1,15 jan-mar mon-fri").unwrap();
        assert_eq!(s.minutes, [0, 15, 30, 45]);
        assert_eq!(s.hours, (9..=17).collect::<Vec<_>>());
        assert_eq!(s.days_of_month, [1, 15]);
        assert_eq!(s.months, [1, 2, 3]);
        assert_eq!(s.days_of_week, [1, 2, 3, 4, 5]);
        assert!(s.dom_restricted && s.dow_restricted);
        let s = parse_cron("5/20 0 * * 7,0").unwrap();
        assert_eq!(s.minutes, [5, 25, 45]);
        assert_eq!(s.days_of_week, [0]);
        assert!(!s.dom_restricted && s.dow_restricted);
        assert_eq!(parse_cron("1-30/10 * * * *").unwrap().minutes, [1, 11, 21]);
        assert_eq!(
            parse_cron("  @Daily ").unwrap(),
            parse_cron("0 0 * * *").unwrap()
        );
        assert_eq!(parse_cron("0 0 * * SUN").unwrap().days_of_week, [0]);
    }

    #[test]
    fn parse_errors_match_the_ts_messages() {
        assert_eq!(
            err(""),
            "Invalid cron \"\": expected 5 fields (minute hour day-of-month month day-of-week), got 0"
        );
        assert_eq!(
            err("* * * *"),
            "Invalid cron \"* * * *\": expected 5 fields (minute hour day-of-month month day-of-week), got 4"
        );
        assert_eq!(
            err("60 * * * *"),
            "Invalid cron \"60 * * * *\": minute value 60 is out of range 0-59"
        );
        assert_eq!(
            err("* * 0 * *"),
            "Invalid cron \"* * 0 * *\": day of month value 0 is out of range 1-31"
        );
        assert_eq!(
            err("* * * foo *"),
            "Invalid cron \"* * * foo *\": \"foo\" is not a valid month"
        );
        assert_eq!(
            err("*/0 * * * *"),
            "Invalid cron \"*/0 * * * *\": invalid step \"0\" in the minute field"
        );
        assert_eq!(
            err("*/x * * * *"),
            "Invalid cron \"*/x * * * *\": invalid step \"x\" in the minute field"
        );
        assert_eq!(
            err("5-1 * * * *"),
            "Invalid cron \"5-1 * * * *\": invalid range 5-1 in the minute field"
        );
        assert_eq!(
            err("1,,2 * * * *"),
            "Invalid cron \"1,,2 * * * *\": empty list item in the minute field"
        );
        assert_eq!(
            err("1/2/3 * * * *"),
            "Invalid cron \"1/2/3 * * * *\": \"1/2/3\" is not a valid minute"
        );
        assert_eq!(
            err("-5 * * * *"),
            "Invalid cron \"-5 * * * *\": \"-5\" is not a valid minute"
        );
        assert_eq!(
            err("1-2-3 * * * *"),
            "Invalid cron \"1-2-3 * * * *\": \"1-2-3\" is not a valid minute"
        );
        assert_eq!(
            err("@sometimes"),
            "Invalid cron \"@sometimes\": unknown macro \"@sometimes\" (use @yearly, @annually, @monthly, @weekly, @daily, @midnight, @hourly)"
        );
    }

    #[test]
    fn next_runs_in_utc() {
        assert_eq!(
            runs("*/15 * * * *", "2026-10-14T10:07:30Z", 3, "UTC"),
            [
                "2026-10-14T10:15:00.000Z",
                "2026-10-14T10:30:00.000Z",
                "2026-10-14T10:45:00.000Z"
            ]
        );
        // strictly after `from`
        assert_eq!(
            runs("0 12 * * *", "2026-10-14T12:00:00Z", 1, "UTC"),
            ["2026-10-15T12:00:00.000Z"]
        );
        assert_eq!(
            runs("30 8 * * 1-5", "2026-10-16T09:00:00Z", 2, "UTC"),
            ["2026-10-19T08:30:00.000Z", "2026-10-20T08:30:00.000Z"]
        );
        // either day field when both are restricted
        assert_eq!(
            runs("0 0 13 * 5", "2026-10-01T00:00:00Z", 3, "UTC"),
            [
                "2026-10-02T00:00:00.000Z",
                "2026-10-09T00:00:00.000Z",
                "2026-10-13T00:00:00.000Z"
            ]
        );
        // leap day, 8-year gap at 2100
        assert_eq!(
            runs("0 0 29 2 *", "2096-03-01T00:00:00Z", 1, "UTC"),
            ["2104-02-29T00:00:00.000Z"]
        );
    }

    #[test]
    fn never_firing_expressions() {
        assert_eq!(
            runs("0 0 31 2 *", "2026-01-01T00:00:00Z", 3, "UTC"),
            Vec::<String>::new()
        );
        assert_eq!(
            cron_problem_at("0 0 31 2 *", ms("2026-01-01T00:00:00Z")).as_deref(),
            Some("Invalid cron \"0 0 31 2 *\": never fires (no such date)")
        );
        assert_eq!(
            cron_problem_at("0 0 * * *", ms("2026-01-01T00:00:00Z")),
            None
        );
        assert!(
            cron_problem_at("nope", 0)
                .unwrap()
                .starts_with("Invalid cron \"nope\"")
        );
        assert!(cron_problem("*/5 * * * *").is_none());
    }

    /// Cases generated by running the TypeScript `nextCronRuns` (`packages/shared/src/cron.cases.json`, also run by cron.cases.test.ts): `[expr, from, n, zone, runs]`
    /// and `[expr, error]` for expressions that do not parse. Covers DST gaps / overlaps, every-hour expressions,
    /// day-field combinations and zones with half-hour offsets.
    #[test]
    fn matches_the_typescript_on_generated_cases() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/shared/src/cron.cases.json"
        ))
        .unwrap();
        let (runs_cases, error_cases) = (
            cases["runs"].as_array().unwrap(),
            cases["errors"].as_array().unwrap(),
        );
        assert!(runs_cases.len() > 50 && !error_cases.is_empty());
        for c in runs_cases {
            let (expr, from, n, tz) = (
                c[0].as_str().unwrap(),
                c[1].as_str().unwrap(),
                c[2].as_u64().unwrap(),
                c[3].as_str().unwrap(),
            );
            let want: Vec<String> = c[4]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            assert_eq!(
                runs(expr, from, n as usize, tz),
                want,
                "{expr} from {from} in {tz}"
            );
        }
        for c in error_cases {
            assert_eq!(err(c[0].as_str().unwrap()), c[1].as_str().unwrap());
        }
    }

    #[test]
    fn zone_names() {
        assert!(is_valid_time_zone("UTC"));
        assert!(is_valid_time_zone("Europe/Warsaw"));
        assert!(!is_valid_time_zone(""));
        assert!(!is_valid_time_zone("Mars/Base"));
        assert_eq!(canonical_time_zone("europe/warsaw"), "Europe/Warsaw");
        assert_eq!(canonical_time_zone("utc"), "UTC");
        assert_eq!(canonical_time_zone("Etc/UTC"), "UTC");
        assert_eq!(canonical_time_zone(" Mars/Base "), "Mars/Base");
        assert_eq!(
            next_cron_runs("* * * * *", 0, 1, "Mars/Base"),
            Err(CronRunError::UnknownTimeZone("Mars/Base".into()))
        );
        assert_eq!(
            zoned_date(ms("2026-07-01T23:30:00Z"), "Europe/Warsaw").as_deref(),
            Some("2026-07-02")
        );
        assert_eq!(
            zoned_date(ms("2026-07-01T23:30:00Z"), "UTC").as_deref(),
            Some("2026-07-01")
        );
    }
}
