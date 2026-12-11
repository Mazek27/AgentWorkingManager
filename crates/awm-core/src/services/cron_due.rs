//! Port of `packages/server/src/services/cron-due.ts`: the cron arithmetic shared by the due-row runners (recurring
//! tasks, project digest). Times are epoch milliseconds; cron and time zones go through `awm_shared::helpers::cron`.

use crate::errors::AwmError;
use crate::util::iso;
use awm_shared::helpers::cron::next_cron_run;
use chrono::DateTime;

/// Bound for the catch-up walk (a per-minute schedule after a long downtime); beyond it the last reached run dates the run.
pub const CATCH_UP_STEPS: usize = 20_000;

/// Epoch ms as the ISO string of JS `Date#toISOString`.
pub fn iso_ms(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

/// Epoch ms of a stored ISO timestamp (JS `Date.parse`); None when it does not parse.
pub fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// The next occurrence of `cron` after `from_ms` as ISO, or None when the expression never fires again. A bad
/// expression or time zone (the TS throws) is InvalidInput with the helper's message.
pub fn next_cron_run_iso(
    cron: &str,
    from_ms: i64,
    timezone: &str,
) -> Result<Option<String>, AwmError> {
    next_cron_run(cron, from_ms, timezone)
        .map(|n| n.map(iso_ms))
        .map_err(|e| AwmError::InvalidInput(e.to_string()))
}

/// The most recent occurrence at or before `at_ms`, starting from the stored `next_run_at` (which is itself due).
/// Shared by the due-row runners: they claim a due row inside a write transaction, do one catch-up run dated by this
/// value, advance `next_run_at` past `at_ms` and publish after commit. An unparsable `next_run_at` starts at `at_ms`.
pub fn latest_run_up_to(cron: &str, timezone: &str, next_run_at: &str, at_ms: i64) -> i64 {
    let mut latest = parse_ms(next_run_at).unwrap_or(at_ms);
    for _ in 0..CATCH_UP_STEPS {
        match next_cron_run(cron, latest, timezone) {
            Ok(Some(next)) if next <= at_ms => latest = next,
            _ => break,
        }
    }
    latest
}
