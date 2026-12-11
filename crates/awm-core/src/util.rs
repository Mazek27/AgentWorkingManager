//! `packages/server/src/util.ts`: ids and timestamps.

use chrono::{DateTime, SecondsFormat, Utc};

/// ISO-8601 UTC with milliseconds and a `Z`, like JS `new Date().toISOString()`.
pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn now() -> String {
    iso(Utc::now())
}

/// A 12-character nanoid (default alphabet `A-Za-z0-9_-`).
pub fn new_id() -> String {
    nanoid::nanoid!(12)
}

/// Version of the server (the Node server reports `packages/server/package.json`; the workspace keeps them equal).
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn id_shape() {
        let id = new_id();
        assert_eq!(id.len(), 12);
        assert!(
            id.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        );
        assert_ne!(id, new_id());
    }

    #[test]
    fn timestamp_shape() {
        let t = now();
        assert_eq!(t.len(), 24, "{t}"); // 2026-12-11T16:00:00.000Z
        assert!(t.ends_with('Z') && t.as_bytes()[10] == b'T');
        assert_eq!(
            iso(DateTime::from_timestamp_millis(1_700_000_000_123).unwrap()),
            "2023-11-14T22:13:20.123Z"
        );
    }
}
