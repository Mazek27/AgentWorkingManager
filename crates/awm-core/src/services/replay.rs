//! Port of `packages/server/src/services/replay.ts`: writes replayed from the plugin's hook outbox carry their
//! original time (CONTRACT "Original timestamp (hook outbox)"). The accept window (`REPLAY_MAX_AGE_MS`) lives with the
//! header parser in `awm_http::original_time`.

use chrono::DateTime;

fn millis(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// `isStaleReplay`: a replayed write (original time `at`) is older than `changed_at`. Always false for a live write
/// (`at` is `None`); an unparsable time compares false (JS `NaN`).
pub fn is_stale_replay(changed_at: &str, at: Option<&str>) -> bool {
    match (at.and_then(millis), millis(changed_at)) {
        (Some(a), Some(c)) => c > a,
        _ => false,
    }
}

/// `subtaskStamp`: the subtask's `updatedAt` after a write: `ts` for a live write; for a replayed one its original time,
/// but never earlier than the current value.
pub fn subtask_stamp(updated_at: &str, at: Option<&str>, ts: &str) -> String {
    match at {
        None => ts.to_string(),
        Some(a) if is_stale_replay(updated_at, Some(a)) => updated_at.to_string(),
        Some(a) => a.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: &str = "2026-01-01T00:00:00.000Z";
    const NEW: &str = "2026-01-02T00:00:00.000Z";

    #[test]
    fn stale_only_when_replayed_and_older() {
        assert!(!is_stale_replay(NEW, None));
        assert!(is_stale_replay(NEW, Some(OLD)));
        assert!(!is_stale_replay(OLD, Some(NEW)));
        assert!(!is_stale_replay("garbage", Some(OLD)));
    }

    #[test]
    fn stamp_never_moves_back() {
        assert_eq!(subtask_stamp(NEW, None, "now"), "now");
        assert_eq!(subtask_stamp(NEW, Some(OLD), "now"), NEW);
        assert_eq!(subtask_stamp(OLD, Some(NEW), "now"), NEW);
    }
}
