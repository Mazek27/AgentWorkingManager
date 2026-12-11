//! Agent credentials of a request (`http/agent-credentials.ts`, CONTRACT "Agent credentials"): the Bearer suffix, the
//! `x-awm-agent-secret` header and the compound `x-awm-agent-id`, put in request scope for the services.

use crate::actor::AGENT_HEADER;
use crate::client_ip::ClientInfo;
use crate::is_api_path;
use awm_core::services::agent_credentials::{
    AgentRequestContext, CredentialSource, PresentedAgentCredential, run_with_agent_request,
    split_agent_credential,
};
use awm_shared::model_b::AGENT_SECRET_HEADER;
use axum::extract::Request;
use axum::http::HeaderMap;
use axum::middleware::Next;
use axum::response::Response;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// `<token>.<agentId>.<secret>` of an `Authorization: Bearer` value, split from the right: the agent id is a nanoid (no
/// `.`), the secret 22 base64url characters; the token may contain `.` itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitBearer {
    pub token: String,
    pub agent_id: String,
    pub secret: String,
}

fn url_safe(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn split_bearer_agent_credential(value: &str) -> Option<SplitBearer> {
    let mut it = value.rsplitn(3, '.');
    let (secret, agent_id, token) = (it.next()?, it.next()?, it.next()?);
    let ok = !token.is_empty()
        && !token.contains('\n')
        && (1..=64).contains(&agent_id.len())
        && url_safe(agent_id)
        && secret.len() == 22
        && url_safe(secret);
    ok.then(|| SplitBearer {
        token: token.into(),
        agent_id: agent_id.into(),
        secret: secret.into(),
    })
}

/// Agent credential the auth guard found in a Bearer suffix (request extension).
#[derive(Debug, Clone)]
pub struct BearerAgentCredential {
    pub agent_id: String,
    pub secret: String,
}

/// Agent ids already verified for a request (`actor_from` may run more than once per request).
#[derive(Debug, Clone, Default)]
pub struct Verified(pub Arc<Mutex<HashSet<String>>>);

/// The credentials a request presents: `x-awm-agent-secret` (for whichever agent the request acts as), the compound
/// `x-awm-agent-id: <agentId>.<secret>`, and the Bearer suffix.
pub fn presented_from(
    headers: &HeaderMap,
    bearer: Option<&BearerAgentCredential>,
) -> Vec<PresentedAgentCredential> {
    let mut out = Vec::new();
    let text = |n: &str| {
        headers
            .get(n)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    if let Some(secret) = text(AGENT_SECRET_HEADER) {
        out.push(PresentedAgentCredential {
            agent_id: None,
            secret,
            source: CredentialSource::Header,
        });
    }
    if let Some(id) = text(AGENT_HEADER)
        && let Some((agent, secret)) = split_agent_credential(&id)
    {
        out.push(PresentedAgentCredential {
            agent_id: Some(agent.to_string()),
            secret: secret.to_string(),
            source: CredentialSource::AgentHeader,
        });
    }
    if let Some(b) = bearer {
        out.push(PresentedAgentCredential {
            agent_id: Some(b.agent_id.clone()),
            secret: b.secret.clone(),
            source: CredentialSource::Bearer,
        });
    }
    out
}

/// Runs the rest of an `/api/*` or `/mcp` request with its presented agent credentials and client IP in request scope,
/// so REST routes, the MCP tools and registration see them. Mounted after the auth guard (which splits the Bearer suffix).
pub async fn agent_credentials_middleware(mut req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if !(is_api_path(path) || path == "/mcp") {
        return next.run(req).await;
    }
    let bearer = req.extensions().get::<BearerAgentCredential>().cloned();
    let ip = req
        .extensions()
        .get::<ClientInfo>()
        .map(|c| c.ip.clone())
        .filter(|ip| ip != "unknown");
    let ctx = AgentRequestContext {
        credentials: presented_from(req.headers(), bearer.as_ref()),
        ip,
    };
    req.extensions_mut().insert(Verified::default());
    run_with_agent_request(ctx, next.run(req)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ported from agent-credentials.test.ts "splitBearerAgentCredential".
    #[test]
    fn splits_from_the_right() {
        let s = split_bearer_agent_credential("tok.en.agent1.abcdefghijklmnopqrstuv").unwrap();
        assert_eq!(
            (s.token.as_str(), s.agent_id.as_str(), s.secret.as_str()),
            ("tok.en", "agent1", "abcdefghijklmnopqrstuv")
        );
        assert_eq!(split_bearer_agent_credential("plain-token"), None);
        assert_eq!(split_bearer_agent_credential("a.b.short"), None);
        assert_eq!(
            split_bearer_agent_credential(".agent1.abcdefghijklmnopqrstuv"),
            None
        );
    }

    #[test]
    fn presented_credentials_from_headers() {
        let mut h = HeaderMap::new();
        h.insert(AGENT_SECRET_HEADER, " s1 ".parse().unwrap());
        h.insert(AGENT_HEADER, "ag.s2".parse().unwrap());
        let b = BearerAgentCredential {
            agent_id: "ag".into(),
            secret: "s3".into(),
        };
        let p = presented_from(&h, Some(&b));
        assert_eq!(p.len(), 3);
        assert_eq!((p[0].agent_id.clone(), p[0].secret.as_str()), (None, "s1"));
        assert_eq!(
            (p[1].agent_id.as_deref(), p[1].secret.as_str()),
            (Some("ag"), "s2")
        );
        assert_eq!(p[2].source, CredentialSource::Bearer);
    }
}
