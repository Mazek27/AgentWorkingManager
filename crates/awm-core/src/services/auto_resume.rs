//! Port of `packages/server/src/services/auto-resume.ts`: orphan auto-resume (leader-only scheduler job
//! `orphan-resume`). The server never spawns agents: it hands an orphaned task to the project's `awm worker` slots,
//! which pick orphaned tasks carrying their marker label (CONTRACT "Workers"). For every project with
//! `autoResume.enabled`, a live `in_progress` task held by a stale agent whose `stale_at` is at least `delayMin`
//! minutes old and that was not handed over since that `stale_at`:
//! - attempts (= its `task.auto_resumed` rows) < `maxAttempts`: adds the marker label of a live worker of the project
//!   (when missing), a note entry and `task.auto_resumed {attempt, maxAttempts, labelId, labelAdded, staleAgentId}`;
//!   no live labelled worker = skipped (nothing written, the attempt is not counted);
//! - out of attempts: once per staleness, a note entry, removes the marker labels auto-resume itself added and
//!   records `task.auto_resume_gave_up {attempts, maxAttempts, removedLabelIds}`; the task stays orphaned.
//!
//! Never changes a task's status or assignee and never asks a human. Rows have no agent and no user (shown as "AWM").
//!
//! Labels change through `TasksService::apply_update` (as Node's `tasks.update`), inside the caller's transaction.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::note_entries::NoteEntriesService;
use super::task_events::emit_task_changed;
use super::tasks::TasksService;
use crate::errors::AwmError;
use awm_db::Tx;
use awm_db::repo::auto_resume as repo;
use awm_shared::model_a::{ActivityType, AutoResumeSettings, DEFAULT_AUTO_RESUME};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;

/// What one `run_due` round did (task ids).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AutoResumeRunResult {
    /// Handed to the project's workers (`task.auto_resumed`).
    pub resumed: Vec<String>,
    /// Out of attempts (`task.auto_resume_gave_up`).
    pub gave_up: Vec<String>,
    /// Due, but no live worker with a marker label in the project: nothing written, nothing counted.
    pub skipped: Vec<String>,
}

#[derive(Clone)]
pub struct AutoResumeService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    note_entries: Arc<NoteEntriesService>,
    tasks: Arc<TasksService>,
}

impl Service for AutoResumeService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            note_entries: svc.get::<NoteEntriesService>(),
            tasks: svc.get::<TasksService>(),
        }
    }
}

/// `resolveAutoResume`: the stored JSON over the defaults; anything invalid is the defaults.
fn resolve_auto_resume(stored: &str) -> AutoResumeSettings {
    let mut base = serde_json::to_value(DEFAULT_AUTO_RESUME).unwrap_or_default();
    if let (Some(b), Ok(Value::Object(o))) =
        (base.as_object_mut(), serde_json::from_str::<Value>(stored))
    {
        b.extend(o);
    }
    serde_json::from_value(base).unwrap_or(DEFAULT_AUTO_RESUME)
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

impl AutoResumeService {
    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: &str,
        kind: ActivityType,
        pl: Value,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(project_id, kind, payload(pl));
        input.task_id = Some(task_id.to_string());
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }

    /// `tasks.update(taskId, { labelIds })`: adds `add` and removes `remove` (label ids) through the tasks service
    /// (label rows, `updated_at`, the `task.updated` activity with its `labels` diff and undo data). No-op when
    /// nothing changes.
    async fn change_labels(
        &self,
        tx: &mut Tx<ServerEvent>,
        _project_id: &str,
        task_id: &str,
        add: &[String],
        remove: &[String],
    ) -> Result<(), AwmError> {
        let mut ids: Vec<String> = Vec::new();
        let current = repo::task_labels(tx.conn(), task_id).await?;
        for id in current
            .into_iter()
            .map(|(id, _)| id)
            .chain(add.iter().cloned())
        {
            if !remove.contains(&id) && !ids.contains(&id) {
                ids.push(id);
            }
        }
        let input = serde_json::from_value(json!({ "labelIds": ids }))
            .map_err(|e| AwmError::Internal(e.to_string()))?;
        self.tasks
            .apply_update(tx, task_id, input, &Actor::default(), Map::new())
            .await?;
        Ok(())
    }

    pub async fn run_due(&self, at: DateTime<Utc>) -> Result<AutoResumeRunResult, AwmError> {
        let mut result = AutoResumeRunResult::default();
        let enabled: Vec<(String, AutoResumeSettings)> = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::projects(&mut c)
                .await?
                .into_iter()
                .map(|(id, json)| (id, resolve_auto_resume(&json)))
                .filter(|(_, s)| s.enabled)
                .collect()
        };
        for (project_id, settings) in enabled {
            let (delay_min, max_attempts) = (settings.delay_min, settings.max_attempts);
            let cutoff = crate::util::iso(at - chrono::Duration::minutes(delay_min));
            let due = {
                let mut c = self.ctx.db.pool().acquire().await?;
                repo::due_tasks(&mut c, &project_id, &cutoff, &crate::util::iso(at)).await?
            };
            for (task_id, stale_agent_id, stale_at) in due {
                let (handed_over, attempts, label) = {
                    let mut c = self.ctx.db.pool().acquire().await?;
                    // handed over, waiting for a worker
                    let handed =
                        repo::has_activity_after(&mut c, &task_id, "task.auto_resumed", &stale_at)
                            .await?;
                    if handed {
                        (true, 0, None)
                    } else {
                        let attempts = repo::attempts(&mut c, &task_id).await?;
                        let label = if attempts < max_attempts {
                            repo::worker_label(&mut c, &project_id).await?
                        } else {
                            None
                        };
                        (false, attempts, label)
                    }
                };
                if handed_over {
                    continue;
                }
                if attempts < max_attempts {
                    let Some(label_id) = label else {
                        result.skipped.push(task_id);
                        continue;
                    };
                    let attempt = attempts + 1;
                    let (this, project, task, stale_agent) = (
                        self.clone(),
                        project_id.clone(),
                        task_id.clone(),
                        stale_agent_id.clone(),
                    );
                    self.ctx
                        .mutate(|tx| {
                            Box::pin(async move {
                                let current = repo::task_labels(tx.conn(), &task).await?;
                                let label_added = !current.iter().any(|(id, _)| id == &label_id);
                                if label_added {
                                    this.change_labels(
                                        tx,
                                        &project,
                                        &task,
                                        std::slice::from_ref(&label_id),
                                        &[],
                                    )
                                    .await?;
                                }
                                this.note_entries
                                    .add(
                                        tx,
                                        &task,
                                        &format!("auto-resumed by AWM (attempt {attempt}/{max_attempts})"),
                                        None,
                                        &Actor::default(),
                                        None,
                                    )
                                    .await?;
                                this.record(
                                    tx,
                                    &project,
                                    &task,
                                    ActivityType::TaskAutoResumed,
                                    json!({"attempt": attempt, "maxAttempts": max_attempts, "labelId": label_id, "labelAdded": label_added, "staleAgentId": stale_agent}),
                                )
                                .await?;
                                emit_task_changed(tx, &project, &task, None, None).await
                            })
                        })
                        .await?;
                    result.resumed.push(task_id);
                    continue;
                }
                let gave_up = {
                    let mut c = self.ctx.db.pool().acquire().await?;
                    repo::has_activity_after(
                        &mut c,
                        &task_id,
                        "task.auto_resume_gave_up",
                        &stale_at,
                    )
                    .await?
                };
                if gave_up {
                    continue;
                }
                let (this, project, task) = (self.clone(), project_id.clone(), task_id.clone());
                self.ctx
                    .mutate(|tx| {
                        Box::pin(async move {
                            let added: HashSet<String> = repo::resumed_payloads(tx.conn(), &task)
                                .await?
                                .iter()
                                .filter_map(|p| serde_json::from_str::<Value>(p).ok())
                                .filter(|p| p.get("labelAdded") == Some(&Value::Bool(true)))
                                .filter_map(|p| p.get("labelId")?.as_str().map(str::to_string))
                                .collect();
                            let current = repo::task_labels(tx.conn(), &task).await?;
                            let removed_label_ids: Vec<String> = current
                                .iter()
                                .map(|(id, _)| id.clone())
                                .filter(|id| added.contains(id))
                                .collect();
                            if !removed_label_ids.is_empty() {
                                this.change_labels(tx, &project, &task, &[], &removed_label_ids)
                                    .await?;
                            }
                            this.note_entries
                                .add(
                                    tx,
                                    &task,
                                    &format!(
                                        "auto-resume gave up after {attempts}/{max_attempts} attempts; the task stays orphaned"
                                    ),
                                    None,
                                    &Actor::default(),
                                    None,
                                )
                                .await?;
                            this.record(
                                tx,
                                &project,
                                &task,
                                ActivityType::TaskAutoResumeGaveUp,
                                json!({"attempts": attempts, "maxAttempts": max_attempts, "removedLabelIds": removed_label_ids}),
                            )
                            .await?;
                            emit_task_changed(tx, &project, &task, None, None).await
                        })
                    })
                    .await?;
                result.gave_up.push(task_id);
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
