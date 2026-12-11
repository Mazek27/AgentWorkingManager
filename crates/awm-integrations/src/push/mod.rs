//! Web Push (`packages/server/src/push/`, CONTRACT "Web Push"): the VAPID key file shared with the Node server
//! ([`vapid`]) and the sender with its notification-router channel ([`sender`]).

pub mod sender;
pub mod vapid;
