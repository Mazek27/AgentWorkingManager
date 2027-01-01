//! Port of `packages/server/src/services/agents.ts`: registration (idempotent, with the agent secret), heartbeat,
//! the stale sweep, agent cleanup (idle / task done), role, description, pause / stop control and the subagent parent.
//!
//! SQL lives in `awm_db::repo::agents`. What is not here, with the owner of the missing piece:
//! * The lists of `RegisterResult` that come from other services (claimable tasks, unread messages, recent handoffs,
//!   project notes / decisions short forms, templates, milestones, labels, app types, fields, users) are produced by
//!   a [`RegisterTail`] hook, set with [`AgentsService::set_register_tail`] by the service that owns them (tasks:
//!   `TasksService::install_register_tail` fills claimableTasks / otherOpenCount / recentHandoffs; messages, ...);
//!   without one they are empty. `live_agents` and `definition_of_done` are filled here.
//! * `nextReady` (claim_task's "held by" answer) is `TasksService::next_ready` (it needs the task lists).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agent_credentials::{
    agent_credential_of, generate_agent_secret, hash_agent_secret, plain_agent_id,
    presented_agent_credentials, presents_valid_secret,
};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::projects::{ProjectIdentityInput, ProjectsService};
use super::protocol::{protocol_notice, protocol_status};
use super::request_user::current_user;
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use crate::log::logger;
use crate::util::{iso, new_id, now};
use awm_db::repo::agents as repo;
use awm_db::rows::AgentsRow;
use awm_db::{BoxFut, Tx};
use awm_shared::model_a::{
    ActivityType, Agent, AgentCleanup, AgentControl, AgentRef, AgentRole, DEFAULT_AGENT_CLEANUP,
    DodItem, Project, ProjectNotesShort, ProtocolStatus, Status, TaskWithCounts,
};
use awm_shared::model_b::{
    AgentCredentialFields, AgentCredentialState, FieldBrief, HandoffBrief, RegisterAgentInput,
    RegisterAgentResult,
};
use awm_shared::model_c::ListAgentsQuery;
use awm_shared::model_d::{
    AGENT_LIVE_WINDOW_MS, AGENT_STALE_AFTER_MS, ServerEvent, ServerEventType,
};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// The error text when an agent writes to a task of another project (CONTRACT "Project scoping of agent writes").
pub fn agent_project_mismatch(project_name: &str) -> String {
    format!(
        "Agent belongs to another project: the task is in project \"{project_name}\"; call register_agent with project \"{project_name}\" and pass that agentId"
    )
}

pub const AGENT_EVENT_THROTTLE_MS: i64 = 10_000;
pub const DEFAULT_INBOX_BACKLOG_MINUTES: f64 = 60.0;
/// Default silence (`last_seen_at` age) after which a register call without proof rotates an agent's secret: 60 min.
/// Independent of the stale and removed marks, which live sessions get too (a parent waiting on a long subagent, the
/// idle cleanup, the cleanup after its last task is done), so those never cost a live session its secret.
pub const AGENT_SECRET_ROTATE_AFTER_MS: i64 = 60 * 60 * 1000;
/// How far `resolve_parent` walks up a parent chain looking for a cycle.
const PARENT_DEPTH_MAX: usize = 64;

/// `AWM_INBOX_BACKLOG_MINUTES` (`0` = no backlog; default 60). Invalid values warn and fall back to 60.
pub fn inbox_backlog_minutes(value: Option<&str>) -> f64 {
    let Some(v) = value.filter(|v| !v.trim().is_empty()) else {
        return DEFAULT_INBOX_BACKLOG_MINUTES;
    };
    match v.trim().parse::<f64>() {
        Ok(m) if m.is_finite() && m >= 0.0 => m,
        _ => {
            logger("agents").warn(
                &format!(
                    "ignoring AWM_INBOX_BACKLOG_MINUTES={v} (not a number >= 0); using {DEFAULT_INBOX_BACKLOG_MINUTES}"
                ),
                json!({}),
            );
            DEFAULT_INBOX_BACKLOG_MINUTES
        }
    }
}

/// Settings of the agents service (injected with `Services::with_config`; tests inject their own).
#[derive(Clone, Default)]
pub struct AgentsConfig {
    /// Stale threshold in ms (default `AGENT_STALE_AFTER_MS`), re-read on every use (runtime setting, CONTRACT
    /// "Server config"). `<= 0` disables time-based staleness: the sweep does nothing; agents already marked stay
    /// stale until their next call.
    pub stale_after_ms: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    /// Inbox backlog window in minutes (default 60): a brand-new agent sees only messages created within this window
    /// as unread. `0` = no backlog.
    pub inbox_backlog_minutes: Option<f64>,
    /// Silence in ms after which an existing agent re-registering without proof gets a new secret (default
    /// `AGENT_SECRET_ROTATE_AFTER_MS`); `<= 0` = never on silence alone.
    pub secret_rotate_after_ms: Option<i64>,
}

impl AgentsConfig {
    pub fn with_stale_after_ms(ms: i64) -> Self {
        Self {
            stale_after_ms: Some(Arc::new(move || ms)),
            ..Self::default()
        }
    }
}

/// Whether a live agent without proof may still get a new secret.
pub type CanRotate = Arc<dyn Fn(&Agent) -> bool + Send + Sync>;

/// `register`'s options.
#[derive(Clone, Default)]
pub struct RegisterOptions {
    /// Whether a live existing agent without proof may still get a new secret (default: only one silent for long);
    /// e.g. a worker slot whose process reported its exit.
    pub can_rotate: Option<CanRotate>,
}

/// The lists of a register result that other services own (see the module docs).
#[derive(Debug, Clone, Default)]
pub struct RegisterTail {
    /// Open tasks this agent may claim: its own first, then by priority, then position.
    pub claimable_tasks: Vec<TaskWithCounts>,
    /// Open tasks not in `claimable_tasks`.
    pub other_open_count: i64,
    pub unread_messages: i64,
    pub recent_handoffs: Vec<HandoffBrief>,
    pub project_notes: Option<ProjectNotesShort>,
    pub decisions: Option<awm_shared::model_b::ProjectDecisionsShort>,
    pub templates: Vec<String>,
    pub milestones: Vec<String>,
    pub labels: Vec<String>,
    pub app_types: Vec<String>,
    pub fields: Vec<FieldBrief>,
    pub users: Vec<String>,
}

/// Builds the [`RegisterTail`] of a registration (outside its transaction).
pub type RegisterTailHook =
    Arc<dyn Fn(Agent, Project) -> BoxFut<'static, Result<RegisterTail, AwmError>> + Send + Sync>;

/// What `register` returns (`RegisterResult` of Node).
#[derive(Debug, Clone)]
pub struct RegisterResult {
    pub agent: Agent,
    pub project: Project,
    pub tail: RegisterTail,
    /// Other live agents of the project (`AGENT_LIVE_WINDOW_MS`), newest-seen first.
    pub live_agents: Vec<AgentRef>,
    pub definition_of_done: Vec<DodItem>,
    /// The project's review gate, or true for a worker and its subagents (CONTRACT "Review gate").
    pub review_required: bool,
    pub protocol_version: i64,
    pub protocol_status: ProtocolStatus,
    /// What this registration did with the agent's secret (CONTRACT "Agent credentials").
    pub credential: AgentCredentialState,
    /// The new secret when `credential` is `issued` (returned once, never stored in clear), else `None`.
    pub secret: Option<String>,
}

/// Result of one stale sweep: the agents marked stale and their open tasks that became orphaned.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SweepResult {
    pub agent_ids: Vec<String>,
    pub task_ids: Vec<String>,
}

/// Result of one cleanup sweep (CONTRACT "Agent cleanup"): the agents removed for being idle.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CleanupSweepResult {
    pub agent_ids: Vec<String>,
}

/// Called by `sweep_stale` for each agent it just marked stale, inside the sweep's transaction (e.g. the workers
/// service abandons the agent's open runs: the lease, CONTRACT "Workers"). The second argument is the mark's ISO time.
pub type AgentStaleHook = Arc<
    dyn for<'a> Fn(&'a mut Tx<ServerEvent>, &'a Agent, &'a str) -> BoxFut<'a, Result<(), AwmError>>
        + Send
        + Sync,
>;

/// The pause / stop state of `agent` (CONTRACT "Agent pause and stop").
pub fn control_of(agent: &Agent) -> AgentControl {
    AgentControl {
        paused: agent.paused_at.is_some(),
        pause_reason: agent.pause_reason.clone(),
        paused_by: agent.paused_by.clone(),
        paused_at: agent.paused_at.clone(),
        stop_requested: agent.stop_requested_at.is_some(),
        stop_reason: agent.stop_reason.clone(),
        stop_requested_at: agent.stop_requested_at.clone(),
    }
}

fn parse_ms(iso_time: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso_time)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn iso_of_ms(ms: i64) -> String {
    iso(DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default())
}

/// `isAgentStale`: marked stale, or silent for longer than `stale_after_ms` (`<= 0` = no time-based staleness).
pub fn is_agent_stale(
    last_seen_at: &str,
    stale_at: Option<&str>,
    now_ms: i64,
    stale_after_ms: i64,
) -> bool {
    if stale_at.is_some_and(|s| !s.is_empty()) {
        return true;
    }
    if stale_after_ms <= 0 {
        return false;
    }
    parse_ms(last_seen_at).is_none_or(|t| now_ms - t > stale_after_ms)
}

/// `isTaskClaimableBy`: a ready todo / in_progress task (`CLAIMABLE_STATUSES`) that is unassigned, held by `agent_id` or
/// by a stale agent.
pub fn is_task_claimable_by(
    status: Status,
    is_ready: bool,
    assigned_agent_id: Option<&str>,
    assigned_agent: Option<&Agent>,
    agent_id: &str,
    now_ms: i64,
    stale_after_ms: i64,
) -> bool {
    if !matches!(status, Status::Todo | Status::InProgress) || !is_ready {
        return false;
    }
    match assigned_agent_id {
        None => true,
        Some(id) if id == agent_id => true,
        Some(_) => assigned_agent.is_none_or(|a| {
            is_agent_stale(
                &a.last_seen_at,
                a.stale_at.as_deref(),
                now_ms,
                stale_after_ms,
            )
        }),
    }
}

/// `agentCredentialOf` + the credential fields of a register result (CONTRACT "Agent credentials"): `credential`,
/// plus `agentSecret` and `agentCredential` only when this call issued a secret.
pub fn credential_fields(
    agent_id: &str,
    credential: AgentCredentialState,
    secret: Option<&str>,
) -> AgentCredentialFields {
    match secret {
        Some(s) => AgentCredentialFields {
            agent_secret: Some(s.to_string()),
            agent_credential: Some(agent_credential_of(agent_id, s)),
            credential: Some(credential),
        },
        None => AgentCredentialFields {
            agent_secret: None,
            agent_credential: None,
            credential: Some(credential),
        },
    }
}

/// The `register_agent` / `POST /api/agents/register` payload: `register` output plus the protocol notice
/// (`registerAgentResult` of `protocol.ts`).
pub fn register_agent_result(
    r: &RegisterResult,
    client_protocol: Option<i64>,
) -> RegisterAgentResult {
    let t = &r.tail;
    RegisterAgentResult {
        agent_id: r.agent.id.clone(),
        project_id: r.project.id.clone(),
        project_name: r.project.name.clone(),
        role: r.agent.role,
        parent_agent_id: r.agent.parent_agent_id.clone(),
        paused: r.agent.paused_at.is_some(),
        pause_reason: r.agent.pause_reason.clone(),
        stop_requested: r.agent.stop_requested_at.is_some(),
        stop_reason: r.agent.stop_reason.clone(),
        protocol_version: r.protocol_version,
        protocol_notice: protocol_notice(r.protocol_status, client_protocol),
        claimable_tasks: t.claimable_tasks.clone(),
        other_open_count: t.other_open_count,
        unread_messages: t.unread_messages,
        live_agents: r.live_agents.clone(),
        recent_handoffs: t.recent_handoffs.clone(),
        project_notes: t.project_notes.clone(),
        decisions: t.decisions.clone(),
        templates: t.templates.clone(),
        milestones: t.milestones.clone(),
        labels: t.labels.clone(),
        app_types: (!t.app_types.is_empty()).then(|| t.app_types.clone()),
        fields: (!t.fields.is_empty()).then(|| t.fields.clone()),
        definition_of_done: r.definition_of_done.clone(),
        review_required: r.review_required,
        require_criteria: r.project.require_criteria,
        tool_trace: r.project.tool_trace == Some(true),
        gates: r.project.gates.clone(),
        users: t.users.clone(),
        credentials: credential_fields(&r.agent.id, r.credential, r.secret.as_deref()),
    }
}

fn to_agent(r: AgentsRow) -> Agent {
    Agent {
        id: r.id,
        name: r.name,
        project_id: r.project_id,
        session_label: r.session_label,
        role: r
            .role
            .and_then(|s| serde_json::from_value(Value::String(s)).ok()),
        description: r.description,
        registered_at: r.registered_at,
        last_seen_at: r.last_seen_at,
        stale_at: r.stale_at,
        removed_at: r.removed_at,
        paused_at: r.paused_at,
        pause_reason: r.pause_reason,
        paused_by: r.paused_by,
        stop_requested_at: r.stop_requested_at,
        stop_reason: r.stop_reason,
        parent_agent_id: r.parent_agent_id,
    }
}

fn role_str(role: Option<AgentRole>) -> Option<String> {
    role.and_then(|r| {
        serde_json::to_value(r)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
    })
}

fn status_of(s: &str) -> Option<Status> {
    serde_json::from_value(Value::String(s.to_string())).ok()
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// A subagent name the AWM plugin builds: `<parent agent name>/sub-<8 chars of Claude Code's agent_id>`; returns the
/// parent's name.
fn subagent_parent_name(name: &str) -> Option<&str> {
    let (parent, sub) = name.rsplit_once("/sub-")?;
    let ok = sub.chars().count() == 8
        && sub
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    (ok && !parent.is_empty()).then_some(parent)
}

#[derive(Clone)]
pub struct AgentsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    projects: Arc<ProjectsService>,
    stale_after: Arc<dyn Fn() -> i64 + Send + Sync>,
    inbox_backlog_ms: i64,
    secret_rotate_after_ms: i64,
    last_emit_at: Arc<Mutex<HashMap<String, i64>>>,
    stale_hooks: Arc<Mutex<Vec<AgentStaleHook>>>,
    register_tail: Arc<Mutex<Option<RegisterTailHook>>>,
}

impl Service for AgentsService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<AgentsConfig>();
        let stale_after = cfg
            .stale_after_ms
            .clone()
            .unwrap_or_else(|| Arc::new(|| AGENT_STALE_AFTER_MS as i64));
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            projects: svc.get::<ProjectsService>(),
            stale_after,
            inbox_backlog_ms: (cfg
                .inbox_backlog_minutes
                .unwrap_or(DEFAULT_INBOX_BACKLOG_MINUTES)
                * 60_000.0) as i64,
            secret_rotate_after_ms: cfg
                .secret_rotate_after_ms
                .unwrap_or(AGENT_SECRET_ROTATE_AFTER_MS),
            last_emit_at: Arc::default(),
            stale_hooks: Arc::default(),
            register_tail: Arc::default(),
        }
    }
}

impl AgentsService {
    // --- reads

    pub async fn get(&self, id: &str) -> Result<Option<Agent>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::get(&mut c, id).await?.map(to_agent))
    }

    pub async fn must_get(&self, id: &str) -> Result<Agent, AwmError> {
        self.get(id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", id, None))
    }

    async fn get_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<Option<Agent>, AwmError> {
        Ok(repo::get(tx.conn(), id).await?.map(to_agent))
    }

    async fn must_get_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<Agent, AwmError> {
        Self::get_in(tx, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", id, None))
    }

    /// The stored sha256 hex of the agent's secret; `None` = none issued (legacy agent) or unknown agent.
    pub async fn secret_hash_of(&self, id: &str) -> Result<Option<String>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::secret_hash_of(&mut c, id).await?)
    }

    /// Newest-seen first. Removed agents (CONTRACT "Agent cleanup") only with `include_removed`.
    pub async fn list(
        &self,
        project_id: Option<&str>,
        include_removed: bool,
    ) -> Result<Vec<Agent>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::list(&mut c, project_id, include_removed)
            .await?
            .into_iter()
            .map(to_agent)
            .collect())
    }

    /// The list the REST query asks for; `includeRemoved` wins over `removedRelatives`.
    pub async fn list_query(
        &self,
        project_id: Option<&str>,
        q: &ListAgentsQuery,
    ) -> Result<Vec<Agent>, AwmError> {
        let include_removed = q.include_removed.unwrap_or(false);
        if !include_removed && q.removed_relatives.unwrap_or(false) {
            self.list_with_removed_relatives(project_id).await
        } else {
            self.list(project_id, include_removed).await
        }
    }

    /// [`Self::list`] plus the removed agents whose parent tree still has an agent that is not removed: all the agent
    /// tree needs for its roll-ups (CONTRACT "Agent cleanup").
    pub async fn list_with_removed_relatives(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<Agent>, AwmError> {
        let all = self.list(project_id, true).await?;
        let by_id: HashMap<&str, &Agent> = all.iter().map(|a| (a.id.as_str(), a)).collect();
        let roots: Vec<&str> = all
            .iter()
            .map(|mut a| {
                // The server refuses parent cycles; `seen` only ends the walk should one exist.
                let mut seen = HashSet::new();
                while let Some(&p) = a.parent_agent_id.as_deref().and_then(|p| by_id.get(p)) {
                    if !seen.insert(p.id.as_str()) {
                        break;
                    }
                    a = p;
                }
                a.id.as_str()
            })
            .collect();
        let kept: HashSet<&str> = all
            .iter()
            .zip(&roots)
            .filter(|(a, _)| a.removed_at.is_none())
            .map(|(_, root)| *root)
            .collect();
        let keep: Vec<bool> = roots.iter().map(|root| kept.contains(root)).collect();
        Ok(all
            .into_iter()
            .zip(keep)
            .filter_map(|(a, keep)| keep.then_some(a))
            .collect())
    }

    /// The configured stale threshold in ms (`<= 0` = time-based staleness off).
    pub fn stale_after_ms(&self) -> i64 {
        (self.stale_after)()
    }

    /// The configured secret rotation threshold in ms (`<= 0` = no rotation on silence).
    pub fn secret_rotate_after_ms(&self) -> i64 {
        self.secret_rotate_after_ms
    }

    /// `is_agent_stale` with the configured threshold: marked stale, or silent for longer than it.
    pub fn is_stale(&self, agent: &Agent, now_ms: i64) -> bool {
        is_agent_stale(
            &agent.last_seen_at,
            agent.stale_at.as_deref(),
            now_ms,
            self.stale_after_ms(),
        )
    }

    /// The pause / stop state of `agent` (heartbeat body, MCP `agentControl`).
    pub fn control_of(&self, agent: &Agent) -> AgentControl {
        control_of(agent)
    }

    /// Registers a hook `sweep_stale` runs for each agent it marks stale (same transaction; see [`AgentStaleHook`]).
    pub fn on_stale(&self, hook: AgentStaleHook) {
        self.stale_hooks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(hook);
    }

    /// Sets the producer of the lists of a register result that other services own (see the module docs).
    pub fn set_register_tail(&self, hook: RegisterTailHook) {
        *self.register_tail.lock().unwrap_or_else(|p| p.into_inner()) = Some(hook);
    }

    // --- helpers inside a transaction

    fn set_last_emit(&self, agent_id: &str) {
        self.last_emit_at
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(agent_id.to_string(), now_ms());
    }

    fn agent_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
        tx.emit(ServerEvent::new(ServerEventType::AgentChanged, project_id));
    }

    /// Whether `agent.changed` of a heartbeat is due (at most once per `AGENT_EVENT_THROTTLE_MS` per agent); a due
    /// one counts as emitted.
    fn take_emit_due(&self, agent_id: &str) -> bool {
        let t = now_ms();
        let mut m = self.last_emit_at.lock().unwrap_or_else(|p| p.into_inner());
        let last = m.get(agent_id).copied();
        let due = last.is_none_or(|l| t - l >= AGENT_EVENT_THROTTLE_MS);
        if due {
            m.insert(agent_id.to_string(), t);
        }
        due
    }

    /// Queues `agent.changed` when [`Self::take_emit_due`].
    fn emit_throttled(&self, tx: &mut Tx<ServerEvent>, agent: &Agent) {
        if self.take_emit_due(&agent.id) {
            Self::agent_changed(tx, &agent.project_id);
        }
    }

    /// Queues `task.changed` (with the task's status) for each open task of the agent (their `orphaned` flag flipped).
    async fn emit_open_tasks(tx: &mut Tx<ServerEvent>, agent: &Agent) -> Result<(), AwmError> {
        for (id, status) in repo::open_tasks(tx.conn(), &agent.id).await? {
            emit_task_changed(tx, &agent.project_id, &id, status_of(&status), None).await?;
        }
        Ok(())
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        agent_id: Option<&str>,
        kind: ActivityType,
        pl: Value,
    ) -> Result<(), AwmError> {
        self.record_with(
            tx,
            project_id,
            None,
            agent_id,
            kind,
            pl,
            RecordActivityOptions::default(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn record_with(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: Option<&str>,
        agent_id: Option<&str>,
        kind: ActivityType,
        pl: Value,
        opts: RecordActivityOptions,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(project_id, kind, payload(pl));
        input.agent_id = agent_id.map(str::to_string);
        input.task_id = task_id.map(str::to_string);
        self.activity.record(tx, input, opts).await?;
        Ok(())
    }

    /// Records `agent.restored {name, removedSince}` for `agent` (just un-removed; `removed_since` = the old mark).
    async fn record_restored(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent: &Agent,
        removed_since: &str,
    ) -> Result<(), AwmError> {
        self.record(
            tx,
            &agent.project_id,
            Some(&agent.id),
            ActivityType::AgentRestored,
            json!({"name": agent.name, "removedSince": removed_since}),
        )
        .await
    }

    /// Restores a removed agent that holds open work (at least one open task; CONTRACT "Agent cleanup"): clears
    /// `removed_at`, records `agent.restored` and emits `agent.changed`. Call it inside the mutation that gave the
    /// agent a task (claim, create with an agent, assignment, reopening from done). No-op (false) for an unknown or
    /// listed agent, or one without open tasks.
    pub async fn restore_if_working(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
    ) -> Result<bool, AwmError> {
        let Some(cur) = Self::get_in(tx, agent_id).await? else {
            return Ok(false);
        };
        let Some(removed_since) = cur.removed_at.clone() else {
            return Ok(false);
        };
        if repo::open_tasks(tx.conn(), agent_id).await?.is_empty() {
            return Ok(false);
        }
        let agent = to_agent(repo::clear_removed(tx.conn(), agent_id).await?);
        self.record_restored(tx, &agent, &removed_since).await?;
        self.set_last_emit(&agent.id);
        Self::agent_changed(tx, &agent.project_id);
        Ok(true)
    }

    /// Slow path of touch, for an agent that is marked stale or removed (or unknown): clears `stale_at`, records
    /// `agent.resumed` and emits `agent.changed` + `task.changed` for its open tasks when it was stale; restores it
    /// when it was removed and holds open work. A removed agent without open tasks only gets its `last_seen_at`
    /// bumped (throttled `agent.changed`). `None` for unknown ids.
    async fn resume_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
    ) -> Result<Option<Agent>, AwmError> {
        let Some(cur) = Self::get_in(tx, agent_id).await? else {
            return Ok(None);
        };
        let Some(row) = repo::resume(tx.conn(), agent_id, &now()).await? else {
            return Ok(None);
        };
        let mut agent = to_agent(row);
        if let Some(stale_since) = &cur.stale_at {
            self.record(
                tx,
                &agent.project_id,
                Some(&agent.id),
                ActivityType::AgentResumed,
                json!({"name": agent.name, "staleSince": stale_since}),
            )
            .await?;
            Self::emit_open_tasks(tx, &agent).await?;
            self.set_last_emit(&agent.id);
            Self::agent_changed(tx, &agent.project_id);
        }
        if self.restore_if_working(tx, agent_id).await? {
            agent = Self::must_get_in(tx, agent_id).await?;
        } else if cur.stale_at.is_none() {
            self.emit_throttled(tx, &agent);
        }
        Ok(Some(agent))
    }

    /// `touch` inside the caller's transaction.
    pub async fn touch_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
    ) -> Result<Option<Agent>, AwmError> {
        if let Some(row) = repo::touch_live(tx.conn(), agent_id, &now()).await? {
            let agent = to_agent(row);
            self.emit_throttled(tx, &agent);
            return Ok(Some(agent));
        }
        self.resume_in(tx, agent_id).await
    }

    /// Bumps `last_seen_at` (the agent's heartbeat; every agent call, the heartbeat route included). Emits
    /// `agent.changed` at most once per `AGENT_EVENT_THROTTLE_MS` per agent. A stale agent is resumed, and a removed
    /// one is restored only while it holds open work (not throttled). `None` (no error) for unknown ids so a stale
    /// actor never fails a mutation. The heartbeat of a live agent does not wait for the write lock
    /// (CONTRACT "Database selection and writers"); every other case runs [`Self::touch_in`] under it.
    pub async fn touch(&self, agent_id: &str) -> Result<Option<Agent>, AwmError> {
        if let Some(row) = repo::touch_live_unlocked(self.ctx.db.pool(), agent_id, &now()).await? {
            let agent = to_agent(row);
            if self.take_emit_due(&agent.id) {
                self.ctx.emit(&ServerEvent::new(
                    ServerEventType::AgentChanged,
                    &agent.project_id,
                ));
            }
            return Ok(Some(agent));
        }
        let (this, id) = (self.clone(), agent_id.to_string());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.touch_in(tx, &id).await }))
            .await
    }

    /// `POST /api/agents/:id/heartbeat`: touch, but NotFound for an unknown agent.
    pub async fn heartbeat(&self, agent_id: &str) -> Result<Agent, AwmError> {
        self.touch(agent_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", agent_id, None))
    }

    // --- registration and credentials

    /// The parent to store on registration (CONTRACT "Agent parent"): the given `parent_agent_id` (a plain id or a
    /// credential), which must be another agent of the project and not one of `self_id`'s descendants (InvalidInput
    /// otherwise); without one, the agent named like the `<parent name>/sub-<8 chars>` prefix of `name`, when it
    /// exists (older plugins).
    async fn resolve_parent(
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        self_id: Option<&str>,
        name: &str,
        given: Option<&str>,
    ) -> Result<Option<String>, AwmError> {
        let Some(given) = given else {
            let Some(parent_name) = subagent_parent_name(name) else {
                return Ok(None);
            };
            let parent = repo::find_by_name(tx.conn(), project_id, parent_name).await?;
            return Ok(parent
                .map(|p| p.id)
                .filter(|id| Some(id.as_str()) != self_id));
        };
        let parent_id = plain_agent_id(given).to_string();
        let parent = Self::get_in(tx, &parent_id)
            .await?
            .filter(|p| p.project_id == project_id)
            .ok_or_else(|| {
                AwmError::InvalidInput(format!(
                    "parentAgentId {parent_id} is not an agent of this project"
                ))
            })?;
        // Walks up from the parent: reaching the agent itself would close a cycle (bounded against corrupt chains).
        let mut cur = Some(parent.clone());
        for _ in 0..PARENT_DEPTH_MAX {
            let Some(c) = cur else { break };
            if Some(c.id.as_str()) == self_id {
                return Err(AwmError::InvalidInput(
                    "parentAgentId would make the agent its own ancestor".into(),
                ));
            }
            cur = match &c.parent_agent_id {
                Some(p) => Self::get_in(tx, p).await?,
                None => None,
            };
        }
        Ok(Some(parent.id))
    }

    /// Issues a new secret for the agent (the old one stops working); returns it in clear, once.
    async fn issue_secret(tx: &mut Tx<ServerEvent>, id: &str) -> Result<String, AwmError> {
        let secret = generate_agent_secret();
        repo::set_secret_hash(tx.conn(), id, &hash_agent_secret(&secret)).await?;
        Ok(secret)
    }

    /// `POST /api/agents/:id/secret` (CONTRACT "Agent credentials"): issues a new secret for the agent (recovery); the
    /// old one stops working. Returns it in clear, once. NotFound for an unknown agent.
    pub async fn rotate_secret(&self, agent_id: &str) -> Result<String, AwmError> {
        let id = agent_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_get_in(tx, &id).await?;
                    Self::issue_secret(tx, &id).await
                })
            })
            .await
    }

    /// Registers or refreshes the agent (idempotent per name + project). Credentials (CONTRACT "Agent credentials"): a
    /// new agent, or one without a secret (legacy), gets one (`issued`); an existing agent whose valid secret the
    /// request presents keeps it (`kept`); without proof an agent silent for longer than `secret_rotate_after_ms` (or
    /// one `can_rotate` allows) gets a new one, the old one stops working (`issued`); otherwise it keeps its secret
    /// and none is returned (`withheld`), also when it is marked stale or removed (a live session waiting on a
    /// subagent).
    pub async fn register(
        &self,
        input: RegisterAgentInput,
        opts: RegisterOptions,
    ) -> Result<RegisterResult, AwmError> {
        let status = protocol_status(input.protocol_version);
        let (this, inp) = (self.clone(), input.clone());
        let (agent, project, credential, secret) = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.register_in(tx, inp, opts, status).await }))
            .await?;
        self.set_last_emit(&agent.id);
        let since = iso_of_ms(now_ms() - AGENT_LIVE_WINDOW_MS as i64);
        let (live_agents, review_required) = {
            let mut c = self.ctx.db.pool().acquire().await?;
            let review = project.review_required
                || awm_db::repo::workers::is_worker_agent(&mut c, &agent.id).await?;
            let live = repo::live_agents(&mut c, &project.id, &agent.id, &since)
                .await?
                .into_iter()
                .map(|(id, name)| AgentRef { id, name })
                .collect();
            (live, review)
        };
        let hook = self
            .register_tail
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let tail = match hook {
            Some(h) => h(agent.clone(), project.clone()).await?,
            None => RegisterTail::default(),
        };
        Ok(RegisterResult {
            definition_of_done: project.definition_of_done.clone(),
            agent,
            project,
            tail,
            live_agents,
            review_required,
            protocol_version: i64::from(crate::PROTOCOL_VERSION),
            protocol_status: status,
            credential,
            secret,
        })
    }

    async fn register_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: RegisterAgentInput,
        opts: RegisterOptions,
        status: ProtocolStatus,
    ) -> Result<(Agent, Project, AgentCredentialState, Option<String>), AwmError> {
        let project = self
            .projects
            .resolve_project_in(
                tx,
                ProjectIdentityInput {
                    name: input.project.clone(),
                    root_path: input.root_path.clone().filter(|r| !r.is_empty()),
                    repo_url: input.repo_url.clone(),
                },
            )
            .await?;
        let ts = now();
        let existing = repo::find_by_name(tx.conn(), &project.id, &input.name)
            .await?
            .map(to_agent);
        // Decided before the row is refreshed (that clears stale_at / removed_at).
        let mut credential = AgentCredentialState::Issued;
        #[allow(clippy::collapsible_if)]
        // let-chains cannot hold the awaited call and the branch below
        if let Some(ex) = &existing {
            if let Some(hash) = repo::secret_hash_of(tx.conn(), &ex.id).await? {
                if presents_valid_secret(&presented_agent_credentials(), &ex.id, Some(&hash)) {
                    credential = AgentCredentialState::Kept;
                } else {
                    let silent = self.secret_rotate_after_ms > 0
                        && parse_ms(&ex.last_seen_at)
                            .is_none_or(|t| now_ms() - t > self.secret_rotate_after_ms);
                    let rotatable = silent || opts.can_rotate.as_ref().is_some_and(|f| f(ex));
                    credential = if rotatable {
                        AgentCredentialState::Issued
                    } else {
                        AgentCredentialState::Withheld
                    };
                }
            }
        }
        // Set while none is stored (an idempotent re-registration never moves an agent to another parent).
        let parent_agent_id = match existing.as_ref().and_then(|e| e.parent_agent_id.clone()) {
            Some(p) => Some(p),
            None => {
                Self::resolve_parent(
                    tx,
                    &project.id,
                    existing.as_ref().map(|e| e.id.as_str()),
                    &input.name,
                    input.parent_agent_id.as_deref(),
                )
                .await?
            }
        };
        let agent = match &existing {
            Some(ex) => {
                // absent = keep, null = clear (CONTRACT "Agent roles")
                let role = match input.role {
                    None => ex.role,
                    Some(r) => r,
                };
                // A pause and a pending stop request both survive re-registering (CONTRACT "Agent pause and stop").
                let session_label = input
                    .session_label
                    .as_deref()
                    .or(ex.session_label.as_deref());
                to_agent(
                    repo::update_registration(
                        tx.conn(),
                        &ex.id,
                        parent_agent_id.as_deref(),
                        &ts,
                        session_label,
                        role_str(role).as_deref(),
                    )
                    .await?,
                )
            }
            None => {
                let id = new_id();
                let row = AgentsRow {
                    id: id.clone(),
                    name: input.name.clone(),
                    project_id: project.id.clone(),
                    session_label: input.session_label.clone(),
                    registered_at: ts.clone(),
                    last_seen_at: ts.clone(),
                    stale_at: None,
                    removed_at: None,
                    role: role_str(input.role.flatten()),
                    paused_at: None,
                    pause_reason: None,
                    paused_by: None,
                    stop_requested_at: None,
                    stop_reason: None,
                    secret_hash: None,
                    parent_agent_id: parent_agent_id.clone(),
                    description: None,
                };
                repo::insert(tx.conn(), &row).await?;
                // A brand-new agent starts with a read cursor: only the last `inboxBacklogMinutes` of messages are unread.
                awm_db::repo::message_queries::seed_read_cursor(
                    tx.conn(),
                    &id,
                    &project.id,
                    &iso_of_ms(now_ms() - self.inbox_backlog_ms),
                )
                .await?;
                Self::must_get_in(tx, &id).await?
            }
        };
        let mut pl = Map::new();
        pl.insert("name".into(), json!(agent.name));
        pl.insert("clientProtocol".into(), json!(input.protocol_version));
        pl.insert("protocolStatus".into(), json!(status));
        if let Some(role) = role_str(agent.role) {
            pl.insert("role".into(), json!(role));
        }
        pl.insert("parentAgentId".into(), json!(agent.parent_agent_id));
        self.record_with(
            tx,
            &project.id,
            None,
            Some(&agent.id),
            ActivityType::AgentRegistered,
            Value::Object(pl),
            RecordActivityOptions {
                is_new: Some(existing.is_none()),
                ..RecordActivityOptions::default()
            },
        )
        .await?;
        // Registering always restores a removed agent (with or without open work).
        if let Some(removed) = existing.as_ref().and_then(|e| e.removed_at.as_deref()) {
            self.record_restored(tx, &agent, removed).await?;
        }
        Self::agent_changed(tx, &project.id);
        // Re-registering un-marks a stale agent: its open tasks are no longer orphaned.
        if existing.as_ref().is_some_and(|e| e.stale_at.is_some()) {
            Self::emit_open_tasks(tx, &agent).await?;
        }
        let secret = if credential == AgentCredentialState::Issued {
            Some(Self::issue_secret(tx, &agent.id).await?)
        } else {
            None
        };
        Ok((agent, project, credential, secret))
    }

    // --- role, description, project and control checks

    /// `PATCH /api/agents/:id` (CONTRACT "Agent roles"): sets or clears (`None`) the agent's role. A change records
    /// `agent.role_changed {agentId, name, from, to}` (attributed to `actor_agent_id`, else the human) and emits
    /// `agent.changed`; the same role is a no-op (no write, no event). Does not touch `last_seen_at`.
    pub async fn update_role(
        &self,
        agent_id: &str,
        role: Option<AgentRole>,
        actor_agent_id: Option<&str>,
    ) -> Result<Agent, AwmError> {
        let (this, id, actor) = (
            self.clone(),
            agent_id.to_string(),
            actor_agent_id.map(str::to_string),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if cur.role == role {
                        return Ok(cur);
                    }
                    let agent = to_agent(
                        repo::set_role(tx.conn(), &id, role_str(role).as_deref()).await?,
                    );
                    this.record(
                        tx,
                        &agent.project_id,
                        actor.as_deref(),
                        ActivityType::AgentRoleChanged,
                        json!({"agentId": agent.id, "name": agent.name, "from": role_str(cur.role), "to": role_str(role)}),
                    )
                    .await?;
                    this.set_last_emit(&agent.id);
                    Self::agent_changed(tx, &agent.project_id);
                    Ok(agent)
                })
            })
            .await
    }

    /// `set_agent_description` / `PATCH /api/agents/:id` (CONTRACT "Agent description"): sets or clears (`None`) what
    /// the agent says it is doing. A change records `agent.description_changed {agentId, name, to}` and emits
    /// `agent.changed`; the same text is a no-op. NotFound for an unknown agent.
    pub async fn update_description(
        &self,
        agent_id: &str,
        description: Option<&str>,
        actor_agent_id: Option<&str>,
    ) -> Result<Agent, AwmError> {
        let (this, id, desc, actor) = (
            self.clone(),
            agent_id.to_string(),
            description.map(str::to_string),
            actor_agent_id.map(str::to_string),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if cur.description == desc {
                        return Ok(cur);
                    }
                    let agent =
                        to_agent(repo::set_description(tx.conn(), &id, desc.as_deref()).await?);
                    this.record(
                        tx,
                        &agent.project_id,
                        actor.as_deref(),
                        ActivityType::AgentDescriptionChanged,
                        json!({"agentId": agent.id, "name": agent.name, "to": desc}),
                    )
                    .await?;
                    this.set_last_emit(&agent.id);
                    Self::agent_changed(tx, &agent.project_id);
                    Ok(agent)
                })
            })
            .await
    }

    /// Throws Conflict when the agent belongs to a project other than `project_id` (CONTRACT "Project scoping of
    /// agent writes"): claim_task and every task write over MCP refuse an agent of another project with this text.
    /// NotFound for an unknown agent.
    pub async fn assert_in_project(
        &self,
        agent_id: &str,
        project_id: &str,
    ) -> Result<(), AwmError> {
        let agent = self.must_get(agent_id).await?;
        if agent.project_id == project_id {
            return Ok(());
        }
        let name = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::project_name(&mut c, project_id).await?
        };
        Err(AwmError::Conflict(agent_project_mismatch(
            name.as_deref().unwrap_or(project_id),
        )))
    }

    /// Throws Conflict when the agent is paused or has a stop request (CONTRACT "Agent pause and stop"): claiming
    /// and assigning work to it are refused. NotFound for an unknown agent. Returns the agent.
    pub async fn assert_agent_active(&self, agent_id: &str) -> Result<Agent, AwmError> {
        let agent = self.must_get(agent_id).await?;
        if agent.stop_requested_at.is_some() {
            return Err(AwmError::Conflict(format!(
                "Agent {} has a stop request{}; hand your task back with release_task and close this turn",
                agent.name,
                agent
                    .stop_reason
                    .as_deref()
                    .filter(|r| !r.is_empty())
                    .map_or_else(String::new, |r| format!(": {r}"))
            )));
        }
        if agent.paused_at.is_some() {
            return Err(AwmError::Conflict(format!(
                "Agent {} is paused{}{}; wait until a human resumes it",
                agent.name,
                agent
                    .paused_by
                    .as_deref()
                    .filter(|r| !r.is_empty())
                    .map_or_else(String::new, |b| format!(" by {b}")),
                agent
                    .pause_reason
                    .as_deref()
                    .filter(|r| !r.is_empty())
                    .map_or_else(String::new, |r| format!(": {r}"))
            )));
        }
        Ok(agent)
    }

    // --- pause / stop

    /// Pause / stop are human decisions (CONTRACT "Agent pause and stop"): an agent actor gets a Conflict.
    fn assert_human(actor: &Actor) -> Result<(), AwmError> {
        if actor.is_agent() {
            return Err(AwmError::Conflict(
                "Only a human can pause or stop an agent".into(),
            ));
        }
        Ok(())
    }

    /// After a pause / stop change: `agent.changed` plus `task.changed` for its open tasks (the task aside shows it).
    async fn emit_control_change(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent: &Agent,
    ) -> Result<(), AwmError> {
        self.set_last_emit(&agent.id);
        Self::agent_changed(tx, &agent.project_id);
        Self::emit_open_tasks(tx, agent).await
    }

    /// `PATCH /api/agents/:id {paused}` (CONTRACT "Agent pause and stop"), human only: pauses (`paused_at`,
    /// `pause_reason`, `paused_by` = the request's user name) or resumes the agent. Records `agent.paused
    /// {agentId, name, reason}` / `agent.unpaused {agentId, name, pausedSince}` (attributed to the human) and emits
    /// `agent.changed` (+ `task.changed` for its open tasks). The same state is a no-op (a new reason on a paused
    /// agent is not a change). Does not touch `last_seen_at`.
    pub async fn set_paused(
        &self,
        agent_id: &str,
        paused: bool,
        reason: Option<&str>,
        actor: &Actor,
    ) -> Result<Agent, AwmError> {
        Self::assert_human(actor)?;
        let (this, id, reason) = (
            self.clone(),
            agent_id.to_string(),
            reason
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty()),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if paused == cur.paused_at.is_some() {
                        return Ok(cur);
                    }
                    let ts = now();
                    let by = current_user().map(|u| u.name);
                    let agent = to_agent(
                        repo::set_pause(
                            tx.conn(),
                            &id,
                            paused.then_some((ts.as_str(), reason.as_deref(), by.as_deref())),
                        )
                        .await?,
                    );
                    let (kind, pl) = if paused {
                        (
                            ActivityType::AgentPaused,
                            json!({"agentId": agent.id, "name": agent.name, "reason": agent.pause_reason}),
                        )
                    } else {
                        (
                            ActivityType::AgentUnpaused,
                            json!({"agentId": agent.id, "name": agent.name, "pausedSince": cur.paused_at}),
                        )
                    };
                    this.record(tx, &agent.project_id, None, kind, pl).await?;
                    this.emit_control_change(tx, &agent).await?;
                    Ok(agent)
                })
            })
            .await
    }

    /// `POST /api/agents/:id/stop` (CONTRACT "Agent pause and stop"), human only: asks the agent to release its task
    /// and end its turn (`stop_requested_at`, `stop_reason`). Records `agent.stop_requested {agentId, name, reason}`
    /// and emits like `set_paused`. Idempotent: a pending request keeps its first time and reason.
    pub async fn request_stop(
        &self,
        agent_id: &str,
        reason: Option<&str>,
        actor: &Actor,
    ) -> Result<Agent, AwmError> {
        Self::assert_human(actor)?;
        let (this, id, reason) = (
            self.clone(),
            agent_id.to_string(),
            reason
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty()),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if cur.stop_requested_at.is_some() {
                        return Ok(cur);
                    }
                    let ts = now();
                    let agent = to_agent(
                        repo::set_stop(tx.conn(), &id, Some((ts.as_str(), reason.as_deref())))
                            .await?,
                    );
                    this.record(
                        tx,
                        &agent.project_id,
                        None,
                        ActivityType::AgentStopRequested,
                        json!({"agentId": agent.id, "name": agent.name, "reason": agent.stop_reason}),
                    )
                    .await?;
                    this.emit_control_change(tx, &agent).await?;
                    Ok(agent)
                })
            })
            .await
    }

    /// `DELETE /api/agents/:id/stop`, human only: cancels a pending stop request (`agent.stop_cancelled`); none = no-op.
    pub async fn cancel_stop(&self, agent_id: &str, actor: &Actor) -> Result<Agent, AwmError> {
        Self::assert_human(actor)?;
        let (this, id) = (self.clone(), agent_id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if cur.stop_requested_at.is_none() {
                        return Ok(cur);
                    }
                    let agent = to_agent(repo::set_stop(tx.conn(), &id, None).await?);
                    this.record(
                        tx,
                        &agent.project_id,
                        None,
                        ActivityType::AgentStopCancelled,
                        json!({"agentId": agent.id, "name": agent.name}),
                    )
                    .await?;
                    this.emit_control_change(tx, &agent).await?;
                    Ok(agent)
                })
            })
            .await
    }

    /// `POST /api/agents/:id/stop-ack` (CONTRACT "Agent pause and stop"): the agent (plugin Stop hook, worker)
    /// confirms it stopped. Clears the request and records `agent.stop_acknowledged {agentId, name,
    /// releasedTaskIds}`, attributed to the agent. No pending request: no-op.
    pub async fn ack_stop(
        &self,
        agent_id: &str,
        released_task_ids: &[String],
    ) -> Result<Agent, AwmError> {
        let (this, id, released) = (
            self.clone(),
            agent_id.to_string(),
            released_task_ids.to_vec(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_in(tx, &id).await?;
                    if cur.stop_requested_at.is_none() {
                        return Ok(cur);
                    }
                    let agent = to_agent(repo::set_stop(tx.conn(), &id, None).await?);
                    this.record(
                        tx,
                        &agent.project_id,
                        Some(&agent.id),
                        ActivityType::AgentStopAcknowledged,
                        json!({"agentId": agent.id, "name": agent.name, "releasedTaskIds": released}),
                    )
                    .await?;
                    this.emit_control_change(tx, &agent).await?;
                    Ok(agent)
                })
            })
            .await
    }

    // --- sweeps and cleanup

    /// Marks every agent silent for longer than `threshold` ms stale, once (agents already marked are skipped), and
    /// records `agent.stale` plus one `task.orphaned` per open task of that agent, all attributed to it. Emits
    /// `agent.changed` and `task.changed` after commit. Never changes a task's status, assignee or `updated_at`.
    /// Nothing to mark, or `threshold <= 0`: no writes, no events. Runs the `on_stale` hooks for each marked agent in
    /// the same transaction. `threshold` / `now_ms` default to the configured value and the clock.
    pub async fn sweep_stale(
        &self,
        threshold: Option<i64>,
        now_ms_override: Option<i64>,
    ) -> Result<SweepResult, AwmError> {
        let threshold = threshold.unwrap_or_else(|| self.stale_after_ms());
        if threshold <= 0 {
            return Ok(SweepResult::default());
        }
        let now_ms_v = now_ms_override.unwrap_or_else(now_ms);
        let cutoff = iso_of_ms(now_ms_v - threshold);
        let stale_at = iso_of_ms(now_ms_v);
        let (this, hooks) = (
            self.clone(),
            self.stale_hooks
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut result = SweepResult::default();
                    let marked = repo::mark_stale(tx.conn(), &cutoff, &stale_at).await?;
                    for row in marked {
                        let agent = to_agent(row);
                        let open = repo::open_tasks(tx.conn(), &agent.id).await?;
                        this.record(
                            tx,
                            &agent.project_id,
                            Some(&agent.id),
                            ActivityType::AgentStale,
                            json!({"name": agent.name, "lastSeenAt": agent.last_seen_at, "orphanedTaskCount": open.len()}),
                        )
                        .await?;
                        for hook in &hooks {
                            hook(tx, &agent, &stale_at).await?;
                        }
                        for (task_id, status) in &open {
                            this.record_with(
                                tx,
                                &agent.project_id,
                                Some(task_id),
                                Some(&agent.id),
                                ActivityType::TaskOrphaned,
                                json!({"agentName": agent.name, "lastSeenAt": agent.last_seen_at}),
                                RecordActivityOptions::default(),
                            )
                            .await?;
                            emit_task_changed(
                                tx,
                                &agent.project_id,
                                task_id,
                                status_of(status),
                                None,
                            )
                            .await?;
                        }
                        Self::agent_changed(tx, &agent.project_id);
                        result.agent_ids.push(agent.id.clone());
                        result.task_ids.extend(open.into_iter().map(|(id, _)| id));
                    }
                    Ok(result)
                })
            })
            .await
    }

    /// Agent cleanup, idle trigger (CONTRACT "Agent cleanup"): in every project whose `agentCleanup.enabled` is set,
    /// removes (sets `removed_at` on) the listed agents last seen more than `idleMinutes` ago that hold no unfinished task, recording
    /// `agent.removed {name, reason: 'idle', lastSeenAt, idleMinutes}` (attributed to the agent) and emitting
    /// `agent.changed` per project. Nothing to remove: no writes, no events.
    pub async fn sweep_removed(
        &self,
        now_ms_override: Option<i64>,
    ) -> Result<CleanupSweepResult, AwmError> {
        let now_ms_v = now_ms_override.unwrap_or_else(now_ms);
        let enabled: Vec<(String, AgentCleanup)> = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::projects_agent_cleanup(&mut c)
                .await?
                .into_iter()
                .map(|(id, json)| (id, parse_cleanup(&json)))
                .filter(|(_, c)| c.enabled)
                .collect()
        };
        if enabled.is_empty() {
            return Ok(CleanupSweepResult::default());
        }
        let removed_at = iso_of_ms(now_ms_v);
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut result = CleanupSweepResult::default();
                    for (project_id, cleanup) in enabled {
                        let minutes = cleanup.idle_minutes;
                        let cutoff = iso_of_ms(now_ms_v - minutes * 60_000);
                        let removed =
                            repo::mark_removed_idle(tx.conn(), &project_id, &removed_at, &cutoff)
                                .await?;
                        let any = !removed.is_empty();
                        for row in removed {
                            let agent = to_agent(row);
                            this.record(
                                tx,
                                &project_id,
                                Some(&agent.id),
                                ActivityType::AgentRemoved,
                                json!({"name": agent.name, "reason": "idle", "lastSeenAt": agent.last_seen_at, "idleMinutes": minutes}),
                            )
                            .await?;
                            result.agent_ids.push(agent.id);
                        }
                        if any {
                            Self::agent_changed(tx, &project_id);
                        }
                    }
                    Ok(result)
                })
            })
            .await
    }

    /// Agent cleanup, task-done trigger (CONTRACT "Agent cleanup"); call it inside the transaction that moved the
    /// task to done. When the project's cleanup is enabled with `onTaskDone` and the task's assignee is listed and
    /// has no other open (not done, not deleted) task, removes it, recording `agent.removed {name, reason:
    /// 'task_done', taskId}` and emitting `agent.changed`. Returns whether the agent was removed.
    pub async fn remove_after_task_done(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
        assigned_agent_id: Option<&str>,
    ) -> Result<bool, AwmError> {
        let Some(agent_id) = assigned_agent_id else {
            return Ok(false);
        };
        let cleanup = repo::project_agent_cleanup(tx.conn(), project_id)
            .await?
            .map_or(DEFAULT_AGENT_CLEANUP, |j| parse_cleanup(&j));
        if !cleanup.enabled || !cleanup.on_task_done {
            return Ok(false);
        }
        let Some(agent) = Self::get_in(tx, agent_id).await? else {
            return Ok(false);
        };
        if agent.removed_at.is_some() {
            return Ok(false);
        }
        if repo::open_tasks(tx.conn(), &agent.id)
            .await?
            .iter()
            .any(|(id, _)| id != task_id)
        {
            return Ok(false);
        }
        repo::set_removed(tx.conn(), &agent.id, &now()).await?;
        self.record(
            tx,
            &agent.project_id,
            Some(&agent.id),
            ActivityType::AgentRemoved,
            json!({"name": agent.name, "reason": "task_done", "taskId": task_id}),
        )
        .await?;
        Self::agent_changed(tx, &agent.project_id);
        Ok(true)
    }
}

/// `agent_cleanup` as stored; a missing or malformed value is the default (the Node column parser).
fn parse_cleanup(json: &str) -> AgentCleanup {
    let mut base = serde_json::to_value(DEFAULT_AGENT_CLEANUP).unwrap_or_default();
    if let (Some(b), Ok(Value::Object(o))) =
        (base.as_object_mut(), serde_json::from_str::<Value>(json))
    {
        b.extend(o);
    }
    serde_json::from_value(base).unwrap_or(DEFAULT_AGENT_CLEANUP)
}

#[cfg(test)]
mod tests;
