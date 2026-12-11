// Ported from packages/server/src/services/project-import/value-maps.test.ts
use super::*;
use Parsed::{Blank, Invalid, Value};

fn est(v: &str) -> Parsed<Estimate> {
    parse_estimate(v, false)
}
fn m(n: i64) -> Parsed<Estimate> {
    Value(Estimate::Minutes(n))
}
fn map<T: Copy>(pairs: &[(&str, T)]) -> HashMap<String, T> {
    pairs.iter().map(|(k, v)| (k.to_string(), *v)).collect()
}

#[test]
fn normalise_value_lowercases_trims_and_collapses() {
    // normaliseValue: lower-cases, trims and collapses _ - and spaces
    assert_eq!(normalise_value("  In_Progress "), "in progress");
    assert_eq!(normalise_value("on--hold"), "on hold");
}

#[test]
fn map_status_reads_names_and_synonyms() {
    // mapStatus: reads AWM status names and synonyms
    assert_eq!(map_status("todo", None), Some(Status::Todo));
    assert_eq!(map_status("IN_PROGRESS", None), Some(Status::InProgress));
    assert_eq!(map_status("in-review", None), Some(Status::InReview));
    for v in ["To Do", "open", "Backlog", "new"] {
        assert_eq!(map_status(v, None), Some(Status::Todo), "{v}");
    }
    for v in ["In Progress", "doing", "WIP", "started"] {
        assert_eq!(map_status(v, None), Some(Status::InProgress), "{v}");
    }
    for v in ["Review", "QA", "In Review"] {
        assert_eq!(map_status(v, None), Some(Status::InReview), "{v}");
    }
    for v in ["On hold", "waiting", "Blocked"] {
        assert_eq!(map_status(v, None), Some(Status::Blocked), "{v}");
    }
    for v in [
        "Done",
        "closed",
        "Complete",
        "completed",
        "Resolved",
        "shipped",
    ] {
        assert_eq!(map_status(v, None), Some(Status::Done), "{v}");
    }
}

#[test]
fn map_status_none_for_blank_or_unknown() {
    // mapStatus: returns null for blank or unknown values
    for v in ["", "  ", "Icebox"] {
        assert_eq!(map_status(v, None), None, "{v:?}");
    }
}

#[test]
fn map_status_user_map_wins() {
    // mapStatus: lets the user map win, case-insensitively
    assert_eq!(
        map_status("Icebox", Some(&map(&[("icebox", Status::Blocked)]))),
        Some(Status::Blocked)
    );
    assert_eq!(
        map_status("Done", Some(&map(&[("DONE", Status::InReview)]))),
        Some(Status::InReview)
    );
    assert_eq!(
        map_status(
            "Ready for QA",
            Some(&map(&[("ready_for_qa", Status::InReview)]))
        ),
        Some(Status::InReview)
    );
}

#[test]
fn map_priority_reads_synonyms() {
    // mapPriority: reads p0-p3 and the Jira / common synonyms
    for (v, p) in [
        ("P1", Priority::P1),
        ("Highest", Priority::P0),
        ("urgent", Priority::P0),
        ("critical", Priority::P0),
        ("High", Priority::P1),
        ("Medium", Priority::P2),
        ("Low", Priority::P3),
        ("Lowest", Priority::P3),
    ] {
        assert_eq!(map_priority(v, None), Some(p), "{v}");
    }
}

#[test]
fn map_priority_none_and_user_map() {
    // mapPriority: returns null for blank or unknown values; the user map wins
    assert_eq!(map_priority("", None), None);
    assert_eq!(map_priority("whenever", None), None);
    assert_eq!(
        map_priority("whenever", Some(&map(&[("Whenever", Priority::P3)]))),
        Some(Priority::P3)
    );
    assert_eq!(
        map_priority("High", Some(&map(&[("high", Priority::P0)]))),
        Some(Priority::P0)
    );
}

#[test]
fn parse_estimate_reads_sizes_minutes_durations() {
    // parseEstimate: reads sizes, minutes and durations
    assert_eq!(est("S"), Value(Estimate::Size(EstimateSize::S)));
    assert_eq!(est("xl"), Value(Estimate::Size(EstimateSize::Xl)));
    assert_eq!(est("45"), m(45));
    assert_eq!(est("30m"), m(30));
    assert_eq!(est("2h"), m(120));
    assert_eq!(est("1.5h"), m(90));
    assert_eq!(est("1d"), m(1440));
    assert_eq!(est("1h 30m"), m(90));
    assert_eq!(est("2 hrs"), m(120));
}

#[test]
fn parse_estimate_seconds() {
    // parseEstimate: reads seconds (Jira Original Estimate)
    assert_eq!(parse_estimate("7200", true), m(120));
    assert_eq!(parse_estimate("90", true), m(2));
}

#[test]
fn parse_estimate_blank_and_invalid() {
    // parseEstimate: returns null for blank and undefined for invalid or out-of-range values
    assert_eq!(est(""), Blank);
    assert_eq!(est("  "), Blank);
    for v in ["soon", "2x", "2h tomorrow", "0", "31d"] {
        assert_eq!(est(v), Invalid, "{v}");
    }
    assert_eq!(parse_estimate("10", true), Invalid);
}

#[test]
fn parse_bool_words() {
    // parseBool: reads true / false words and returns null otherwise
    for v in ["true", "TRUE", "yes", "Y", "1", "x", "X"] {
        assert_eq!(parse_bool(v), Some(true), "{v}");
    }
    for v in ["false", "no", "N", "0", "", "  "] {
        assert_eq!(parse_bool(v), Some(false), "{v:?}");
    }
    assert_eq!(parse_bool("maybe"), None);
}

#[test]
fn parse_date_only_and_timestamp() {
    // parseDateOnly / parseTimestamp: reads ISO dates and date-times, blank and invalid values
    let s = |v: &str| Value(v.to_string());
    assert_eq!(parse_date_only("2026-10-12"), s("2026-10-12"));
    assert_eq!(parse_date_only("2026-10-12T23:59:00.000Z"), s("2026-10-12"));
    assert_eq!(parse_date_only("  "), Blank);
    assert_eq!(parse_date_only("2026-02-31"), Invalid);
    assert_eq!(parse_date_only("soon"), Invalid);
    assert_eq!(parse_date_only("Oct 12, 2026"), s("2026-10-12"));
    assert_eq!(
        parse_timestamp("2026-10-12T10:00:00Z"),
        s("2026-10-12T10:00:00.000Z")
    );
    assert_eq!(parse_timestamp(""), Blank);
    assert_eq!(parse_timestamp("nope"), Invalid);
}

#[test]
fn parse_timestamp_offsets_and_date_only() {
    // Beyond the vitest cases: offset times convert to UTC, a bare date is UTC midnight.
    let s = |v: &str| Value(v.to_string());
    assert_eq!(
        parse_timestamp("2026-10-12T10:00:00+02:00"),
        s("2026-10-12T08:00:00.000Z")
    );
    assert_eq!(parse_timestamp("2026-10-12"), s("2026-10-12T00:00:00.000Z"));
    assert_eq!(
        parse_timestamp("2026-10-12T10:00:00.5Z"),
        s("2026-10-12T10:00:00.500Z")
    );
}
