//! Counter helpers of `index.ts` (reserve_number): `parseCounterValue`, `inferCounterShape`, `compareCounterValues`,
//! `formatCounterValue`, `bumpCounterValue`.
//!
//! `CounterKind` / `CounterBump` are defined here as minimal local copies of the zod enums. Integers are `u64`
//! (the TS uses `number`; values above 2^64 do not parse here).

use super::js_trim;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CounterKind {
    Int,
    Semver,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CounterBump {
    Major,
    Minor,
    #[default]
    Patch,
}

/// A parsed counter value: an integer, or `[major, minor, patch]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CounterValue {
    Int(u64),
    Semver([u64; 3]),
}

/// `kind` and zero-padding width of a counter (`COUNTER_PRESETS` entries and `inferCounterShape` results).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CounterShape {
    pub kind: CounterKind,
    pub width: usize,
}

/// Port of `COUNTER_PRESETS[name]`.
pub fn counter_preset(name: &str) -> Option<CounterShape> {
    match name {
        "migration" => Some(CounterShape {
            kind: CounterKind::Int,
            width: 4,
        }),
        "protocol" => Some(CounterShape {
            kind: CounterKind::Int,
            width: 0,
        }),
        "plugin-version" => Some(CounterShape {
            kind: CounterKind::Semver,
            width: 0,
        }),
        _ => None,
    }
}

fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_semver(s: &str) -> Option<[u64; 3]> {
    let mut parts = s.split('.');
    let (a, b, c) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || ![a, b, c].iter().all(|p| all_digits(p)) {
        return None;
    }
    Some([a.parse().ok()?, b.parse().ok()?, c.parse().ok()?])
}

/// Port of `parseCounterValue`: int -> number, semver -> `[major, minor, patch]`; None when it does not match.
pub fn parse_counter_value(kind: CounterKind, raw: &str) -> Option<CounterValue> {
    let s = js_trim(raw);
    match kind {
        CounterKind::Int => {
            if all_digits(s) {
                s.parse().ok().map(CounterValue::Int)
            } else {
                None
            }
        }
        CounterKind::Semver => parse_semver(s).map(CounterValue::Semver),
    }
}

/// Port of `inferCounterShape`: the preset for a known name, else derived from its first floor.
pub fn infer_counter_shape(name: &str, floor: &str) -> CounterShape {
    if let Some(p) = counter_preset(name) {
        return p;
    }
    let f = js_trim(floor);
    if parse_semver(f).is_some() {
        return CounterShape {
            kind: CounterKind::Semver,
            width: 0,
        };
    }
    let len = f.encode_utf16().count();
    CounterShape {
        kind: CounterKind::Int,
        width: if len > 1 && f.starts_with('0') {
            len
        } else {
            0
        },
    }
}

fn sign<T: Ord>(a: T, b: T) -> i32 {
    match a.cmp(&b) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    }
}

/// Port of `compareCounterValues`: numeric comparison (-1, 0, 1); unparsable values sort lowest.
pub fn compare_counter_values(kind: CounterKind, a: &str, b: &str) -> i32 {
    match (parse_counter_value(kind, a), parse_counter_value(kind, b)) {
        (None, None) => 0,
        (None, _) => -1,
        (_, None) => 1,
        (Some(CounterValue::Int(x)), Some(CounterValue::Int(y))) => sign(x, y),
        (Some(CounterValue::Semver(x)), Some(CounterValue::Semver(y))) => sign(x, y),
        _ => 0,
    }
}

/// Port of `formatCounterValue`: an int zero-padded to `width`; a semver triplet as `x.y.z`.
pub fn format_counter_value(width: usize, value: CounterValue) -> String {
    match value {
        CounterValue::Semver([a, b, c]) => format!("{a}.{b}.{c}"),
        CounterValue::Int(n) => format!("{n:0>width$}"),
    }
}

/// Port of `bumpCounterValue`: int + 1, semver bumped by `bump` (lower parts reset to 0). Err = the TS exception
/// message (`invalid <kind> value "<base>"`).
pub fn bump_counter_value(
    kind: CounterKind,
    width: usize,
    base: &str,
    bump: CounterBump,
) -> Result<String, String> {
    let Some(p) = parse_counter_value(kind, base) else {
        let k = match kind {
            CounterKind::Int => "int",
            CounterKind::Semver => "semver",
        };
        return Err(format!("invalid {k} value \"{base}\""));
    };
    Ok(match p {
        CounterValue::Int(n) => format_counter_value(width, CounterValue::Int(n + 1)),
        CounterValue::Semver([ma, mi, pa]) => {
            let next = match bump {
                CounterBump::Major => [ma + 1, 0, 0],
                CounterBump::Minor => [ma, mi + 1, 0],
                CounterBump::Patch => [ma, mi, pa + 1],
            };
            format_counter_value(0, CounterValue::Semver(next))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use CounterKind::{Int, Semver};

    #[test]
    fn parses_by_kind() {
        assert_eq!(
            parse_counter_value(Int, "0073"),
            Some(CounterValue::Int(73))
        );
        assert_eq!(parse_counter_value(Int, "1.2.3"), None);
        assert_eq!(
            parse_counter_value(Semver, "0.66.0"),
            Some(CounterValue::Semver([0, 66, 0]))
        );
        assert_eq!(parse_counter_value(Semver, "66"), None);
    }

    #[test]
    fn infers_shape() {
        assert_eq!(
            infer_counter_shape("migration", "0072"),
            CounterShape {
                kind: Int,
                width: 4
            }
        );
        assert_eq!(
            infer_counter_shape("other", "1.2.3"),
            CounterShape {
                kind: Semver,
                width: 0
            }
        );
        assert_eq!(
            infer_counter_shape("other", "007"),
            CounterShape {
                kind: Int,
                width: 3
            }
        );
        assert_eq!(
            infer_counter_shape("other", "7"),
            CounterShape {
                kind: Int,
                width: 0
            }
        );
    }

    #[test]
    fn compares_numerically() {
        assert_eq!(compare_counter_values(Int, "0100", "0099"), 1);
        assert_eq!(compare_counter_values(Semver, "0.9.0", "0.10.0"), -1);
        assert_eq!(compare_counter_values(Semver, "1.0.0", "1.0.0"), 0);
        assert_eq!(compare_counter_values(Int, "x", "1"), -1);
        assert_eq!(compare_counter_values(Int, "1", "x"), 1);
        assert_eq!(compare_counter_values(Int, "x", "y"), 0);
    }

    #[test]
    fn formats_and_bumps() {
        assert_eq!(format_counter_value(4, CounterValue::Int(73)), "0073");
        let p = CounterBump::Patch;
        assert_eq!(bump_counter_value(Int, 4, "0072", p).unwrap(), "0073");
        assert_eq!(
            bump_counter_value(Semver, 0, "0.65.3", p).unwrap(),
            "0.65.4"
        );
        assert_eq!(
            bump_counter_value(Semver, 0, "0.65.3", CounterBump::Minor).unwrap(),
            "0.66.0"
        );
        assert_eq!(
            bump_counter_value(Semver, 0, "0.65.3", CounterBump::Major).unwrap(),
            "1.0.0"
        );
        assert!(bump_counter_value(Int, 0, "x", p).is_err());
    }
}
