//! Port of `packages/server/src/services/criteria.ts`: acceptance criteria of a task (add, update, move, remove).
//! Writes bump the task's `updated_at` and emit `task.changed`; they never change the task status. SQL lives in
//! `awm_db::repo::criteria` (+ `repo::tasks::{criteria_of, insert_criterion, set_updated_at}`).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::ordering::{OrderedRow, before_index, plan_move, renumber};
use super::task_events::emit_task_changed;
use super::tasks::{TasksService, obj};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::{criteria as repo, tasks as tasks_repo};
use awm_db::rows::{TaskCriteriaRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    ActivityType, AddCriteriaInput, Criterion, MAX_CRITERIA_PER_TASK, MoveCriterionInput,
    UpdateCriterionInput,
};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};
use std::sync::Arc;

#[derive(Clone)]
pub struct CriteriaService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    tasks: Arc<TasksService>,
}

impl Service for CriteriaService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            tasks: svc.get::<TasksService>(),
        }
    }
}

fn to_criterion(c: TaskCriteriaRow) -> Criterion {
    Criterion {
        id: c.id,
        task_id: c.task_id,
        text: c.text,
        done: c.done,
        position: c.position,
        created_at: c.created_at,
        updated_at: c.updated_at,
    }
}

#[derive(Clone)]
struct PosRow(String, i64);
impl OrderedRow for PosRow {
    fn id(&self) -> &str {
        &self.0
    }
    fn position(&self) -> i64 {
        self.1
    }
}

/// A criterion of a live task (a deleted task reports the task's NotFound).
async fn must_get_with_task(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<(TaskCriteriaRow, TasksRow), AwmError> {
    let c = repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Criterion", id, None))?;
    let task = TasksService::must_get_task(conn, &c.task_id).await?;
    Ok((c, task))
}

impl CriteriaService {
    /// The task's criteria in checklist order (whether the task is live is up to the caller).
    pub async fn list_of(&self, task_id: &str) -> Result<Vec<Criterion>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(tasks_repo::criteria_of(&mut conn, task_id)
            .await?
            .into_iter()
            .map(to_criterion)
            .collect())
    }

    /// One criterion of a live task (NotFound when unknown or its task is deleted).
    pub async fn get(&self, id: &str) -> Result<Criterion, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(to_criterion(must_get_with_task(&mut conn, id).await?.0))
    }

    /// Bumps the task's `updated_at` and emits `task.changed` with its (unchanged) status.
    async fn bump(tx: &mut Tx<ServerEvent>, task: &TasksRow, ts: &str) -> Result<(), AwmError> {
        tasks_repo::set_updated_at(tx.conn(), &task.id, ts).await?;
        emit_task_changed(tx, &task.project_id, &task.id, None, None).await
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
        ty: ActivityType,
        payload: Map<String, Value>,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(task.project_id.as_str(), ty, payload);
        input.task_id = Some(task.id.clone());
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }

    /// Appends unticked criteria after the last one; over `MAX_CRITERIA_PER_TASK` -> Conflict (nothing written).
    pub async fn add(
        &self,
        task_id: &str,
        input: AddCriteriaInput,
        actor: &Actor,
    ) -> Result<Vec<Criterion>, AwmError> {
        let (this, task_id_s, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let created = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let task = TasksService::must_get_task(tx.conn(), &task_id_s).await?;
                    let existing = repo::count(tx.conn(), &task_id_s).await?;
                    if existing as usize + input.texts.len() > MAX_CRITERIA_PER_TASK {
                        return Err(AwmError::Conflict(format!(
                            "Too many acceptance criteria: max {MAX_CRITERIA_PER_TASK} per task (the task has {existing})"
                        )));
                    }
                    let ts = now();
                    let max_pos = repo::max_position(tx.conn(), &task_id_s).await?;
                    let mut out = Vec::new();
                    for (i, text) in input.texts.iter().enumerate() {
                        let row = TaskCriteriaRow {
                            id: new_id(),
                            task_id: task_id_s.clone(),
                            text: text.clone(),
                            done: false,
                            position: max_pos + i as i64 + 1,
                            created_at: ts.clone(),
                            updated_at: ts.clone(),
                        };
                        tasks_repo::insert_criterion(tx.conn(), &row).await?;
                        let p = obj(json!({"criterionId": row.id, "text": text}));
                        this.record(tx, &task, &actor_c, ActivityType::CriterionAdded, p)
                            .await?;
                        out.push(to_criterion(row));
                    }
                    Self::bump(tx, &task, &ts).await?;
                    Ok(out)
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(created)
    }

    /// Ticks / unticks a criterion or edits its text; an unchanged value records nothing.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateCriterionInput,
        actor: &Actor,
    ) -> Result<Criterion, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.update_in(tx, &id_s, &input, &actor_c).await }))
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    /// Ticks / unticks several criteria of one task in one transaction (MCP `criterionIds` / `criteriaDone`); with
    /// `task_id` they must be that task's. All or nothing.
    pub async fn set_done_many(
        &self,
        ids: &[String],
        done: bool,
        task_id: Option<&str>,
        actor: &Actor,
    ) -> Result<Vec<Criterion>, AwmError> {
        let (this, ids_c, actor_c) = (self.clone(), ids.to_vec(), actor.clone());
        let task_id = task_id.map(str::to_owned);
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let input = UpdateCriterionInput {
                        text: None,
                        done: Some(done),
                    };
                    let mut out: Vec<Criterion> = Vec::with_capacity(ids_c.len());
                    for id in &ids_c {
                        let c = this.update_in(tx, id, &input, &actor_c).await?;
                        let expected = task_id
                            .as_deref()
                            .or(out.first().map(|f| f.task_id.as_str()));
                        if expected.is_some_and(|t| t != c.task_id) {
                            return Err(AwmError::InvalidInput(format!(
                                "Criterion {id} belongs to another task; all ids must belong to one task"
                            )));
                        }
                        out.push(c);
                    }
                    Ok(out)
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: &UpdateCriterionInput,
        actor: &Actor,
    ) -> Result<Criterion, AwmError> {
        let (c, task) = must_get_with_task(tx.conn(), id).await?;
        let mut changed = Vec::new();
        let mut before = Map::new();
        let new_text = input.text.as_deref().filter(|t| *t != c.text);
        if new_text.is_some() {
            changed.push("text");
            before.insert("text".into(), json!(c.text));
        }
        let new_done = input.done.filter(|d| *d != c.done);
        if new_done.is_some() {
            changed.push("done");
            before.insert("done".into(), json!(c.done));
        }
        if changed.is_empty() {
            return Ok(to_criterion(c));
        }
        let ts = now();
        repo::update(tx.conn(), id, new_text, new_done, &ts).await?;
        let row = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Criterion", id, None))?;
        let p = obj(
            json!({"criterionId": id, "text": row.text, "changed": changed,
            "done": row.done, "before": before}),
        );
        self.record(tx, &task, actor, ActivityType::CriterionUpdated, p)
            .await?;
        Self::bump(tx, &task, &ts).await?;
        Ok(to_criterion(row))
    }

    /// Moves the criterion in front of sibling `before_id` (CONTRACT "Reordering"); null / omitted or stale -> end.
    /// Renumbers the task's criteria 1..N and records `criterion.updated {changed: ['position'], from, to}`. A
    /// no-op move writes and emits nothing.
    pub async fn move_to(
        &self,
        id: &str,
        input: MoveCriterionInput,
        actor: &Actor,
    ) -> Result<Criterion, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (c, task) = must_get_with_task(tx.conn(), &id_s).await?;
                    let rows: Vec<PosRow> = repo::positions(tx.conn(), &task.id)
                        .await?
                        .into_iter()
                        .map(|(i, p)| PosRow(i, p))
                        .collect();
                    let before = input.before_id.clone().flatten();
                    let Some(plan) = plan_move(&rows, &id_s, |rest| {
                        before_index(rest, before.as_deref(), |_| true)
                    }) else {
                        return Ok(to_criterion(c));
                    };
                    if plan.to == plan.from {
                        return Ok(to_criterion(c));
                    }
                    let ts = now();
                    for r in renumber(&plan.next) {
                        repo::set_position(tx.conn(), &r.id, r.new).await?;
                    }
                    repo::set_updated_at(tx.conn(), &id_s, &ts).await?;
                    let row = repo::get(tx.conn(), &id_s)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Criterion", &id_s, None))?;
                    let p = obj(json!({"criterionId": id_s, "text": row.text,
                        "changed": ["position"], "from": plan.from + 1, "to": plan.to + 1}));
                    this.record(tx, &task, &actor_c, ActivityType::CriterionUpdated, p)
                        .await?;
                    Self::bump(tx, &task, &ts).await?;
                    Ok(to_criterion(row))
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    /// Deletes the criterion for good (no trash); records `criterion.removed` with its text.
    pub async fn remove(&self, id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (c, task) = must_get_with_task(tx.conn(), &id_s).await?;
                    repo::delete(tx.conn(), &id_s, &task.id).await?;
                    let p = obj(json!({"criterionId": id_s, "text": c.text, "done": c.done}));
                    this.record(tx, &task, &actor_c, ActivityType::CriterionRemoved, p)
                        .await?;
                    Self::bump(tx, &task, &now()).await
                })
            })
            .await?;
        self.tasks.touch(actor).await
    }
}

#[cfg(test)]
mod tests;
