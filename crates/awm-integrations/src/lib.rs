//! Outbound integrations of the AWM server (webhooks, mail, push, GitHub, embeddings): ADR "Crates".

pub mod dispatcher;
pub mod github;
pub mod mail;
pub mod push;
pub mod send;
pub mod ssrf;
