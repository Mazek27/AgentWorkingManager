//! Agent attribution from REST (`http/actor.ts`, CONTRACT "Agent attribution from REST"): the `ActingAgent` extractor a
//! write handler takes to get the `Actor` of the request.

use crate::AppState;
use crate::agent_credentials::{BearerAgentCredential, Verified, presented_from};
use crate::errors::ApiError;
use crate::original_time::ORIGINAL_TIMESTAMP_HEADER;
use awm_core::services::agent_auth::{AgentAuthService, AgentAuthWhere, Transport};
use awm_core::services::agent_credentials::plain_agent_id;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use axum::extract::{FromRequestParts, Request};
use axum::http::request::Parts;
use axum::http::{Extensions, HeaderMap, header};
use std::sync::Arc;

pub const AGENT_HEADER: &str = "x-awm-agent-id";

/// The plain agent id of the `x-awm-agent-id` header, trimmed: a compound `<agentId>.<secret>` is reduced to the id (its
/// secret is picked up by the agent-credentials middleware). `None` when the header is absent or empty.
pub fn header_agent_id(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(AGENT_HEADER)?.to_str().ok()?.trim();
    (!raw.is_empty()).then(|| plain_agent_id(raw).to_string())
}

/// Verifies `agent_id` as the acting agent of this REST request: counts / logs the outcome and, with
/// `AWM_AGENT_AUTH=on`, answers 403 unless the request presents the agent's valid secret. Once per request and agent.
pub async fn verify_acting_agent(
    app: &AppState,
    parts: &Parts,
    agent_id: &str,
) -> Result<(), ApiError> {
    let verified = parts.extensions.get::<Verified>().cloned();
    if verified.as_ref().is_some_and(|v| {
        v.0.lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains(agent_id)
    }) {
        return Ok(());
    }
    let wh = AgentAuthWhere {
        transport: Transport::Rest,
        route: format!("{} {}", parts.method, parts.uri.path()),
    };
    app.services
        .get::<AgentAuthService>()
        .enforce(agent_id, &wh, &[])
        .await?;
    if let Some(v) = verified {
        v.0.lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(agent_id.to_string());
    }
    Ok(())
}

/// Whether the request names an agent, even an unknown one (`ActingAgent` turns that into the UI).
pub fn names_agent(headers: &HeaderMap) -> bool {
    headers
        .get(AGENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| !v.trim().is_empty())
}

/// `names_agent`, or any agent credential on the request (also the Bearer suffix, which carries no header).
fn is_agent_request(headers: &HeaderMap, extensions: &Extensions) -> bool {
    names_agent(headers)
        || !presented_from(headers, extensions.get::<BearerAgentCredential>()).is_empty()
}

/// The check for what only a human may do (CONTRACT "Human-only requests"): no agent identity, and the `Origin` every
/// browser sends with a write (`origin_guard` has already refused a foreign one). A forged `Origin` passes.
pub fn is_human_request(req: &Request) -> bool {
    !is_agent_request(req.headers(), req.extensions()) && req.headers().contains_key(header::ORIGIN)
}

/// The acting agent from the `x-awm-agent-id` header: unknown or missing ids give the UI (no agent id, but
/// `agent_request` when the request names an agent); a known agent is verified. A request that also carries `x-awm-original-timestamp` (valid or not) is a replayed hook write:
/// `replayed`, so task and subtask writes do not refresh the agent's liveness.
pub struct ActingAgent(pub Actor);

impl FromRequestParts<Arc<AppState>> for ActingAgent {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, app: &Arc<AppState>) -> Result<Self, ApiError> {
        let ui = Actor {
            agent_request: is_agent_request(&parts.headers, &parts.extensions),
            ..Actor::default()
        };
        let Some(id) = header_agent_id(&parts.headers) else {
            return Ok(Self(ui));
        };
        if app
            .services
            .get::<AgentsService>()
            .get(&id)
            .await?
            .is_none()
        {
            return Ok(Self(ui));
        }
        verify_acting_agent(app, parts, &id).await?;
        let replayed = parts.headers.contains_key(ORIGINAL_TIMESTAMP_HEADER);
        Ok(Self(Actor {
            agent_id: Some(id),
            replayed,
            ..Actor::default()
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_agent_credential_makes_an_agent_request() {
        let req = |name: &'static str, value: &str| {
            Request::builder()
                .header(name, value)
                .body(axum::body::Body::empty())
                .unwrap()
        };
        let is_agent_request = |r: &Request| is_agent_request(r.headers(), r.extensions());
        assert!(!is_agent_request(&req("x-other", "1")));
        assert!(!is_agent_request(&req(AGENT_HEADER, " ")));
        assert!(is_agent_request(&req(AGENT_HEADER, "unknown")));
        assert!(is_agent_request(&req("x-awm-agent-secret", "s")));
        let mut bearer = req("x-other", "1");
        bearer.extensions_mut().insert(BearerAgentCredential {
            agent_id: "a".into(),
            secret: "s".into(),
        });
        assert!(is_agent_request(&bearer));
    }

    #[test]
    fn compound_header_is_reduced_to_the_id() {
        let mut h = HeaderMap::new();
        assert_eq!(header_agent_id(&h), None);
        h.insert(
            AGENT_HEADER,
            " ag1.secretsecretsecretsecr ".parse().unwrap(),
        );
        assert_eq!(header_agent_id(&h).as_deref(), Some("ag1"));
        h.insert(AGENT_HEADER, "   ".parse().unwrap());
        assert_eq!(header_agent_id(&h), None);
    }
}
