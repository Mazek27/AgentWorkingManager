use super::*;

fn ms(s: &str) -> i64 {
    parse_ms(s).unwrap()
}
fn v(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}
// 2026-10-14 is a Wednesday; its week starts Monday 2026-10-12.
fn now() -> i64 {
    ms("2026-10-14T12:00:00Z")
}

// Ported from throughput.test.ts "returns exactly `weeks` zero-filled buckets, oldest first"
#[test]
fn zero_filled_oldest_first() {
    let r = compute_throughput(&[], &[], 4, now());
    let starts: Vec<_> = r.iter().map(|b| b.week_start.as_str()).collect();
    assert_eq!(
        starts,
        ["2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12"]
    );
    assert!(r.iter().all(|b| b.created == 0 && b.completed == 0));
}

// Ported from throughput.test.ts "flags only the last bucket as partial"
#[test]
fn only_last_partial() {
    let r = compute_throughput(&[], &[], 3, now());
    assert_eq!(
        r.iter().map(|b| b.partial).collect::<Vec<_>>(),
        [false, false, true]
    );
}

// Ported from throughput.test.ts "puts Monday 00:00Z in the new week and Sunday 23:59:59Z in the previous"
#[test]
fn week_boundaries() {
    let r = compute_throughput(
        &v(&["2026-10-12T00:00:00Z", "2026-10-11T23:59:59Z"]),
        &v(&["2026-10-05T00:00:00Z"]),
        2,
        now(),
    );
    assert_eq!(
        (r[1].week_start.as_str(), r[1].created, r[1].completed),
        ("2026-10-12", 1, 0)
    );
    assert_eq!(
        (r[0].week_start.as_str(), r[0].created, r[0].completed),
        ("2026-10-05", 1, 1)
    );
}

// Ported from throughput.test.ts "ignores future, too-old and invalid timestamps"
#[test]
fn ignores_out_of_range() {
    let r = compute_throughput(
        &v(&["2026-10-14T12:00:01Z", "2026-10-04T23:59:59Z", "nope"]),
        &v(&["2027-01-01T00:00:00Z"]),
        2,
        now(),
    );
    assert_eq!(r.iter().map(|b| b.created + b.completed).sum::<u64>(), 0);
}

// Ported from throughput.test.ts "counts a timestamp equal to now in the last bucket"
#[test]
fn now_in_last_bucket() {
    let r = compute_throughput(&v(&["2026-10-14T12:00:00.000Z"]), &[], 1, now());
    assert_eq!(r[0].created, 1);
}

// Ported from throughput.test.ts "formats weekStart as YYYY-MM-DD"
#[test]
fn week_start_format() {
    for b in compute_throughput(&[], &[], 26, now()) {
        let s = b.week_start.as_bytes();
        assert!(
            s.len() == 10 && s[4] == b'-' && s[7] == b'-',
            "{}",
            b.week_start
        );
    }
}

// Ported from throughput.test.ts "exposes helpers"
#[test]
fn helpers() {
    assert_eq!(
        week_start_of(ms("2026-10-18T23:59:59Z")),
        ms("2026-10-12T00:00:00Z")
    );
    assert_eq!(throughput_span_start(1, now()), ms("2026-10-12T00:00:00Z"));
}

// Added: computeDailyThroughput has no vitest case of its own.
#[test]
fn daily_buckets() {
    let r = compute_daily_throughput(
        &v(&[
            "2026-10-14T00:00:00Z",
            "2026-10-12T23:59:59Z",
            "2026-10-11T23:59:59Z",
        ]),
        3,
        now(),
    );
    let d: Vec<_> = r
        .iter()
        .map(|b| (b.date.as_str(), b.completed, b.partial))
        .collect();
    assert_eq!(
        d,
        [
            ("2026-10-12", 1, false),
            ("2026-10-13", 0, false),
            ("2026-10-14", 1, true)
        ]
    );
}
