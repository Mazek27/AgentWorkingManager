//! Port of `packages/server/src/services/workers.ts`: `awm worker` slots and their runs (CONTRACT "Workers"). A worker
//! is a normal agent (`worker-<host>-<slot>`, role implementer) plus a `workers` row; each attempt on a task is a
//! `worker_runs` row. Every write runs in `ctx.mutate`, records `worker.*` activity and emits `worker.changed` (plus
//! `task.changed` for run changes) after commit. The agents' stale sweep abandons a stale agent's open runs through
//! [`WorkersService::abandon_runs_of`] (an `on_stale` hook registered when the service is built). SQL lives in
//! `awm_db::repo::workers`.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::{AgentsService, RegisterOptions, credential_fields};
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::labels::must_get_by_name_in;
use super::projects::{ProjectIdentityInput, ProjectsService};
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::workers as repo;
use awm_db::rows::{WorkerRunsRow, WorkersRow};
use awm_shared::helpers::task_key::format_task_key;
use awm_shared::model_a::{ActivityType, AgentRole};
use awm_shared::model_b::RegisterAgentInput;
use awm_shared::model_c::{
    RegisterWorkerInput, RegisterWorkerResult, StartWorkerRunInput, UpdateWorkerRunInput,
    WORKER_COUNTED_OUTCOMES, WORKER_RECENT_RUNS, Worker, WorkerCurrentRun, WorkerOutcome,
    WorkerPhase, WorkerRun, WorkersQuery,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[cfg(test)]
mod tests;

/// A `last_output_at`-only run update emits `worker.changed` at most once per this many ms per run (no activity row).
pub const WORKER_OUTPUT_EVENT_THROTTLE_MS: i64 = 60_000;

/// Error stored on a run the stale sweep abandons (the lease, CONTRACT "Workers").
pub const ABANDONED_ERROR: &str = "The worker agent went stale (lease expired)";

/// `host` as an agent-name segment: lower case, runs of other characters become `-`.
pub fn host_slug(host: &str) -> String {
    let lower = host.trim().to_lowercase();
    let mut slug = String::new();
    let mut dash = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' {
            if dash && !slug.is_empty() {
                slug.push('-');
            }
            dash = false;
            slug.push(c);
        } else {
            dash = true;
        }
    }
    if slug.is_empty() { "host".into() } else { slug }
}

/// The slot agent's name: `worker-<host>-<slot>`.
pub fn worker_agent_name(host: &str, slot: i64) -> String {
    format!("worker-{}-{slot}", host_slug(host))
}

/// Settings of the service (tests inject a clock for the lastOutputAt throttle, the Node `Date.now()`).
#[derive(Clone, Default)]
pub struct WorkersConfig {
    pub clock: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

#[derive(Clone)]
pub struct WorkersService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// Last `worker.changed` per run (ms), for the lastOutputAt throttle.
    last_run_emit_at: Arc<Mutex<HashMap<String, i64>>>,
}

impl Service for WorkersService {
    fn build(svc: &Services) -> Self {
        let this = Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            clock: svc
                .config::<WorkersConfig>()
                .clock
                .clone()
                .unwrap_or_else(|| Arc::new(|| chrono::Utc::now().timestamp_millis())),
            last_run_emit_at: Arc::default(),
        };
        // The lease: a worker agent that goes stale loses its open runs in the same sweep transaction.
        let hook = this.clone();
        this.agents.on_stale(Arc::new(move |tx, agent, at| {
            let (s, id, at) = (hook.clone(), agent.id.clone(), at.to_string());
            Box::pin(async move { s.abandon_in(tx, &id, &at).await.map(|_| ()) })
        }));
        this
    }
}

fn bad(what: &str, s: &str) -> AwmError {
    AwmError::Internal(format!("bad worker run {what} in the database: {s}"))
}

fn phase_str(p: WorkerPhase) -> String {
    serde_json::to_value(p)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn outcome_str(o: WorkerOutcome) -> String {
    serde_json::to_value(o)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn to_run(r: WorkerRunsRow) -> Result<WorkerRun, AwmError> {
    Ok(WorkerRun {
        phase: serde_json::from_value(Value::String(r.phase.clone()))
            .map_err(|_| bad("phase", &r.phase))?,
        outcome: r
            .outcome
            .as_deref()
            .map(|o| {
                serde_json::from_value(Value::String(o.to_string())).map_err(|_| bad("outcome", o))
            })
            .transpose()?,
        id: r.id,
        agent_id: r.agent_id,
        project_id: r.project_id,
        task_id: r.task_id,
        attempt: r.attempt,
        phase_at: r.phase_at,
        last_output_at: r.last_output_at,
        branch: r.branch,
        worktree: r.worktree,
        session_id: r.session_id,
        pr_url: r.pr_url,
        error: r.error,
        exit_code: r.exit_code,
        escalated: r.escalated,
        started_at: r.started_at,
        finished_at: r.finished_at,
    })
}

fn to_current(r: repo::RunWithTask) -> Result<WorkerCurrentRun, AwmError> {
    let task_key = match (&r.project_key, r.task_number) {
        (Some(k), Some(n)) if !k.is_empty() => Some(format_task_key(k, n as u64)),
        _ => None,
    };
    Ok(WorkerCurrentRun {
        run: to_run(r.run)?,
        task_title: r.task_title,
        task_key,
    })
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

impl WorkersService {
    async fn must_get_worker(
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
    ) -> Result<WorkersRow, AwmError> {
        repo::worker(tx.conn(), agent_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Worker", agent_id, None))
    }

    /// `worker.changed` (+ `task.changed` when `with_task`) of a run; stamps the throttle clock.
    async fn emit_run(
        &self,
        tx: &mut Tx<ServerEvent>,
        run: &WorkerRunsRow,
        with_task: bool,
    ) -> Result<(), AwmError> {
        self.last_run_emit_at
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(run.id.clone(), (self.clock)());
        tx.emit(ServerEvent {
            task_id: Some(run.task_id.clone()),
            ..ServerEvent::new(ServerEventType::WorkerChanged, &run.project_id)
        });
        if with_task {
            emit_task_changed(tx, &run.project_id, &run.task_id, None, None).await?;
        }
        Ok(())
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: Option<&str>,
        agent_id: &str,
        kind: ActivityType,
        body: Value,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(project_id, kind, payload(body));
        input.task_id = task_id.map(str::to_string);
        input.agent_id = Some(agent_id.to_string());
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await
            .map(|_| ())
    }

    async fn record_finished(
        &self,
        tx: &mut Tx<ServerEvent>,
        run: &WorkerRunsRow,
    ) -> Result<(), AwmError> {
        self.record(
            tx,
            &run.project_id,
            Some(&run.task_id),
            &run.agent_id,
            ActivityType::WorkerRunFinished,
            json!({
                "runId": run.id,
                "outcome": run.outcome,
                "attempt": run.attempt,
                "error": run.error,
                "exitCode": run.exit_code,
                "prUrl": run.pr_url,
                "escalated": run.escalated,
            }),
        )
        .await
    }

    /// The attempt number of a new run on `task_id`: 1 + the task's runs with a counted outcome
    /// (`WORKER_COUNTED_OUTCOMES`) started after the later of the last escalated run's start and the task's last
    /// `task.returned` activity.
    async fn next_attempt(tx: &mut Tx<ServerEvent>, task_id: &str) -> Result<i64, AwmError> {
        let escalated_at = repo::last_escalated_at(tx.conn(), task_id).await?;
        let returned_at = repo::last_returned_at(tx.conn(), task_id).await?;
        let cutoff = [escalated_at, returned_at].into_iter().flatten().max();
        let n = repo::count_counted_runs(
            tx.conn(),
            task_id,
            WORKER_COUNTED_OUTCOMES,
            cutoff.as_deref(),
        )
        .await?;
        Ok(n + 1)
    }

    /// Finishes the agent's open runs as `abandoned` inside the caller's transaction; returns their ids.
    async fn abandon_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
        at: &str,
    ) -> Result<Vec<String>, AwmError> {
        let open = repo::open_runs_of(tx.conn(), agent_id).await?;
        let mut ids = Vec::with_capacity(open.len());
        for cur in open {
            let run = WorkerRunsRow {
                outcome: Some("abandoned".into()),
                finished_at: Some(at.to_string()),
                error: cur
                    .error
                    .clone()
                    .or_else(|| Some(ABANDONED_ERROR.to_string())),
                ..cur
            };
            repo::update_run(tx.conn(), &run).await?;
            self.record_finished(tx, &run).await?;
            self.emit_run(tx, &run, true).await?;
            self.last_run_emit_at
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&run.id);
            ids.push(run.id);
        }
        Ok(ids)
    }

    /// Registers (or re-registers) the slot agent `worker-<host>-<slot>` (role implementer) through
    /// `agents.register` (a pending pause / stop survives), then upserts its `workers` row (`stopped_at` cleared,
    /// `started_at` now) and records `worker.started`. `project` is a project id or name (a new name creates the
    /// project, like register_agent). NotFound for an unknown `label` name (no agent is registered then).
    pub async fn register(
        &self,
        input: RegisterWorkerInput,
    ) -> Result<RegisterWorkerResult, AwmError> {
        // DEVIATION: Node runs `agents.register` inside this transaction; the Rust one opens its own, so the
        // project is resolved (visibility check included) and the label checked first: a bad label or a hidden
        // project still writes no agent and no worker row.
        let by_id = self.projects.get(&input.project).await?;
        let name = by_id
            .map(|p| p.name)
            .unwrap_or_else(|| input.project.clone());
        let project = self
            .projects
            .resolve_project(ProjectIdentityInput {
                name: name.clone(),
                root_path: input.root_path.clone(),
                repo_url: input.repo_url.clone(),
            })
            .await?;
        if let Some(label) = &input.label {
            let mut c = self.ctx.db.pool().acquire().await?;
            must_get_by_name_in(&mut c, &project.id, label).await?;
        }
        let agent_name = worker_agent_name(&input.host, input.slot);
        // A slot whose process reported its exit (`stopped_at`) has no secret in memory any more: it gets a new one.
        let can_rotate = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::is_stopped_slot(&mut c, &project.id, &agent_name).await?
        };
        let reg = self
            .agents
            .register(
                RegisterAgentInput {
                    name: agent_name,
                    project: name,
                    role: Some(Some(AgentRole::Implementer)),
                    root_path: input.root_path.clone(),
                    repo_url: input.repo_url.clone(),
                    protocol_version: input.protocol_version,
                    session_label: None,
                    parent_agent_id: None,
                },
                RegisterOptions {
                    can_rotate: Some(Arc::new(move |_| can_rotate)),
                },
            )
            .await?;
        let (this, input_c) = (self.clone(), input);
        let (agent, project) = (reg.agent.clone(), reg.project.clone());
        let label_id = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let label = match &input_c.label {
                        Some(n) => Some(must_get_by_name_in(tx.conn(), &project.id, n).await?),
                        None => None,
                    };
                    let row = WorkersRow {
                        agent_id: agent.id.clone(),
                        project_id: project.id.clone(),
                        host: input_c.host.clone(),
                        slot: input_c.slot,
                        pid: input_c.pid,
                        version: input_c.version.clone(),
                        label_id: label.as_ref().map(|l| l.id.clone()),
                        config: serde_json::to_string(&input_c.config.clone().unwrap_or_default())
                            .map_err(|e| AwmError::Internal(e.to_string()))?,
                        started_at: now(),
                        stopped_at: None,
                    };
                    repo::upsert_worker(tx.conn(), &row).await?;
                    this.record(
                        tx,
                        &project.id,
                        None,
                        &agent.id,
                        ActivityType::WorkerStarted,
                        json!({
                            "agentId": agent.id,
                            "host": input_c.host,
                            "slot": input_c.slot,
                            "version": input_c.version,
                            "label": label.as_ref().map(|l| l.name.clone()),
                        }),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(
                        ServerEventType::WorkerChanged,
                        &project.id,
                    ));
                    tx.emit(ServerEvent::new(ServerEventType::AgentChanged, &project.id));
                    Ok(row.label_id)
                })
            })
            .await?;
        Ok(RegisterWorkerResult {
            agent_id: reg.agent.id.clone(),
            agent_name: reg.agent.name.clone(),
            project_id: reg.project.id.clone(),
            // A worker is under the review gate whatever the project says; a server without this rule sends the flag.
            review_required: true,
            label_id,
            credentials: credential_fields(&reg.agent.id, reg.credential, reg.secret.as_deref()),
        })
    }

    /// The worker process exits: sets `stopped_at` and records `worker.stopped {agentId, reason}`. Already stopped:
    /// no-op. Open runs are left alone (the worker finishes them first; otherwise the stale sweep abandons them).
    /// NotFound for an agent without a `workers` row.
    pub async fn stopped(&self, agent_id: &str, reason: &str) -> Result<(), AwmError> {
        let (this, id, reason) = (self.clone(), agent_id.to_string(), reason.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let w = Self::must_get_worker(tx, &id).await?;
                    if w.stopped_at.is_some() {
                        return Ok(());
                    }
                    repo::set_stopped(tx.conn(), &id, &now()).await?;
                    this.record(
                        tx,
                        &w.project_id,
                        None,
                        &id,
                        ActivityType::WorkerStopped,
                        json!({"agentId": id, "reason": reason}),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(
                        ServerEventType::WorkerChanged,
                        &w.project_id,
                    ));
                    Ok(())
                })
            })
            .await
    }

    /// Workers ordered by host and slot, each with its agent, marker label name, open run (with the task title) and
    /// the last `WORKER_RECENT_RUNS` finished runs. Stopped workers only with `include_stopped`. The caller filters
    /// by project visibility.
    pub async fn list(&self, query: &WorkersQuery) -> Result<Vec<Worker>, AwmError> {
        let rows = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::list_workers(
                &mut c,
                query.project_id.as_deref(),
                query.include_stopped.unwrap_or(false),
            )
            .await?
        };
        let mut out = Vec::with_capacity(rows.len());
        for (w, label_name) in rows {
            let Some(agent) = self.agents.get(&w.agent_id).await? else {
                continue;
            };
            // A pooled connection only while reading: `agents.get` above needs one too (a test database has one).
            let mut c = self.ctx.db.pool().acquire().await?;
            let current_run = repo::open_run_with_task(&mut c, &w.agent_id)
                .await?
                .map(to_current)
                .transpose()?;
            // One bounded query per slot agent, so the history table can grow without the list reading all of it.
            let recent_runs =
                repo::recent_runs_with_task(&mut c, &w.agent_id, WORKER_RECENT_RUNS as i64)
                    .await?
                    .into_iter()
                    .map(to_current)
                    .collect::<Result<Vec<_>, _>>()?;
            out.push(Worker {
                agent,
                project_id: w.project_id,
                host: w.host,
                slot: w.slot,
                pid: w.pid,
                version: w.version,
                label_id: w.label_id,
                label_name,
                config: serde_json::from_str(&w.config).unwrap_or_default(),
                started_at: w.started_at,
                stopped_at: w.stopped_at,
                current_run,
                recent_runs,
            });
        }
        Ok(out)
    }

    /// Opens a run (phase `claim`) of the worker `agent_id` on a task it holds; `attempt` follows the attempt rule
    /// (`next_attempt`). Records `worker.phase {runId, phase: 'claim', from: null, attempt}`. NotFound for an
    /// unknown worker or task; Conflict when the agent already has an open run or the task is not assigned to it.
    pub async fn start_run(
        &self,
        agent_id: &str,
        input: StartWorkerRunInput,
    ) -> Result<WorkerRun, AwmError> {
        let (this, id) = (self.clone(), agent_id.to_string());
        let run = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Self::must_get_worker(tx, &id).await?;
                    let task = repo::live_task(tx.conn(), &input.task_id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Task", &input.task_id, None))?;
                    if let Some(open) = repo::open_run_of(tx.conn(), &id).await? {
                        return Err(AwmError::Conflict(format!(
                            "Worker {id} already has an open run: {}",
                            open.id
                        )));
                    }
                    if task.2.as_deref() != Some(id.as_str()) {
                        return Err(AwmError::Conflict(format!(
                            "Task {} is not assigned to worker {id}; claim it first",
                            input.task_id
                        )));
                    }
                    let ts = now();
                    let run = WorkerRunsRow {
                        id: new_id(),
                        agent_id: id.clone(),
                        project_id: task.1.clone(),
                        task_id: task.0.clone(),
                        attempt: Self::next_attempt(tx, &task.0).await?,
                        phase: "claim".into(),
                        phase_at: ts.clone(),
                        last_output_at: None,
                        branch: input.branch.clone(),
                        worktree: input.worktree.clone(),
                        session_id: None,
                        pr_url: None,
                        outcome: None,
                        error: None,
                        escalated: false,
                        started_at: ts,
                        finished_at: None,
                        exit_code: None,
                    };
                    repo::insert_run(tx.conn(), &run).await?;
                    this.record(
                        tx,
                        &run.project_id,
                        Some(&run.task_id),
                        &id,
                        ActivityType::WorkerPhase,
                        json!({"runId": run.id, "phase": run.phase, "from": null, "attempt": run.attempt}),
                    )
                    .await?;
                    this.emit_run(tx, &run, true).await?;
                    to_run(run)
                })
            })
            .await?;
        self.agents.touch(agent_id).await?;
        Ok(run)
    }

    /// Updates an open run; only its own agent may (`actor_agent_id`). A phase change sets `phase_at` and records
    /// `worker.phase`; an `outcome` finishes the run (`finished_at`) and records `worker.run_finished`. A
    /// `last_output_at`-only patch writes no activity and emits `worker.changed` at most once per
    /// `WORKER_OUTPUT_EVENT_THROTTLE_MS` per run. NotFound for an unknown run; Conflict for a finished run or another
    /// actor.
    pub async fn update_run(
        &self,
        id: &str,
        patch: UpdateWorkerRunInput,
        actor_agent_id: Option<&str>,
    ) -> Result<WorkerRun, AwmError> {
        let (this, id, actor) = (
            self.clone(),
            id.to_string(),
            actor_agent_id.map(str::to_string),
        );
        let run = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = repo::run(tx.conn(), &id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Worker run", &id, None))?;
                    if actor.as_deref() != Some(cur.agent_id.as_str()) {
                        return Err(AwmError::Conflict(format!(
                            "Only the run's worker agent may update worker run {id} (send x-awm-agent-id)"
                        )));
                    }
                    if let Some(o) = &cur.outcome {
                        return Err(AwmError::Conflict(format!(
                            "Worker run {id} is finished ({o})"
                        )));
                    }
                    if patch.exit_code.is_some() && patch.outcome.is_none() {
                        return Err(AwmError::Conflict(format!(
                            "exitCode may only be sent together with an outcome (worker run {id})"
                        )));
                    }
                    let ts = now();
                    let mut run = cur.clone();
                    if let Some(v) = &patch.last_output_at {
                        run.last_output_at = Some(v.clone());
                    }
                    if let Some(v) = &patch.session_id {
                        run.session_id = Some(v.clone());
                    }
                    if let Some(v) = &patch.branch {
                        run.branch = Some(v.clone());
                    }
                    if let Some(v) = &patch.worktree {
                        run.worktree = Some(v.clone());
                    }
                    if let Some(v) = &patch.pr_url {
                        run.pr_url = Some(v.clone());
                    }
                    if let Some(v) = &patch.error {
                        run.error = Some(v.clone());
                    }
                    if let Some(v) = patch.escalated {
                        run.escalated = v;
                    }
                    let phase_changed = patch
                        .phase
                        .is_some_and(|p| phase_str(p) != cur.phase);
                    if let (true, Some(p)) = (phase_changed, patch.phase) {
                        run.phase = phase_str(p);
                        run.phase_at = ts.clone();
                    }
                    if let Some(o) = patch.outcome {
                        run.outcome = Some(outcome_str(o));
                        run.finished_at = Some(ts.clone());
                        run.exit_code = patch.exit_code.flatten();
                    }
                    repo::update_run(tx.conn(), &run).await?;
                    if phase_changed {
                        this.record(
                            tx,
                            &run.project_id,
                            Some(&run.task_id),
                            &run.agent_id,
                            ActivityType::WorkerPhase,
                            json!({"runId": run.id, "phase": run.phase, "from": cur.phase, "attempt": run.attempt}),
                        )
                        .await?;
                    }
                    if run.outcome.is_some() {
                        this.record_finished(tx, &run).await?;
                    }
                    let output_only = patch.phase.is_none()
                        && patch.session_id.is_none()
                        && patch.branch.is_none()
                        && patch.worktree.is_none()
                        && patch.pr_url.is_none()
                        && patch.outcome.is_none()
                        && patch.error.is_none()
                        && patch.escalated.is_none()
                        && patch.exit_code.is_none();
                    if !output_only {
                        this.emit_run(tx, &run, true).await?;
                    } else {
                        let last = this
                            .last_run_emit_at
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&run.id)
                            .copied();
                        let due = last
                            .is_none_or(|l| (this.clock)() - l >= WORKER_OUTPUT_EVENT_THROTTLE_MS);
                        if due {
                            this.emit_run(tx, &run, false).await?;
                        }
                    }
                    // A finished run is immutable: its throttle entry is no longer needed.
                    if run.outcome.is_some() {
                        this.last_run_emit_at
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&run.id);
                    }
                    to_run(run)
                })
            })
            .await?;
        self.agents.touch(&run.agent_id).await?;
        Ok(run)
    }

    /// The task's runs, newest first. NotFound for an unknown (or deleted) task.
    pub async fn runs_of(&self, task_id: &str) -> Result<Vec<WorkerRun>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if repo::live_task(&mut c, task_id).await?.is_none() {
            return Err(AwmError::not_found("Task", task_id, None));
        }
        repo::runs_of_task(&mut c, task_id)
            .await?
            .into_iter()
            .map(to_run)
            .collect()
    }

    /// Finishes the agent's open runs as `abandoned` (the lease); returns their ids. `at` defaults to now. Used by
    /// the stale sweep (through the `on_stale` hook, in its transaction).
    pub async fn abandon_runs_of(
        &self,
        agent_id: &str,
        at: Option<&str>,
    ) -> Result<Vec<String>, AwmError> {
        let (this, id, at) = (self.clone(), agent_id.to_string(), at.map(str::to_string));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let at = at.unwrap_or_else(now);
                    this.abandon_in(tx, &id, &at).await
                })
            })
            .await
    }

    pub async fn get_run(&self, id: &str) -> Result<Option<WorkerRun>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::run(&mut c, id).await?.map(to_run).transpose()
    }
}
