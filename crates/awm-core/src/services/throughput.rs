//! Port of `packages/server/src/services/throughput.ts`: pure weekly / daily created-completed buckets (UTC).

use awm_shared::model_c::{ThroughputDay, ThroughputWeek};
use chrono::DateTime;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const WEEK_MS: i64 = 7 * DAY_MS;

/// `Date.parse` of an ISO timestamp; `None` for anything unparsable.
fn parse_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn ymd(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// Start (ms, Monday 00:00 UTC) of the ISO week containing `ms`.
pub fn week_start_of(ms: i64) -> i64 {
    let day = ms.div_euclid(DAY_MS);
    // 1970-01-01 was a Thursday, so Monday = 0 is (day + 3) mod 7.
    (day - (day + 3).rem_euclid(7)) * DAY_MS
}

/// Start (ms) of the oldest of `weeks` buckets ending with the week of `now_ms`.
pub fn throughput_span_start(weeks: i64, now_ms: i64) -> i64 {
    week_start_of(now_ms) - (weeks - 1) * WEEK_MS
}

/// Exactly `weeks` ISO-week buckets, oldest first, zero-filled; the last holds `now_ms` and is `partial`.
/// Timestamps before the first bucket, after `now_ms` or invalid are ignored.
pub fn compute_throughput(
    created_ats: &[String],
    completed_ats: &[String],
    weeks: usize,
    now_ms: i64,
) -> Vec<ThroughputWeek> {
    let start = throughput_span_start(weeks as i64, now_ms);
    let mut buckets: Vec<ThroughputWeek> = (0..weeks)
        .map(|i| ThroughputWeek {
            week_start: ymd(start + i as i64 * WEEK_MS),
            created: 0,
            completed: 0,
            partial: i == weeks - 1,
        })
        .collect();
    let idx = |iso: &String| {
        parse_ms(iso)
            .filter(|&ms| ms >= start && ms <= now_ms)
            .map(|ms| ((ms - start) / WEEK_MS) as usize)
    };
    for i in created_ats.iter().filter_map(idx) {
        buckets[i].created += 1;
    }
    for i in completed_ats.iter().filter_map(idx) {
        buckets[i].completed += 1;
    }
    buckets
}

/// Completed counts per UTC day: exactly `days` buckets, oldest first, zero-filled; the last is today and `partial`.
pub fn compute_daily_throughput(
    completed_ats: &[String],
    days: usize,
    now_ms: i64,
) -> Vec<ThroughputDay> {
    let start = now_ms.div_euclid(DAY_MS) * DAY_MS - (days as i64 - 1) * DAY_MS;
    let mut buckets: Vec<ThroughputDay> = (0..days)
        .map(|i| ThroughputDay {
            date: ymd(start + i as i64 * DAY_MS),
            completed: 0,
            partial: i == days - 1,
        })
        .collect();
    for ms in completed_ats
        .iter()
        .filter_map(|s| parse_ms(s))
        .filter(|&ms| ms >= start && ms <= now_ms)
    {
        buckets[((ms - start) / DAY_MS) as usize].completed += 1;
    }
    buckets
}

#[cfg(test)]
mod tests;
