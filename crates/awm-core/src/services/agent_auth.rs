//! Port of `packages/server/src/services/agent-auth.ts`: verification of the acting agent's identity (CONTRACT "Agent
//! credentials"). `verify` compares the secrets the request presents (header, compound `x-awm-agent-id`, Bearer
//! suffix, plus `extra`, e.g. a compound MCP `agentId`) with the agent's stored hash: `ok`, `missing`, `mismatch` or
//! `legacy` (no secret issued yet). Mode `off` verifies nothing; `warn` and `on` count every outcome and log a non-`ok`
//! one (rate limited); `enforce` in mode `on` fails with Forbidden for a non-`ok` outcome. Unknown agents are not
//! verified (the callers keep their behaviour).

use super::agent_credentials::{
    PresentedAgentCredential, current_agent_request, presented_agent_credentials,
    presents_valid_secret,
};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::log::{Logger, logger};
use awm_shared::model_a::AgentAuthMode;
use awm_shared::model_b::AgentAuthOutcome;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Appended to every agent-auth 403 so the model knows the fix, not only the refusal.
pub const AGENT_AUTH_REMEDY: &str = "pass the agentCredential (<agentId>.<secret>) that register_agent returned as agentId. Without one, call register_agent with your own name, or, as a subagent, do not call AWM tools and report to your parent in your final message.";

/// At most one log line per agent + outcome in this window (a busy agent must not flood the log).
pub const AGENT_AUTH_LOG_WINDOW_MS: i64 = 10 * 60_000;

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct AgentAuthConfig {
    /// `AWM_AGENT_AUTH` (default `off` here; `awm serve` defaults to `warn`).
    pub mode: Option<AgentAuthMode>,
    /// Logger of the audit record (default the structured logger, subsystem `agent-auth`).
    pub log: Option<Logger>,
    /// Clock of the log rate limit in ms (default the system clock).
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

/// Where the acting agent acts: transport and route (`POST /api/tasks/x/claim`) or MCP tool name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Rest,
    Mcp,
}

#[derive(Debug, Clone)]
pub struct AgentAuthWhere {
    pub transport: Transport,
    pub route: String,
}

type Listener = Arc<dyn Fn(AgentAuthOutcome) + Send + Sync>;

#[derive(Clone)]
pub struct AgentAuthService {
    agents: Arc<AgentsService>,
    mode: AgentAuthMode,
    log: Logger,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    last_logged: Arc<Mutex<HashMap<String, i64>>>,
    listeners: Arc<Mutex<Vec<(u64, Listener)>>>,
    next_listener: Arc<Mutex<u64>>,
}

impl Service for AgentAuthService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<AgentAuthConfig>();
        Self {
            agents: svc.get::<AgentsService>(),
            mode: cfg.mode.unwrap_or(AgentAuthMode::Off),
            log: cfg.log.clone().unwrap_or_else(|| logger("agent-auth")),
            clock: cfg
                .now
                .clone()
                .unwrap_or_else(|| Arc::new(|| chrono::Utc::now().timestamp_millis())),
            last_logged: Arc::default(),
            listeners: Arc::default(),
            next_listener: Arc::default(),
        }
    }
}

fn outcome_str(o: AgentAuthOutcome) -> String {
    serde_json::to_value(o)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

impl AgentAuthService {
    pub fn mode(&self) -> AgentAuthMode {
        self.mode
    }

    fn audit(&self, agent_id: &str, name: &str, outcome: AgentAuthOutcome, wh: &AgentAuthWhere) {
        let kind = outcome_str(outcome);
        let key = format!("{agent_id}\u{0}{kind}");
        let t = (self.clock)();
        {
            let mut m = self.last_logged.lock().unwrap_or_else(|p| p.into_inner());
            if m.get(&key)
                .is_some_and(|last| t - last < AGENT_AUTH_LOG_WINDOW_MS)
            {
                return;
            }
            m.insert(key, t);
        }
        let ip = current_agent_request().and_then(|c| c.ip);
        let user = current_user();
        self.log.warn(
            &format!("agent credential {kind}"),
            json!({
                "agentId": agent_id,
                "agentName": name,
                "outcome": kind,
                "transport": if wh.transport == Transport::Rest { "rest" } else { "mcp" },
                "route": wh.route,
                "ip": ip.map_or(Value::Null, Value::String),
                "user": user.map_or(Value::Null, |u| Value::String(u.name)),
                "mode": serde_json::to_value(self.mode).unwrap_or(Value::Null),
            }),
        );
    }

    /// The outcome for `agent_id` (`None` in mode `off` and for an unknown agent); non-`ok` outcomes are logged.
    pub async fn verify(
        &self,
        agent_id: &str,
        wh: &AgentAuthWhere,
        extra: &[PresentedAgentCredential],
    ) -> Result<Option<AgentAuthOutcome>, AwmError> {
        if self.mode == AgentAuthMode::Off {
            return Ok(None);
        }
        let Some(agent) = self.agents.get(agent_id).await? else {
            return Ok(None);
        };
        let hash = self.agents.secret_hash_of(agent_id).await?;
        let candidates: Vec<PresentedAgentCredential> = extra
            .iter()
            .cloned()
            .chain(presented_agent_credentials())
            .filter(|c| c.agent_id.as_deref().is_none_or(|id| id == agent_id))
            .collect();
        let outcome = if hash.is_none() {
            AgentAuthOutcome::Legacy
        } else if candidates.is_empty() {
            AgentAuthOutcome::Missing
        } else if presents_valid_secret(&candidates, agent_id, hash.as_deref()) {
            AgentAuthOutcome::Ok
        } else {
            AgentAuthOutcome::Mismatch
        };
        let listeners: Vec<Listener> = self
            .listeners
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(_, l)| l.clone())
            .collect();
        for l in listeners {
            l(outcome);
        }
        if outcome != AgentAuthOutcome::Ok {
            self.audit(agent_id, &agent.name, outcome, wh);
        }
        Ok(Some(outcome))
    }

    /// `verify`, then in mode `on` a Forbidden (REST 403, MCP `isError`) for any outcome but `ok`.
    pub async fn enforce(
        &self,
        agent_id: &str,
        wh: &AgentAuthWhere,
        extra: &[PresentedAgentCredential],
    ) -> Result<Option<AgentAuthOutcome>, AwmError> {
        let outcome = self.verify(agent_id, wh, extra).await?;
        if self.mode == AgentAuthMode::On
            && let Some(o) = outcome
            && o != AgentAuthOutcome::Ok
        {
            return Err(AwmError::Forbidden(if o == AgentAuthOutcome::Mismatch {
                format!("Forbidden: invalid agent credential for {agent_id}: {AGENT_AUTH_REMEDY}")
            } else {
                format!("Forbidden: agent credential required for {agent_id}: {AGENT_AUTH_REMEDY}")
            }));
        }
        Ok(outcome)
    }

    /// Called with every outcome (`awm_agent_auth_total`); returns the unsubscribe function.
    pub fn on_outcome(
        &self,
        listener: impl Fn(AgentAuthOutcome) + Send + Sync + 'static,
    ) -> impl FnOnce() + Send + Sync + 'static {
        let id = {
            let mut n = self.next_listener.lock().unwrap_or_else(|p| p.into_inner());
            *n += 1;
            *n
        };
        self.listeners
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push((id, Arc::new(listener)));
        let listeners = self.listeners.clone();
        move || {
            listeners
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retain(|(i, _)| *i != id);
        }
    }
}

#[cfg(test)]
mod tests;
