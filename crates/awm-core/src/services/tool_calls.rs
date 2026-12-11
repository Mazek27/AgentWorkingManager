//! Port of `packages/server/src/services/tool-calls.ts`: live tool-call trace (CONTRACT "Tool-call trace"): an
//! in-memory ring of the last `TOOL_CALLS_PER_AGENT` finished tool calls per agent, fed by the plugin's PostToolUse
//! hook in batches. No table, no activity rows: the trace is a live view, lost on restart and per process. Only the
//! schema fields are kept (name, summary, ms, status, at), never arguments or results. Batches of a project with
//! `toolTrace` off are ignored. A removed agent's buffer is dropped. Calls that have started (PreToolUse) wait in
//! `running` until their end arrives with the same `toolUseId`.

use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::projects::ProjectsService;
use crate::errors::AwmError;
use awm_shared::model_b::{
    RunningToolCall, TOOL_CALLS_PER_AGENT, ToolCall, ToolCallInput, ToolCallStartInput,
    ToolCallsPostResult, ToolCallsResult,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::DateTime;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Buffers not written for this long are dropped on the next write (bounded memory without a sweeper).
const IDLE_DROP_MS: i64 = 60 * 60 * 1000;
/// A call with no end after this long no longer counts as running (an interrupted tool sends no Post event).
const RUNNING_MAX_MS: i64 = 60 * 60 * 1000;

#[derive(Default)]
struct Buffer {
    calls: Vec<ToolCall>,
    /// `toolUseId` -> running call (a Map in Node: insertion order only matters through the `at` sort).
    running: HashMap<String, RunningToolCall>,
    touched_at: i64,
}

#[derive(Default)]
struct State {
    buffers: HashMap<String, Buffer>,
    seq: u64,
}

/// Settings of the service (tests inject a clock).
#[derive(Clone, Default)]
pub struct ToolCallsConfig {
    pub clock: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

#[derive(Clone)]
pub struct ToolCallsService {
    ctx: ServiceContext,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    state: Arc<Mutex<State>>,
}

impl Service for ToolCallsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            clock: svc
                .config::<ToolCallsConfig>()
                .clock
                .clone()
                .unwrap_or_else(|| Arc::new(|| chrono::Utc::now().timestamp_millis())),
            state: Arc::default(),
        }
    }
}

fn parse_ms(t: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(t)
        .ok()
        .map(|t| t.timestamp_millis())
}

impl State {
    fn prune_idle(&mut self, now: i64) {
        self.buffers
            .retain(|_, b| now - b.touched_at <= IDLE_DROP_MS);
    }

    fn buffer_of(&mut self, agent_id: &str, now: i64) -> &mut Buffer {
        self.prune_idle(now);
        let buf = self.buffers.entry(agent_id.to_string()).or_default();
        buf.touched_at = now;
        buf
    }

    fn newest_first(&self, agent_id: &str) -> Vec<ToolCall> {
        self.buffers
            .get(agent_id)
            .map(|b| b.calls.iter().rev().cloned().collect())
            .unwrap_or_default()
    }

    /// Running calls, oldest first; none for a stale agent, and none past `RUNNING_MAX_MS`.
    fn running_of(&self, agent_id: &str, stale: bool, now: i64) -> Vec<RunningToolCall> {
        if stale {
            return Vec::new();
        }
        let mut r: Vec<RunningToolCall> = self
            .buffers
            .get(agent_id)
            .map(|b| {
                b.running
                    .values()
                    .filter(|r| parse_ms(&r.at).is_some_and(|t| now - t <= RUNNING_MAX_MS))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        r.sort_by(|a, b| a.at.cmp(&b.at));
        r
    }
}

impl ToolCallsService {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    async fn enabled_for(&self, project_id: &str) -> Result<bool, AwmError> {
        Ok(self.projects.must_get(project_id).await?.tool_trace == Some(true))
    }

    fn emit(&self, project_id: &str, agent_id: &str) {
        let mut e = ServerEvent::new(ServerEventType::AgentToolCalls, project_id);
        e.agent_id = Some(agent_id.to_string());
        self.ctx.emit(&e);
    }

    /// Appends a batch (oldest first) for the agent; 404 unknown agent. Off / removed agent: nothing kept.
    pub async fn add(
        &self,
        agent_id: &str,
        calls: &[ToolCallInput],
    ) -> Result<ToolCallsPostResult, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let enabled = self.enabled_for(&agent.project_id).await?;
        if !enabled || agent.removed_at.is_some() {
            self.lock().buffers.remove(agent_id);
            return Ok(ToolCallsPostResult {
                result: ToolCallsResult {
                    agent_id: agent_id.to_string(),
                    enabled,
                    calls: vec![],
                    running: vec![],
                },
                accepted: 0,
            });
        }
        let now = (self.clock)();
        let result = {
            let mut st = self.lock();
            for c in calls {
                st.seq += 1;
                let id = st.seq.to_string();
                let buf = st.buffer_of(agent_id, now);
                let tool_use_id = c.tool_use_id.clone();
                let started = tool_use_id.as_deref().and_then(|t| buf.running.remove(t));
                // Without a duration from the hook, the time since its start.
                let ms = c.ms.or_else(|| {
                    started.as_ref().map(|s| {
                        (parse_ms(&c.at).unwrap_or(0) - parse_ms(&s.at).unwrap_or(0)).max(0)
                    })
                });
                buf.calls.push(ToolCall {
                    id,
                    tool: c.tool.clone(),
                    summary: c.summary.clone(),
                    ms,
                    status: c.status,
                    at: c.at.clone(),
                    tool_use_id,
                });
            }
            let buf = st.buffer_of(agent_id, now);
            if buf.calls.len() > TOOL_CALLS_PER_AGENT {
                let extra = buf.calls.len() - TOOL_CALLS_PER_AGENT;
                buf.calls.drain(..extra);
            }
            ToolCallsResult {
                agent_id: agent_id.to_string(),
                enabled,
                calls: st.newest_first(agent_id),
                running: st.running_of(agent_id, agent.stale_at.is_some(), now),
            }
        };
        self.emit(&agent.project_id, agent_id);
        Ok(ToolCallsPostResult {
            result,
            accepted: calls.len() as i64,
        })
    }

    /// A call has started (PreToolUse). Off / removed agent: nothing kept. A start that arrives after its end (the
    /// hooks race) is ignored, so it never stays running. 404 unknown agent. Returns `(agentId, enabled)`.
    pub async fn start(
        &self,
        agent_id: &str,
        input: &ToolCallStartInput,
    ) -> Result<(String, bool), AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let enabled = self.enabled_for(&agent.project_id).await?;
        let out = (agent_id.to_string(), enabled);
        if !enabled || agent.removed_at.is_some() {
            self.lock().buffers.remove(agent_id);
            return Ok(out);
        }
        {
            let mut st = self.lock();
            let buf = st.buffer_of(agent_id, (self.clock)());
            if buf
                .calls
                .iter()
                .any(|c| c.tool_use_id.as_deref() == Some(input.tool_use_id.as_str()))
            {
                return Ok(out);
            }
            buf.running.insert(
                input.tool_use_id.clone(),
                RunningToolCall {
                    tool_use_id: input.tool_use_id.clone(),
                    tool: input.tool.clone(),
                    summary: input.summary.clone(),
                    at: input.at.clone(),
                },
            );
            if buf.running.len() > TOOL_CALLS_PER_AGENT {
                let oldest = buf
                    .running
                    .values()
                    .min_by(|a, b| a.at.cmp(&b.at))
                    .map(|r| r.tool_use_id.clone());
                if let Some(o) = oldest {
                    buf.running.remove(&o);
                }
            }
        }
        self.emit(&agent.project_id, agent_id);
        Ok(out)
    }

    /// The session stopped: no call of this agent is running any more (Stop hook). 404 unknown agent.
    pub async fn clear_running(&self, agent_id: &str) -> Result<(), AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        {
            let mut st = self.lock();
            match st.buffers.get_mut(agent_id) {
                Some(b) if !b.running.is_empty() => b.running.clear(),
                _ => return Ok(()),
            }
        }
        self.emit(&agent.project_id, agent_id);
        Ok(())
    }

    /// The agent's buffered calls, newest first; 404 unknown agent. Off / removed agent: empty (buffer dropped).
    pub async fn list(&self, agent_id: &str) -> Result<ToolCallsResult, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let enabled = self.enabled_for(&agent.project_id).await?;
        let mut st = self.lock();
        if !enabled || agent.removed_at.is_some() {
            st.buffers.remove(agent_id);
            return Ok(ToolCallsResult {
                agent_id: agent_id.to_string(),
                enabled,
                calls: vec![],
                running: vec![],
            });
        }
        Ok(ToolCallsResult {
            agent_id: agent_id.to_string(),
            enabled,
            calls: st.newest_first(agent_id),
            running: st.running_of(agent_id, agent.stale_at.is_some(), (self.clock)()),
        })
    }

    /// Drops an agent's buffer (agent cleanup).
    pub fn drop_agent(&self, agent_id: &str) {
        self.lock().buffers.remove(agent_id);
    }

    /// Number of agents with a buffer (tests).
    pub fn size(&self) -> usize {
        self.lock().buffers.len()
    }
}

#[cfg(test)]
mod tests;
