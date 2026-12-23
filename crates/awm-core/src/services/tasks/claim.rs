//! Claim and release of the tasks service (`tasks.ts`: `claim`, `claimWithWarnings`, `overlapWarnings`,
//! `wipWarning`, `release`, `releaseMany`, `liveOtherHolder`), the handoff reads (`recentHandoffs`,
//! `dependencyHandoffs`, `handoffHistory`) and the task parts of agents: the claimable list of `register` (the
//! [`RegisterTail`] hook, see [`TasksService::install_register_tail`]) and `nextReady` (claim_task's "held by" answer).

use super::standins::{self as si, agent_of};
use super::{TasksService, clip_utf16, obj};
use crate::errors::AwmError;
use crate::services::activity::{RecordActivityInput, RecordActivityOptions};
use crate::services::agent_parks::UnparkReason;
use crate::services::agents::{RegisterTail, is_task_claimable_by};
use crate::services::container::Services;
use crate::services::context::Actor;
use crate::services::note_entries::NoteEntriesService;
use crate::services::overlap::{
    OverlapService, OverlapTask, WarnFileOverlapsInput, current_overlap_warnings,
};
use crate::services::task_queries;
use crate::util::{iso, now};
use awm_db::Tx;
use awm_db::repo::agents as agents_repo;
use awm_db::repo::tasks::claim as sql;
use awm_db::rows::TasksRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{ActivityType, Agent, Project, Status, TaskParkDetail, TaskWithCounts};
use awm_shared::model_b::{
    CLAIM_DEPENDENCY_HANDOFF_LIMIT, FieldBrief, HandoffBrief, HandoffEventType, OverlapWarning,
    REGISTER_HANDOFF_LIMIT, Retro, TaskDetail, TaskHandoff, TaskHandoffEvent, TaskHandoffHistory,
    validate_retro,
};
use awm_shared::model_d::{DEFAULT_UNASSIGN_DAYS, ServerEvent};
use chrono::DateTime;
use serde_json::{Value, json};
use std::sync::Arc;

#[cfg(test)]
#[path = "claim_tests.rs"]
mod claim_tests;

const WIP_LIST_MAX: usize = 5;
const WIP_TITLE_MAX: usize = 60;

/// `claimWithWarnings`: the claimed task and the file-overlap warnings of all its files.
#[derive(Debug, Clone)]
pub struct ClaimOutcome {
    pub task: TaskDetail,
    pub warnings: Vec<OverlapWarning>,
    /// The waits a previous holder left on the task, removed by this claim: look for those runs first.
    pub parked: Vec<TaskParkDetail>,
}

/// `release`: `{taskId, status}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseOutcome {
    pub task_id: String,
    pub status: Status,
}

/// One task of `next_ready` (`{id, key, title}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyRef {
    pub id: String,
    pub key: Option<String>,
    pub title: String,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `eachTask`'s error: the failing task's id in front of the message, same error class.
fn prefixed(id: &str, e: AwmError) -> AwmError {
    let p = |m: String| format!("{id}: {m}");
    match e {
        AwmError::NotFound(m) => AwmError::NotFound(p(m)),
        AwmError::InvalidInput(m) => AwmError::InvalidInput(p(m)),
        AwmError::Forbidden(m) => AwmError::Forbidden(p(m)),
        AwmError::Conflict(m) => AwmError::Conflict(p(m)),
        AwmError::RateLimited {
            message,
            retry_after_sec,
        } => AwmError::RateLimited {
            message: p(message),
            retry_after_sec,
        },
        AwmError::Upstream { message, status } => AwmError::Upstream {
            message: p(message),
            status,
        },
        AwmError::Internal(m) => AwmError::Internal(p(m)),
        AwmError::Validation(i) => AwmError::Validation(i),
    }
}

impl TasksService {
    /// SEAM (tasks.rs owner): TasksService has no `overlap` / `note_entries` field yet (tasks.rs is not this step's
    /// file). Replace these two with fields built by `svc.get::<..>()` in `TasksService::build`. Until then a private
    /// container builds them: NoteEntriesService only holds the context, but this OverlapService's ActivityService has
    /// no `on_recorded` hooks (auto-watch, webhooks) for the overlap warning rows.
    pub(super) fn overlap_svc(&self) -> Arc<OverlapService> {
        Services::new(self.ctx.clone()).get::<OverlapService>()
    }

    fn note_entries_svc(&self) -> Arc<NoteEntriesService> {
        Services::new(self.ctx.clone()).get::<NoteEntriesService>()
    }

    async fn record_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        agent_id: &str,
        kind: ActivityType,
        payload: Value,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(task.project_id.clone(), kind, obj(payload));
        input.task_id = Some(task.id.clone());
        input.agent_id = Some(agent_id.to_string());
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await
            .map(|_| ())
    }

    /// The task's current assignee when it is another agent that is still live (not stale), else None
    /// (`liveOtherHolder`).
    pub(crate) async fn live_other_holder(
        &self,
        conn: &mut SqliteConnection,
        task: &TasksRow,
        agent_id: &str,
        now_ms: i64,
    ) -> Result<Option<Agent>, AwmError> {
        let Some(held_by) = task.assigned_agent_id.as_deref().filter(|a| *a != agent_id) else {
            return Ok(None);
        };
        Ok(agents_repo::get(conn, held_by)
            .await?
            .map(agent_of)
            .filter(|h| !self.agents.is_stale(h, now_ms)))
    }

    /// Atomically takes a todo / in_progress task for `agent_id` (CONTRACT "Claiming"): allowed when it is
    /// unassigned, already yours, or held by a stale agent; sets the assignee and `in_progress`. A repeat claim that
    /// changes nothing records no activity and emits no events.
    pub async fn claim(&self, id: &str, agent_id: &str) -> Result<TaskDetail, AwmError> {
        Ok(self.claim_with_warnings(id, agent_id).await?.task)
    }

    /// `claim` plus the file-overlap warnings of ALL the task's files (AWM-578): notes and `task.overlap_warned` are
    /// written in the claim's transaction, once per (task pair, file); a repeat claim that changes nothing writes
    /// nothing but still returns the current overlaps.
    pub async fn claim_with_warnings(
        &self,
        id: &str,
        agent_id: &str,
    ) -> Result<ClaimOutcome, AwmError> {
        // The agent checks read through the pool, so they run before the transaction (as in `create`), in Node's
        // order; the task checks run again inside it.
        let cur = {
            let mut c = self.ctx.db.pool().acquire().await?;
            Self::must_get_task(&mut c, id).await?
        };
        self.agents
            .assert_in_project(agent_id, &cur.project_id)
            .await?;
        if cur.status == "done" {
            return Err(AwmError::Conflict("Task is done".into()));
        }
        self.agents.assert_agent_active(agent_id).await?; // CONTRACT "Agent pause and stop"
        let (this, id_c, agent_c) = (self.clone(), id.to_string(), agent_id.to_string());
        let (warnings, parked) = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.claim_in(tx, &id_c, &agent_c).await }))
            .await?;
        self.agents.touch(agent_id).await?;
        Ok(ClaimOutcome {
            task: self.must_get(id, Default::default()).await?,
            warnings,
            parked,
        })
    }

    async fn claim_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        agent_id: &str,
    ) -> Result<(Vec<OverlapWarning>, Vec<TaskParkDetail>), AwmError> {
        let cur = Self::must_get_task(tx.conn(), id).await?;
        let from: Status = parse_enum!(&cur.status)?;
        match from {
            Status::Done => return Err(AwmError::Conflict("Task is done".into())),
            Status::Blocked => {
                return Err(AwmError::Conflict(
                    "Task is blocked; set it to todo or in_progress first".into(),
                ));
            }
            Status::InReview => {
                return Err(AwmError::Conflict(
                    "Task is in review: it waits for a human to approve it or send it back".into(),
                ));
            }
            _ => {}
        }
        si::assert_ready(tx.conn(), id, Some(agent_id), None).await?;
        if let Some(h) = self
            .live_other_holder(tx.conn(), &cur, agent_id, now_ms())
            .await?
        {
            return Err(AwmError::Conflict(format!(
                "Task is held by {} (last seen {})",
                h.name, h.last_seen_at
            )));
        }
        let assignee_changed = cur.assigned_agent_id.as_deref() != Some(agent_id);
        let status_changed = from != Status::InProgress;
        let actor = Actor::agent(agent_id);
        let task = OverlapTask {
            id: cur.id.clone(),
            project_id: cur.project_id.clone(),
            number: cur.number,
            status: from,
        };
        if !assignee_changed && !status_changed {
            let input = WarnFileOverlapsInput {
                write: false,
                ..WarnFileOverlapsInput::new(task, actor)
            };
            let warnings = self.overlap_svc().warn_file_overlaps(tx, input).await?;
            return Ok((warnings, Vec::new()));
        }
        sql::set_claimed(tx.conn(), id, agent_id, &now()).await?;
        let mut parked = Vec::new();
        if assignee_changed {
            // Reaching here with another assignee means live_other_holder found it stale.
            let previous = cur.assigned_agent_id.clone();
            let payload = json!({"previousAgentId": previous, "stale": previous.is_some()});
            self.record_task(tx, &cur, agent_id, ActivityType::TaskClaimed, payload)
                .await?;
            parked = self
                .parks
                .clear_for_task(
                    tx,
                    id,
                    &cur.project_id,
                    Some(agent_id),
                    UnparkReason::TaskClaimed,
                    &actor,
                )
                .await?;
        }
        if status_changed {
            let payload = json!({"from": from, "to": Status::InProgress});
            self.record_task(tx, &cur, agent_id, ActivityType::TaskStatusChanged, payload)
                .await?;
        }
        self.agents.restore_if_working(tx, agent_id).await?; // CONTRACT "Agent cleanup"
        Self::emit_task(
            tx,
            &cur.project_id,
            id,
            Some(Status::InProgress),
            Some(from),
        )
        .await?;
        let task = OverlapTask {
            status: Status::InProgress,
            ..task
        };
        let warnings = self
            .overlap_svc()
            .warn_file_overlaps(tx, WarnFileOverlapsInput::new(task, actor))
            .await?;
        Ok((warnings, parked))
    }

    /// Current file-overlap warnings of the task (read-only; nothing is written).
    pub async fn overlap_warnings(
        &self,
        task_id: &str,
        project_id: &str,
    ) -> Result<Vec<OverlapWarning>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        current_overlap_warnings(&mut c, task_id, project_id).await
    }

    /// The WIP warning for `agent_id` (CONTRACT "Priority and WIP limit"): text when the project's `wipLimit` is > 0
    /// and the agent holds more live in_progress tasks than that, else None. Read-only; the claim route / tool call
    /// it after the claim committed.
    pub async fn wip_warning(&self, agent_id: &str) -> Result<Option<String>, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let limit = self.projects.must_get(&agent.project_id).await?.wip_limit;
        if limit <= 0 {
            return Ok(None);
        }
        let held = {
            let mut c = self.ctx.db.pool().acquire().await?;
            sql::in_progress_of(&mut c, agent_id).await?
        };
        if held.len() as i64 <= limit {
            return Ok(None);
        }
        let listed: Vec<String> = held
            .iter()
            .take(WIP_LIST_MAX)
            .map(|(id, _, title, _)| format!("#{id} '{}'", clip_utf16(title, WIP_TITLE_MAX)))
            .collect();
        let more = if held.len() > WIP_LIST_MAX {
            ", …"
        } else {
            ""
        };
        Ok(Some(format!(
            "WIP limit exceeded: you now have {} tasks in progress (limit {limit}): {}{more}. Finish or release_task \
             one before taking more.",
            held.len(),
            listed.join(", ")
        )))
    }

    /// Gives your task back: unassigns it and moves `in_progress` back to `todo` (`blocked` / `todo` stay). With
    /// `note`, writes it as a note entry (`note.added {entryId}`). Subtasks are left untouched; the task's path
    /// reservations are cleared (`task.paths_released`).
    pub async fn release(
        &self,
        id: &str,
        agent_id: &str,
        note: Option<&str>,
    ) -> Result<ReleaseOutcome, AwmError> {
        Ok(self
            .release_ids(&[id.to_string()], agent_id, note, false)
            .await?
            .remove(0))
    }

    /// `release` on every id (`release_task` with `taskIds`, duplicates dropped) in ONE transaction: all or nothing;
    /// an error names the failing task (`<id>: <message>`).
    pub async fn release_many(
        &self,
        ids: &[String],
        agent_id: &str,
        note: Option<&str>,
    ) -> Result<Vec<ReleaseOutcome>, AwmError> {
        self.release_ids(ids, agent_id, note, true).await
    }

    async fn release_ids(
        &self,
        ids: &[String],
        agent_id: &str,
        note: Option<&str>,
        prefix: bool,
    ) -> Result<Vec<ReleaseOutcome>, AwmError> {
        let mut unique: Vec<String> = Vec::new();
        for id in ids {
            if !unique.contains(id) {
                unique.push(id.clone());
            }
        }
        let (this, agent_c, note_c) =
            (self.clone(), agent_id.to_string(), note.map(str::to_string));
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut out = Vec::new();
                    for id in &unique {
                        let status = this
                            .release_in(tx, id, &agent_c, note_c.as_deref(), None)
                            .await
                            .map_err(|e| if prefix { prefixed(id, e) } else { e })?;
                        out.push(ReleaseOutcome {
                            task_id: id.clone(),
                            status,
                        });
                    }
                    Ok(out)
                })
            })
            .await?;
        self.agents.touch(agent_id).await?;
        Ok(out)
    }

    /// Unassigns every todo task whose assignee has been stale or removed for more than the project's `unassignDays`
    /// at `now_ms`: a normal release attributed to that agent, whose `task.released` also carries
    /// `{reason: 'removed' | 'stale', unassignDays}`. It is no heartbeat of the agent. Returns the task ids; nothing
    /// to release: no writes, no events.
    pub async fn release_abandoned_todos(&self, now_ms: i64) -> Result<Vec<String>, AwmError> {
        let at = iso(DateTime::from_timestamp_millis(now_ms).unwrap_or_default());
        let default_days = i64::from(DEFAULT_UNASSIGN_DAYS);
        {
            let mut c = self.ctx.db.pool().acquire().await?;
            if sql::abandoned_todos(&mut c, default_days, &at)
                .await?
                .is_empty()
            {
                return Ok(Vec::new());
            }
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut out = Vec::new();
                    // Read again inside the transaction: an agent may have come back since.
                    for (id, agent_id, removed, days) in
                        sql::abandoned_todos(tx.conn(), default_days, &at).await?
                    {
                        let reason = if removed { "removed" } else { "stale" };
                        this.release_in(tx, &id, &agent_id, None, Some((reason, days)))
                            .await?;
                        out.push(id);
                    }
                    Ok(out)
                })
            })
            .await
    }

    async fn release_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        agent_id: &str,
        note: Option<&str>,
        auto: Option<(&str, i64)>,
    ) -> Result<Status, AwmError> {
        let cur = Self::must_get_task(tx.conn(), id).await?;
        if agents_repo::get(tx.conn(), agent_id).await?.is_none() {
            return Err(AwmError::not_found("Agent", agent_id, None));
        }
        let from: Status = parse_enum!(&cur.status)?;
        if from == Status::Done {
            return Err(AwmError::Conflict("Task is done".into()));
        }
        if cur.assigned_agent_id.as_deref() != Some(agent_id) {
            return Err(AwmError::Conflict("Task is not assigned to you".into()));
        }
        let to = if from == Status::InProgress {
            Status::Todo
        } else {
            from
        };
        sql::set_released(tx.conn(), id, &enum_str!(&to), &now()).await?;
        let mut payload = json!({"statusFrom": from, "statusTo": to});
        if let Some((reason, days)) = auto {
            payload["reason"] = json!(reason);
            payload["unassignDays"] = json!(days);
        }
        self.record_task(tx, &cur, agent_id, ActivityType::TaskReleased, payload)
            .await?;
        if to != from {
            let payload = json!({"from": from, "to": to});
            self.record_task(tx, &cur, agent_id, ActivityType::TaskStatusChanged, payload)
                .await?;
        }
        if let Some(text) = note.filter(|n| !n.is_empty()) {
            let entry = self
                .note_entries_svc()
                .add(tx, id, text, None, &Actor::agent(agent_id), None)
                .await?;
            let payload = json!({"text": text, "subtaskId": null, "entryId": entry.id});
            self.record_task(tx, &cur, agent_id, ActivityType::NoteAdded, payload)
                .await?;
        }
        self.path_reservations
            .clear_for_task(
                tx,
                id,
                &cur.project_id,
                "task_released",
                &Actor::agent(agent_id),
            )
            .await?;
        self.parks
            .clear_for_task(
                tx,
                id,
                &cur.project_id,
                None,
                UnparkReason::TaskReleased,
                &Actor::agent(agent_id),
            )
            .await?;
        Self::emit_task(tx, &cur.project_id, id, Some(to), Some(from)).await?;
        Ok(to)
    }

    /// Latest handoffs of the project, newest first (`GET /api/projects/:id/handoffs`). NotFound for an unknown
    /// project.
    pub async fn recent_handoffs(
        &self,
        project_id: &str,
        limit: i64,
    ) -> Result<Vec<HandoffBrief>, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::recent_handoffs_on(&mut c, project_id, limit).await
    }

    async fn recent_handoffs_on(
        conn: &mut SqliteConnection,
        project_id: &str,
        limit: i64,
    ) -> Result<Vec<HandoffBrief>, AwmError> {
        task_queries::recent_handoffs(conn, project_id, limit).await
    }

    /// Handoffs of the task's prerequisites (blockedBy order) that have one, at most `limit` (default
    /// CLAIM_DEPENDENCY_HANDOFF_LIMIT), for `claim_task`.
    pub async fn dependency_handoffs(
        &self,
        task_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<HandoffBrief>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        task_queries::dependency_handoffs(
            &mut c,
            task_id,
            limit.unwrap_or(CLAIM_DEPENDENCY_HANDOFF_LIMIT),
        )
        .await
    }

    /// The task's handoff history from its `task.handoff` rows, with the `task.claimed` / `task.released` rows in
    /// between, both oldest first (CONTRACT "Handoff summary", History). NotFound for an unknown or trashed task.
    pub async fn handoff_history(&self, id: &str) -> Result<TaskHandoffHistory, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::must_get_task(&mut c, id).await?;
        let mut handoffs = Vec::new();
        let mut events = Vec::new();
        for r in sql::handoff_activity(&mut c, id).await? {
            if r.r#type != "task.handoff" {
                events.push(TaskHandoffEvent {
                    id: r.id,
                    event_type: if r.r#type == "task.claimed" {
                        HandoffEventType::Claimed
                    } else {
                        HandoffEventType::Released
                    },
                    agent_id: r.agent_id,
                    agent_name: r.agent_name,
                    created_at: r.created_at,
                });
                continue;
            }
            let p: Value = serde_json::from_str(&r.payload).unwrap_or(Value::Null);
            let text = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            let retro = p
                .get("retro")
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value::<Retro>(v.clone()).ok())
                .filter(|v| validate_retro(v).is_ok());
            handoffs.push(TaskHandoff {
                id: r.id,
                agent_id: r.agent_id,
                agent_name: r.agent_name,
                user_name: r.user_name,
                created_at: r.created_at,
                changed: text("changed"),
                files: p
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|f| f.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                remaining: text("remaining"),
                retro,
                lists: serde_json::from_value(p).unwrap_or_default(),
            });
        }
        Ok(TaskHandoffHistory { handoffs, events })
    }

    /// Open tasks `agent_id` may claim (`isTaskClaimableBy`), its own first, then by priority, then board order,
    /// minus `exclude`; and the count of all open (todo / in_progress / blocked, not archived) tasks.
    async fn claimable_for(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        agent_id: &str,
        exclude: Option<&str>,
    ) -> Result<(Vec<TaskWithCounts>, usize), AwmError> {
        let mut rows = sql::open_tasks(conn, project_id).await?;
        let open = rows.len();
        rows.retain(|r| Some(r.id.as_str()) != exclude);
        // One grouped read for all rows (Node `tasksInProject`); one per row made register_agent ~4x slower (AWM-801).
        let tasks = task_queries::tasks_with_counts_in(
            conn,
            &rows,
            awm_db::repo::task_fields::ValuesMode::List,
        )
        .await?;
        let (t, stale_after) = (now_ms(), self.agents.stale_after_ms());
        let (mut own, mut others) = (Vec::new(), Vec::new());
        for task in tasks {
            let claimable = is_task_claimable_by(
                task.status,
                task.is_ready,
                task.assigned_agent_id.as_deref(),
                task.assigned_agent.as_ref(),
                agent_id,
                t,
                stale_after,
            );
            if !claimable {
                continue;
            }
            if task.assigned_agent_id.as_deref() == Some(agent_id) {
                own.push(task);
            } else {
                others.push(task);
            }
        }
        // Stable sorts: equal priorities keep the board order.
        own.sort_by_key(|t| t.priority);
        others.sort_by_key(|t| t.priority);
        own.extend(others);
        Ok((own, open))
    }

    /// Up to `limit` (Node default 3) tasks the agent could claim now (same rule and order as register's claimableTasks), minus
    /// `exclude_task_id`. For the claim_task "held by" answer (`agents.nextReady`). NotFound for an unknown agent.
    pub async fn next_ready(
        &self,
        agent_id: &str,
        exclude_task_id: &str,
        limit: usize,
    ) -> Result<Vec<ReadyRef>, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        let (list, _) = self
            .claimable_for(&mut c, &agent.project_id, agent_id, Some(exclude_task_id))
            .await?;
        Ok(list
            .into_iter()
            .take(limit)
            .map(|t| ReadyRef {
                id: t.id,
                key: t.key,
                title: t.title,
            })
            .collect())
    }

    /// The tasks part of a registration's [`RegisterTail`]: `claimableTasks`, `otherOpenCount`, `recentHandoffs`.
    /// The other lists stay empty until their services fill them in.
    pub async fn register_tail(
        &self,
        agent: &Agent,
        project: &Project,
    ) -> Result<RegisterTail, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let (claimable_tasks, open) = self
            .claimable_for(&mut c, &project.id, &agent.id, None)
            .await?;
        Ok(RegisterTail {
            other_open_count: (open - claimable_tasks.len()) as i64,
            claimable_tasks,
            recent_handoffs: Self::recent_handoffs_on(
                &mut c,
                &project.id,
                REGISTER_HANDOFF_LIMIT as i64,
            )
            .await?,
            // Name lists agents pass back as create_task / list_tasks arguments (Node `register`).
            templates: task_queries::template_names_of(&mut c, &project.id).await?,
            milestones: task_queries::milestone_names_of(&mut c, &project.id).await?,
            labels: task_queries::label_names_of(&mut c, &project.id).await?,
            app_types: task_queries::app_type_names_of(&mut c, &project.id).await?,
            fields: crate::services::fields::FieldsService::live_of_in(&mut c, &project.id)
                .await?
                .into_iter()
                .map(|f| FieldBrief {
                    options: f
                        .field_type
                        .is_choice()
                        .then(|| f.options.into_iter().map(|o| o.name).collect()),
                    name: f.name,
                    field_type: f.field_type,
                    required: f.required,
                })
                .collect(),
            ..RegisterTail::default()
        })
    }

    /// Registers [`Self::register_tail`] as the agents service's register hook (called from `services::eager`),
    /// merged with the messages part (`unread_messages`) and the decisions part (`project_notes`, `decisions`).
    pub fn install_register_tail(
        &self,
        messages: &crate::services::messages::MessagesService,
        decisions: &crate::services::decisions::DecisionsService,
        users: &crate::services::users::UsersService,
    ) {
        let (this, messages, decisions, users) = (
            self.clone(),
            messages.clone(),
            decisions.clone(),
            users.clone(),
        );
        self.agents
            .set_register_tail(Arc::new(move |agent, project| {
                let (this, messages, decisions, users) = (
                    this.clone(),
                    messages.clone(),
                    decisions.clone(),
                    users.clone(),
                );
                Box::pin(async move {
                    let mut tail = this.register_tail(&agent, &project).await?;
                    tail.unread_messages = messages.unread_count(&agent.id).await?;
                    let (notes, decs) = decisions.register_short(&project.id).await?;
                    tail.project_notes = notes;
                    tail.decisions = decs;
                    tail.users = users.active_names().await?;
                    Ok(tail)
                })
            }));
    }
}
