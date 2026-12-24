//! Services, domain errors, configuration and logging of the AWM server (replaces
//! `packages/server/src/{services,errors.ts,log.ts,util.ts,net.ts}` and the env reading of `server.ts` / `cli.ts`).

/// `assert_eq!` of stored JSON texts: byte for byte on SQLite, by value on PostgreSQL, where `jsonb` does not keep
/// the order of object keys (docs/plans/postgres-schema.md section 2).
#[cfg(test)]
macro_rules! assert_stored_eq {
    ($left:expr, $right:expr $(,)?) => {
        if crate::on_pg() {
            assert_eq!(
                crate::Stored::stored(&$left),
                crate::Stored::stored(&$right)
            );
        } else {
            assert_eq!($left, $right);
        }
    };
}
#[cfg(test)]
pub(crate) use assert_stored_eq;

pub mod auth;
pub mod config;
pub mod error_capture;
pub mod errors;
pub mod event_relay;
pub mod events;
pub mod leader;
pub mod log;
pub mod metrics;
pub mod net;
pub mod services;
pub mod util;
pub mod webhooks;

/// Agent protocol version the server speaks (`AWM_PROTOCOL_VERSION` of `@awm/shared`; `crates/awm-shared` takes over).
pub const PROTOCOL_VERSION: u32 = 60;

/// The crate tests run against PostgreSQL (`AWM_TEST_ON_PG=1`); a SQLite-only test returns early then.
#[cfg(test)]
pub(crate) fn on_pg() -> bool {
    std::env::var("AWM_TEST_ON_PG").as_deref() == Ok("1")
}

/// A stored JSON text (or a list of them) read as a value, so that key order does not count.
#[cfg(test)]
pub(crate) trait Stored {
    fn stored(&self) -> serde_json::Value;
}
#[cfg(test)]
mod stored {
    use super::Stored;
    use serde_json::Value;

    impl Stored for str {
        fn stored(&self) -> Value {
            serde_json::from_str(self).unwrap_or_else(|_| self.into())
        }
    }
    impl Stored for String {
        fn stored(&self) -> Value {
            self.as_str().stored()
        }
    }
    impl<T: Stored + ?Sized> Stored for &T {
        fn stored(&self) -> Value {
            (**self).stored()
        }
    }
    impl<T: Stored, const N: usize> Stored for [T; N] {
        fn stored(&self) -> Value {
            self.iter().map(Stored::stored).collect()
        }
    }
    impl<T: Stored> Stored for Vec<T> {
        fn stored(&self) -> Value {
            self.iter().map(Stored::stored).collect()
        }
    }
    impl<A: Stored, B: Stored> Stored for (A, B) {
        fn stored(&self) -> Value {
            [self.0.stored(), self.1.stored()].into_iter().collect()
        }
    }
}
