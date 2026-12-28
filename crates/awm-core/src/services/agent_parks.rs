//! Park records (docs/plans/park-and-wake.md section 2): what an agent that ended its turn waits for, at most one per
//! agent, and the one-time claim of its wake. A record goes away when the wait ends ([`AgentParksService::unpark`]),
//! and when its task is done, released, reassigned, claimed by another agent or trashed
//! ([`AgentParksService::clear_for_task`]). A stale or removed agent keeps its record: it is what brings the agent
//! back, or tells the next one where to look. SQL lives in `awm_db::repo::agent_parks`.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::task_events::emit_task_changed;
use super::tasks::TasksService;
use crate::errors::{AwmError, DELETED_SUBTASK_HINT};
use crate::util::{iso, now};
use awm_db::Conn;
use awm_db::Tx;
use awm_db::repo::agent_parks::{self as repo, NamedPark};
use awm_db::repo::{agents as agents_repo, subtasks as subtasks_repo, tasks as tasks_repo};
use awm_db::rows::AgentParksRow;
use awm_shared::model_a::{
    ActivityType, AgentPark, ParkAgentInput, TaskPark, TaskParkDetail, WakeAgentInput,
};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// The plugin names a subagent `<parent>/sub-<first 8 chars of its harness id, without `agent-`>`
/// (`subagentSuffix` in subagent-lifecycle.mjs); no other agent has a harness id to park with.
fn is_harness_of(name: &str, harness_id: &str) -> bool {
    let bare = match harness_id.get(..6) {
        Some(p) if p.eq_ignore_ascii_case("agent-") => &harness_id[6..],
        _ => harness_id,
    };
    let suffix: String = bare.chars().take(8).collect();
    !suffix.is_empty()
        && name
            .rsplit_once("/sub-")
            .is_some_and(|(_, own)| own == suffix)
}

/// Why a park record was removed (`task.unparked.reason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnparkReason {
    /// The agent's own wait ended.
    WaitEnded,
    /// The agent parked again.
    Replaced,
    TaskDone,
    TaskReleased,
    /// The task lost its assignee, or got another one, through an update.
    TaskUnassigned,
    /// Another agent claimed the task.
    TaskClaimed,
    TaskDeleted,
    SubtaskDeleted,
}

impl UnparkReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WaitEnded => "wait_ended",
            Self::Replaced => "replaced",
            Self::TaskDone => "task_done",
            Self::TaskReleased => "task_released",
            Self::TaskUnassigned => "task_unassigned",
            Self::TaskClaimed => "task_claimed",
            Self::TaskDeleted => "task_deleted",
            Self::SubtaskDeleted => "subtask_deleted",
        }
    }
}

#[derive(Clone)]
pub struct AgentParksService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for AgentParksService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

fn to_detail(p: NamedPark) -> Result<TaskParkDetail, AwmError> {
    let r = p.row;
    Ok(TaskParkDetail {
        park: TaskPark {
            agent_id: r.agent_id,
            agent_name: p.agent_name,
            subtask_id: r.subtask_id,
            kind: serde_json::from_value(Value::String(r.kind))
                .map_err(|e| AwmError::Internal(format!("bad stored value: {e}")))?,
            target: r.target,
            since: r.since,
            deadline: r.deadline,
            wake_claimed_at: r.wake_claimed_at,
        },
        resume: r.resume,
        session_id: r.session_id,
        harness_agent_id: r.harness_agent_id,
    })
}

fn to_agent_park(p: NamedPark) -> Result<AgentPark, AwmError> {
    Ok(AgentPark {
        task_id: p.row.task_id.clone(),
        detail: to_detail(p)?,
    })
}

fn no_record(agent_id: &str) -> AwmError {
    AwmError::not_found("Park record", agent_id, None)
}

/// A start time that no earlier record of the agent has: a claim names the record by it.
fn since_after(previous: Option<&str>) -> String {
    let ts = now();
    match previous {
        Some(p) if p == ts => iso(Utc::now() + TimeDelta::milliseconds(1)),
        _ => ts,
    }
}

fn waited_sec(since: &str) -> i64 {
    DateTime::parse_from_rfc3339(since)
        .map_or(0, |s| (Utc::now() - s.to_utc()).num_seconds().max(0))
}

/// Only the parked agent itself writes or claims its record.
fn assert_self(agent_id: &str, actor: &Actor) -> Result<(), AwmError> {
    if actor.agent_id.as_deref() == Some(agent_id) {
        return Ok(());
    }
    Err(AwmError::Forbidden(
        "Only the agent itself can use its park record".into(),
    ))
}

impl AgentParksService {
    /// The task's parked agents, longest wait first.
    pub async fn for_task(conn: &mut Conn, task_id: &str) -> Result<Vec<TaskParkDetail>, AwmError> {
        repo::of_task(conn, task_id)
            .await?
            .into_iter()
            .map(to_detail)
            .collect()
    }

    /// The parked agents per task of `ids` (tasks without one are absent), in one read, for task lists.
    pub async fn for_tasks(
        conn: &mut Conn,
        ids: &[String],
    ) -> Result<HashMap<String, Vec<TaskPark>>, AwmError> {
        let mut out: HashMap<String, Vec<TaskPark>> = HashMap::new();
        for p in repo::of_tasks(conn, ids).await? {
            let task_id = p.row.task_id.clone();
            out.entry(task_id).or_default().push(to_detail(p)?.park);
        }
        Ok(out)
    }

    /// Records what `agent_id` waits for, in place of its earlier record. The task must be in_progress in the agent's
    /// project (Conflict). Allowed for the assignee, and for a delegated agent (one with a parent) that names a
    /// subtask; anyone else is Forbidden, and so is a `harnessAgentId` that is not the agent's own. A subtask of another task is NotFound.
    pub async fn park(
        &self,
        agent_id: &str,
        input: ParkAgentInput,
        actor: &Actor,
    ) -> Result<AgentPark, AwmError> {
        assert_self(agent_id, actor)?;
        let project_id = {
            let mut c = self.ctx.db.pool().acquire().await?;
            TasksService::must_get_task(&mut c, &input.task_id)
                .await?
                .project_id
        };
        self.agents.assert_in_project(agent_id, &project_id).await?;
        let (this, id, actor_c) = (self.clone(), agent_id.to_string(), actor.clone());
        let park = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.park_in(tx, &id, input, &actor_c).await }))
            .await?;
        self.touch(agent_id, actor).await?;
        Ok(park)
    }

    async fn park_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        agent_id: &str,
        input: ParkAgentInput,
        actor: &Actor,
    ) -> Result<AgentPark, AwmError> {
        let task = TasksService::must_get_task(tx.conn(), &input.task_id).await?;
        if task.status != "in_progress" {
            return Err(AwmError::Conflict(format!(
                "Only a task in progress can be parked on (status: {})",
                task.status
            )));
        }
        if let Some(sid) = &input.subtask_id {
            match subtasks_repo::get(tx.conn(), sid).await? {
                Some(s) if s.task_id != task.id => {
                    return Err(AwmError::not_found("Subtask", sid, None));
                }
                Some(s) if s.deleted_at.is_some() => {
                    return Err(AwmError::not_found(
                        "Subtask",
                        sid,
                        Some(DELETED_SUBTASK_HINT),
                    ));
                }
                Some(_) => {}
                None => return Err(AwmError::not_found("Subtask", sid, None)),
            }
        }
        if task.assigned_agent_id.as_deref() != Some(agent_id) {
            // The parent need not be the assignee: a nested orchestrator and its implementers share one parent.
            let delegated = input.subtask_id.is_some()
                && agents_repo::get(tx.conn(), agent_id)
                    .await?
                    .is_some_and(|a| a.parent_agent_id.is_some());
            if !delegated {
                return Err(AwmError::Forbidden(
                    "Only the task's assignee, or a delegated agent on a named subtask, can park on it"
                        .into(),
                ));
            }
        }
        if let Some(h) = &input.harness_agent_id {
            let name = agents_repo::get(tx.conn(), agent_id).await?.map(|a| a.name);
            if !name.is_some_and(|n| is_harness_of(&n, h)) {
                return Err(AwmError::Forbidden(
                    "harnessAgentId is not the calling agent's".into(),
                ));
            }
        }
        let previous = repo::get(tx.conn(), agent_id).await?;
        let since = since_after(previous.as_ref().map(|p| p.row.since.as_str()));
        if let Some(p) = previous {
            let old_task = p.row.task_id.clone();
            self.remove(tx, &task.project_id, p, UnparkReason::Replaced, actor)
                .await?;
            if old_task != task.id {
                emit_task_changed(tx, &task.project_id, &old_task, None, None).await?;
            }
        }
        let kind = json!(input.kind);
        let row = AgentParksRow {
            agent_id: agent_id.to_string(),
            task_id: task.id.clone(),
            subtask_id: input.subtask_id,
            kind: kind.as_str().unwrap_or_default().to_string(),
            target: input.target,
            resume: input.resume,
            session_id: input.session_id,
            harness_agent_id: input.harness_agent_id,
            since,
            deadline: input.deadline,
            wake_claimed_at: None,
        };
        repo::insert(tx.conn(), &row).await?;
        let payload = json!({"kind": kind, "target": row.target, "deadline": row.deadline});
        self.record(
            tx,
            &task.project_id,
            &row,
            ActivityType::TaskParked,
            payload,
            actor,
        )
        .await?;
        emit_task_changed(tx, &task.project_id, &task.id, None, None).await?;
        Self::must_get(tx.conn(), agent_id)
            .await
            .and_then(to_agent_park)
    }

    /// The agent's wait ended: removes its record. False when there was none (its task was finished or taken over).
    pub async fn unpark(&self, agent_id: &str, actor: &Actor) -> Result<bool, AwmError> {
        assert_self(agent_id, actor)?;
        self.agents.must_get(agent_id).await?;
        let (this, id, actor_c) = (self.clone(), agent_id.to_string(), actor.clone());
        let removed = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(p) = repo::get(tx.conn(), &id).await? else {
                        return Ok(false);
                    };
                    let task_id = p.row.task_id.clone();
                    let project_id = Self::project_of(tx.conn(), &task_id).await?;
                    this.remove(tx, &project_id, p, UnparkReason::WaitEnded, &actor_c)
                        .await?;
                    emit_task_changed(tx, &project_id, &task_id, None, None).await?;
                    Ok(true)
                })
            })
            .await?;
        self.touch(agent_id, actor).await?;
        Ok(removed)
    }

    /// Claims the one wake of the record that started at `input.since` and returns it with the resume text; with
    /// `return_claim`, gives that claim back instead. Without a record NotFound; another session than the record's
    /// Forbidden; claimed already, or a record that was replaced, Conflict. No heartbeat: the agent it is for is silent.
    pub async fn wake(
        &self,
        agent_id: &str,
        input: WakeAgentInput,
        actor: &Actor,
    ) -> Result<AgentPark, AwmError> {
        assert_self(agent_id, actor)?;
        let id = agent_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = Self::must_get(tx.conn(), &id).await?.row;
                    if row.session_id.is_some() && row.session_id != input.session_id {
                        return Err(AwmError::Forbidden(
                            "The agent was parked by another session".into(),
                        ));
                    }
                    let since = &input.since;
                    let (ok, refused) = match &input.return_claim {
                        None => (
                            repo::claim_wake(tx.conn(), &id, since, &now()).await?,
                            "The wake of this park was already claimed, or the agent parked again",
                        ),
                        Some(at) => (
                            repo::return_wake(tx.conn(), &id, since, at).await?,
                            "This is not the current wake claim of the agent",
                        ),
                    };
                    if !ok {
                        return Err(AwmError::Conflict(refused.into()));
                    }
                    let project_id = Self::project_of(tx.conn(), &row.task_id).await?;
                    emit_task_changed(tx, &project_id, &row.task_id, None, None).await?;
                    Self::must_get(tx.conn(), &id).await.and_then(to_agent_park)
                })
            })
            .await
    }

    /// Removes the task's records except the one of `keep_agent`, and returns them as they were; call inside the
    /// caller's transaction. Records `task.unparked`, emits nothing.
    pub async fn clear_for_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
        keep_agent: Option<&str>,
        reason: UnparkReason,
        actor: &Actor,
    ) -> Result<Vec<TaskParkDetail>, AwmError> {
        let mut removed = Vec::new();
        for p in repo::of_task(tx.conn(), task_id).await? {
            if Some(p.row.agent_id.as_str()) == keep_agent {
                continue;
            }
            removed.push(to_detail(p.clone())?);
            self.remove(tx, project_id, p, reason, actor).await?;
        }
        Ok(removed)
    }

    /// Removes the records on a subtask that goes to the trash, like [`Self::clear_for_task`].
    pub async fn clear_for_subtask(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        subtask_id: &str,
        project_id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        for p in repo::of_task(tx.conn(), task_id).await? {
            if p.row.subtask_id.as_deref() == Some(subtask_id) {
                self.remove(tx, project_id, p, UnparkReason::SubtaskDeleted, actor)
                    .await?;
            }
        }
        Ok(())
    }

    async fn remove(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        park: NamedPark,
        reason: UnparkReason,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let row = park.row;
        repo::delete(tx.conn(), &row.agent_id).await?;
        let payload = json!({"reason": reason.as_str(), "waitedSec": waited_sec(&row.since)});
        self.record(
            tx,
            project_id,
            &row,
            ActivityType::TaskUnparked,
            payload,
            actor,
        )
        .await
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        row: &AgentParksRow,
        kind: ActivityType,
        payload: Value,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let mut i = RecordActivityInput::new(
            project_id.to_string(),
            kind,
            payload.as_object().cloned().unwrap_or_default(),
        );
        i.task_id = Some(row.task_id.clone());
        i.subtask_id = row.subtask_id.clone();
        i.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, i, RecordActivityOptions::default())
            .await
            .map(|_| ())
    }

    async fn must_get(conn: &mut Conn, agent_id: &str) -> Result<NamedPark, AwmError> {
        repo::get(conn, agent_id)
            .await?
            .ok_or_else(|| no_record(agent_id))
    }

    async fn project_of(conn: &mut Conn, task_id: &str) -> Result<String, AwmError> {
        Ok(tasks_repo::get(conn, task_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Task", task_id, None))?
            .project_id)
    }

    async fn touch(&self, agent_id: &str, actor: &Actor) -> Result<(), AwmError> {
        if !actor.replayed {
            self.agents.touch(agent_id).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
