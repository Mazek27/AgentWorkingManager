//! Services, domain errors, configuration and logging of the AWM server (replaces
//! `packages/server/src/{services,errors.ts,log.ts,util.ts,net.ts}` and the env reading of `server.ts` / `cli.ts`).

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
pub const PROTOCOL_VERSION: u32 = 52;
