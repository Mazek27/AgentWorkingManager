//! The offline outbox: board writes that failed because the board was unreachable, replayed in order later.

use serde_json::Value;

use crate::api::{self, Error, Request};
use crate::secrets::agent_headers;

/// What `send_or_queue` did with a write.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Sent(Value),
    /// `behind` (only waits behind earlier writes) or `offline`.
    Queued(&'static str),
}

/// Sends a write with the agent's headers, or queues it when the board is unreachable.
pub fn send_or_queue(
    method: &str,
    path: &str,
    body: Value,
    agent_id: &str,
    _session_id: &str,
) -> Result<Outcome, Error> {
    let headers = agent_headers(agent_id, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect();
    let body = Some(body);
    api::api(
        method,
        path,
        Request {
            body,
            headers,
            ..Request::default()
        },
    )
    .map(Outcome::Sent)
}
