//! Outbound integrations of the AWM server (webhooks, later mail, push, GitHub, embeddings): ADR "Crates".

pub mod dispatcher;
pub mod github;
pub mod push;
pub mod send;
pub mod ssrf;
