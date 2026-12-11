//! `x-awm-original-timestamp` (`http/original-time.ts`, CONTRACT "Original timestamp (hook outbox)").

use awm_core::util::iso;
use axum::http::HeaderMap;
use chrono::{DateTime, Utc};

/// Header the plugin's hook outbox sends on a replayed write.
pub const ORIGINAL_TIMESTAMP_HEADER: &str = "x-awm-original-timestamp";
/// `REPLAY_MAX_AGE_MS` of `services/replay.ts`.
pub const REPLAY_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS: i64 = 60 * 1000;

/// ISO-8601 date-time with an explicit zone (Z or +-hh:mm), seconds optional: a zone-less time would be read in the
/// server's local time. Returns the text with `:00` seconds added when they are missing.
fn with_seconds(raw: &str) -> Option<String> {
    let b = raw.as_bytes();
    let digits = |r: std::ops::Range<usize>| {
        b.get(r.clone())
            .is_some_and(|s| s.len() == r.len() && s.iter().all(u8::is_ascii_digit))
    };
    let date_ok = digits(0..4)
        && b.get(4) == Some(&b'-')
        && digits(5..7)
        && b.get(7) == Some(&b'-')
        && digits(8..10)
        && b.get(10) == Some(&b'T')
        && digits(11..13)
        && b.get(13) == Some(&b':')
        && digits(14..16);
    if !date_ok {
        return None;
    }
    let rest = &raw[16..];
    let (secs, zone): (&str, &str) = match rest.strip_prefix(':') {
        Some(s) => {
            if !digits(17..19) {
                return None;
            }
            let after = &s[2..];
            match after.strip_prefix('.') {
                Some(frac) => {
                    let n = frac.bytes().take_while(u8::is_ascii_digit).count();
                    if !(1..=9).contains(&n) {
                        return None;
                    }
                    (&raw[16..20 + n], &frac[n..])
                }
                None => (&raw[16..19], after),
            }
        }
        None => ("", rest),
    };
    let zb = zone.as_bytes();
    let zone_ok = zone == "Z"
        || (zb.len() == 6
            && matches!(zb[0], b'+' | b'-')
            && zb[1..3].iter().all(u8::is_ascii_digit)
            && zb[3] == b':'
            && zb[4..].iter().all(u8::is_ascii_digit));
    zone_ok.then(|| {
        format!(
            "{}{}{zone}",
            &raw[..16],
            if secs.is_empty() { ":00" } else { secs }
        )
    })
}

/// The time a replayed write originally happened, as an ISO string; `None` (= now) when the header is missing, not an
/// ISO-8601 date-time with a zone, older than 7 days or more than 60 s in the future. A time up to 60 s ahead clamps to
/// `now_ms`. Never fails.
pub fn original_timestamp(headers: &HeaderMap, now_ms: i64) -> Option<String> {
    let raw = headers
        .get(ORIGINAL_TIMESTAMP_HEADER)?
        .to_str()
        .ok()?
        .trim()
        .to_string();
    let t = DateTime::parse_from_rfc3339(&with_seconds(&raw)?)
        .ok()?
        .timestamp_millis();
    if t < now_ms - REPLAY_MAX_AGE_MS || t > now_ms + MAX_FUTURE_MS {
        return None;
    }
    DateTime::<Utc>::from_timestamp_millis(t.min(now_ms)).map(iso)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(v: &str) -> HeaderMap {
        let mut m = HeaderMap::new();
        m.insert(ORIGINAL_TIMESTAMP_HEADER, v.parse().unwrap());
        m
    }

    // Ported from original-time.test.ts.
    #[test]
    fn accepts_recent_zoned_times_and_clamps_the_future() {
        let now = 1_700_000_000_000; // 2023-11-14T22:13:20Z
        assert_eq!(
            original_timestamp(&h("2023-11-14T22:00:00Z"), now).as_deref(),
            Some("2023-11-14T22:00:00.000Z")
        );
        assert_eq!(
            original_timestamp(&h("2023-11-14T22:00Z"), now).as_deref(),
            Some("2023-11-14T22:00:00.000Z")
        );
        assert_eq!(
            original_timestamp(&h("2023-11-14T23:00:00+01:00"), now).as_deref(),
            Some("2023-11-14T22:00:00.000Z")
        );
        assert_eq!(
            original_timestamp(&h("2023-11-14T22:14:00Z"), now).as_deref(),
            Some("2023-11-14T22:13:20.000Z")
        );
        assert_eq!(original_timestamp(&h("2023-11-14T22:14:30Z"), now), None);
        assert_eq!(original_timestamp(&h("2023-11-01T00:00:00Z"), now), None);
        assert_eq!(original_timestamp(&h("2023-11-14T22:00:00"), now), None);
        assert_eq!(original_timestamp(&h("yesterday"), now), None);
        assert_eq!(original_timestamp(&HeaderMap::new(), now), None);
    }
}
