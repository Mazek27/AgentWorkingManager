//! Port of `packages/server/src/services/subtasks.ts`: add, update (status / title / notes / position / estimate /
//! model / links / effort), move, delete, restore and sync of a task's subtasks. SQL lives in
//! `awm_db::repo::subtasks` (+ `repo::tasks::{insert_subtask, subtasks_of}`).
//!
//! STAND-INs left: `merge_files` / `merge_commits` / `root_paths_of` / `assert_ready` /
//! `to_subtask` are the ones of `tasks/standins.rs`.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agent_parks::AgentParksService;
use super::budget::BudgetService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::links;
use super::note_versions::{NoteTarget, NoteVersionsService, undo_data};
use super::ordering::{OrderedRow, before_index, old_positions, plan_move, renumber};
use super::replay::{is_stale_replay, subtask_stamp};
use super::task_events::emit_task_changed;
use super::tasks::standins::{assert_ready, merge_commits, merge_files, root_paths_of, to_subtask};
use super::tasks::{GetTaskOptions, TasksService, obj};
use crate::errors::{AwmError, DELETED_SUBTASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::{subtasks as repo, tasks as tasks_repo};
use awm_db::rows::{SubtasksRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{ActivityType, Effort, Links, Status, Subtask, SubtaskStatus};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_c::{
    AddSubtasksInput, MoveSubtaskInput, SubtaskSpec, SyncSubtaskItem, SyncSubtasksInput,
    UpdateSubtaskInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::DateTime;
use serde_json::{Map, Value, json};
use std::sync::Arc;

/// Options of `update` / `sync`: `at` is the original time of a replayed hook write (CONTRACT "Original timestamp").
#[derive(Debug, Clone, Default)]
pub struct SubtaskOpts {
    pub at: Option<String>,
}

#[derive(Clone)]
pub struct SubtasksService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    tasks: Arc<TasksService>,
    note_versions: Arc<NoteVersionsService>,
    budget: Arc<BudgetService>,
    parks: Arc<AgentParksService>,
}

impl Service for SubtasksService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            tasks: svc.get::<TasksService>(),
            note_versions: svc.get::<NoteVersionsService>(),
            budget: svc.get::<BudgetService>(),
            parks: svc.get::<AgentParksService>(),
        }
    }
}

// --- pure helpers

fn millis(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// A replayed `subtask.status_changed` row is dated by its original time and carries `recordedAt`.
fn status_row_date(at: Option<&str>, ts: &str) -> (Option<String>, Option<String>) {
    match at {
        Some(a) => (Some(a.to_string()), Some(ts.to_string())),
        None => (None, None),
    }
}

/// The stored text of a serde enum value.
macro_rules! json_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

fn status_str(s: SubtaskStatus) -> String {
    serde_json::to_value(s)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_string($v).map_err(|e| AwmError::Internal(e.to_string()))
    };
}

/// `diffLinks` as the payload objects `(added, removed)`.
fn diff_links(prev: (&[String], &[String]), next: (&[String], &[String])) -> (Value, Value) {
    let l = |(files, commits): (&[String], &[String])| Links {
        files: files.to_vec(),
        commits: commits.to_vec(),
    };
    let (added, removed) = links::diff_links(&l(prev), &l(next));
    (json!(added), json!(removed))
}

/// The subtask as the `cur` object of `undo_data` (camelCase keys, as the Node row).
fn cur_of(sub: &Subtask) -> Map<String, Value> {
    match serde_json::to_value(sub) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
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

fn spec_of(
    s: &SubtaskSpec,
) -> (
    String,
    Option<awm_shared::model_a::Estimate>,
    Option<awm_shared::model_a::SubtaskModel>,
) {
    match s {
        SubtaskSpec::Title(t) => (t.clone(), None, None),
        SubtaskSpec::Full(f) => (f.title.clone(), f.estimate, f.model),
    }
}

// --- reads shared by the writes

/// The live task; a trashed one is NotFound with the restore hint.
async fn must_get_task(conn: &mut SqliteConnection, id: &str) -> Result<TasksRow, AwmError> {
    TasksService::must_get_task(conn, id).await
}

/// A live subtask of a live task (a deleted parent reports the task's NotFound first).
async fn must_get_with_task(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<(SubtasksRow, TasksRow), AwmError> {
    let sub = repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Subtask", id, None))?;
    let task = must_get_task(conn, &sub.task_id).await?;
    if sub.deleted_at.is_some() {
        return Err(AwmError::not_found(
            "Subtask",
            id,
            Some(DELETED_SUBTASK_HINT),
        ));
    }
    Ok((sub, task))
}

/// When the subtask's status last changed: its newest `subtask.status_changed` row, else its `created_at`.
async fn last_status_change_at(
    conn: &mut SqliteConnection,
    sub: &SubtasksRow,
) -> Result<String, AwmError> {
    let m = repo::last_status_change_at(conn, &sub.task_id, &sub.id).await?;
    Ok(match m {
        Some(m) if millis(&m) > millis(&sub.created_at) => m,
        _ => sub.created_at.clone(),
    })
}

/// A replayed status older than the subtask's last status change (false for a live write).
async fn is_stale_status(
    conn: &mut SqliteConnection,
    sub: &SubtasksRow,
    at: Option<&str>,
) -> Result<bool, AwmError> {
    if at.is_none() {
        return Ok(false);
    }
    let changed = last_status_change_at(conn, sub).await?;
    Ok(is_stale_replay(&changed, at))
}

fn changed_event(project_id: &str, task_id: &str, subtask_id: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, project_id);
    e.task_id = Some(task_id.to_string());
    e.subtask_id = Some(subtask_id.to_string());
    e
}

impl SubtasksService {
    /// The subtask row as an entity, deleted ones included (callers check `deleted_at`).
    pub async fn get(&self, id: &str) -> Result<Option<Subtask>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        match repo::get(&mut conn, id).await? {
            Some(r) => Ok(Some(to_subtask(r)?)),
            None => Ok(None),
        }
    }

    /// Records one activity row of a subtask of `task`.
    #[allow(clippy::too_many_arguments)]
    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        subtask_id: &str,
        actor: &Actor,
        activity_type: ActivityType,
        payload: Map<String, Value>,
        created_at: Option<String>,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(task.project_id.as_str(), activity_type, payload);
        input.task_id = Some(task.id.clone());
        input.subtask_id = Some(subtask_id.to_string());
        input.agent_id = actor.agent_id.clone();
        input.created_at = created_at;
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }

    /// CONTRACT status rule: a subtask status change on a `todo` parent promotes it to `in_progress`. An agent actor on
    /// a not-ready task gets Conflict, rolling back the caller's transaction.
    async fn promote_parent(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
        ts: &str,
    ) -> Result<(), AwmError> {
        if task.status != "todo" {
            return Ok(());
        }
        assert_ready(tx.conn(), &task.id, actor.agent_id.as_deref(), None).await?;
        repo::promote_task(tx.conn(), &task.id, ts).await?;
        let mut input = RecordActivityInput::new(
            task.project_id.as_str(),
            ActivityType::TaskStatusChanged,
            obj(json!({"from": "todo", "to": "in_progress"})),
        );
        input.task_id = Some(task.id.clone());
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        emit_task_changed(
            tx,
            &task.project_id,
            &task.id,
            Some(Status::InProgress),
            Some(Status::Todo),
        )
        .await
    }

    /// Appends after the current last subtask; returns the created rows.
    pub async fn add(
        &self,
        task_id: &str,
        input: AddSubtasksInput,
        actor: &Actor,
    ) -> Result<Vec<Subtask>, AwmError> {
        let (this, task_id_s, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let created = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let task = must_get_task(tx.conn(), &task_id_s).await?;
                    let ts = now();
                    let max_pos = repo::max_position(tx.conn(), &task_id_s).await?;
                    let mut out = Vec::new();
                    for (i, spec) in input.titles.iter().enumerate() {
                        let (title, estimate, model) = spec_of(spec);
                        let row = SubtasksRow {
                            id: new_id(),
                            task_id: task_id_s.clone(),
                            title: title.clone(),
                            status: "todo".into(),
                            notes: None,
                            position: max_pos + i as i64 + 1,
                            created_at: ts.clone(),
                            updated_at: ts.clone(),
                            files: "[]".into(),
                            commits: "[]".into(),
                            deleted_at: None,
                            effort: None,
                            estimate: estimate.as_ref().map(|v| to_json!(v)).transpose()?,
                            model: model.as_ref().map(|m| json_str!(m)),
                        };
                        tasks_repo::insert_subtask(tx.conn(), &row).await?;
                        let mut payload = obj(json!({"title": title, "status": row.status}));
                        if let Some(e) = &estimate {
                            payload.insert("estimate".into(), json!(e));
                        }
                        if let Some(m) = &model {
                            payload.insert("model".into(), json!(m));
                        }
                        this.record(
                            tx,
                            &task,
                            &row.id,
                            &actor_c,
                            ActivityType::SubtaskCreated,
                            payload,
                            None,
                        )
                        .await?;
                        tx.emit(changed_event(&task.project_id, &task.id, &row.id));
                        out.push(to_subtask(row)?);
                    }
                    Ok(out)
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(created)
    }

    /// A status change promotes a `todo` parent task to `in_progress` (CONTRACT status rules). `files` / `commits`
    /// REPLACE the subtask's links (`links.changed`; bumps the task, never promotes it). `effort` REPLACES the
    /// measured effort, stamped with `measuredAt` = now and the actor's agent (`Some(None)` clears): its own
    /// `subtask.updated {changed: ['effort'], effort}` row, never a status change; a new measurement evaluates the
    /// task's budget. `opts.at` (a replayed hook write): a status change is skipped when the subtask's status changed
    /// after that time; the other fields still apply; an applied status row is dated `at`; `updatedAt` becomes `at`
    /// (never earlier than before).
    pub async fn update(
        &self,
        id: &str,
        input: UpdateSubtaskInput,
        actor: &Actor,
        opts: SubtaskOpts,
    ) -> Result<Subtask, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.update_in(tx, &id_s, input, &actor_c, opts).await })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    /// The same change on several subtasks of one task, in one transaction (MCP `subtaskIds`); with `start_next`
    /// the next `todo` step (by position after the last of them, else the first) goes `in_progress` in the same
    /// transaction and is returned second.
    pub async fn update_many(
        &self,
        ids: &[String],
        input: UpdateSubtaskInput,
        start_next: bool,
        actor: &Actor,
    ) -> Result<(Vec<Subtask>, Option<Subtask>), AwmError> {
        let (this, ids_c, actor_c) = (self.clone(), ids.to_vec(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut out: Vec<Subtask> = Vec::with_capacity(ids_c.len());
                    for id in &ids_c {
                        let s = this
                            .update_in(tx, id, input.clone(), &actor_c, SubtaskOpts::default())
                            .await?;
                        if out.first().is_some_and(|f| f.task_id != s.task_id) {
                            return Err(AwmError::InvalidInput(
                                "subtaskIds must all belong to one task".into(),
                            ));
                        }
                        out.push(s);
                    }
                    let mut started = None;
                    if let (true, Some(last)) = (start_next, out.iter().max_by_key(|s| s.position))
                    {
                        let rows = tasks_repo::subtasks_of(tx.conn(), &last.task_id).await?;
                        let at = rows
                            .iter()
                            .position(|r| r.id == last.id)
                            .map_or(0, |i| i + 1);
                        let next = rows[at..]
                            .iter()
                            .chain(&rows[..at])
                            .find(|r| r.status == "todo")
                            .map(|r| r.id.clone());
                        if let Some(id) = next {
                            // Only the status: the other fields belong to the finished step.
                            let start = UpdateSubtaskInput {
                                status: Some(SubtaskStatus::InProgress),
                                title: None,
                                notes: None,
                                position: None,
                                files: None,
                                commits: None,
                                effort: None,
                                estimate: None,
                                model: None,
                            };
                            started = Some(
                                this.update_in(tx, &id, start, &actor_c, SubtaskOpts::default())
                                    .await?,
                            );
                        }
                    }
                    Ok((out, started))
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
        input: UpdateSubtaskInput,
        actor: &Actor,
        opts: SubtaskOpts,
    ) -> Result<Subtask, AwmError> {
        let at = opts.at.as_deref();
        let (row, task) = must_get_with_task(tx.conn(), id).await?;
        let sub = to_subtask(row.clone())?;
        let mut next = row.clone();
        let mut changed: Vec<&'static str> = Vec::new();
        // PATCHABLE order: title, notes, position, estimate, model.
        if let Some(t) = &input.title
            && *t != sub.title
        {
            next.title = t.clone();
            changed.push("title");
        }
        if let Some(n) = &input.notes
            && *n != sub.notes
        {
            next.notes = n.clone();
            changed.push("notes");
        }
        if let Some(p) = input.position
            && p != sub.position
        {
            next.position = p;
            changed.push("position");
        }
        // An estimate object never equals the stored one by identity (Node `!==`): any given value is a change.
        if let Some(e) = &input.estimate
            && (e.is_some() || sub.estimate.is_some())
        {
            next.estimate = e.as_ref().map(|v| to_json!(v)).transpose()?;
            changed.push("estimate");
        }
        if let Some(m) = &input.model
            && *m != sub.model
        {
            next.model = m.as_ref().map(|m| json_str!(m));
            changed.push("model");
        }
        // A replayed status older than the subtask's last status change would roll back newer live state.
        let status_changed = match input.status {
            Some(s) if s != sub.status => !is_stale_status(tx.conn(), &row, at).await?,
            _ => false,
        };
        let prev_links = (sub.files.clone(), sub.commits.clone());
        let mut next_links = prev_links.clone();
        if input.files.is_some() || input.commits.is_some() {
            let roots = root_paths_of(tx.conn(), &task.project_id).await?;
            if let Some(f) = &input.files {
                next_links.0 = merge_files(&[], f, &roots);
            }
            if let Some(c) = &input.commits {
                next_links.1 = merge_commits(&[], c);
            }
        }
        let (added, removed) = diff_links(
            (&prev_links.0, &prev_links.1),
            (&next_links.0, &next_links.1),
        );
        let is_empty = |v: &Value| {
            v["files"].as_array().is_some_and(Vec::is_empty)
                && v["commits"].as_array().is_some_and(Vec::is_empty)
        };
        let links_changed = !is_empty(&added) || !is_empty(&removed);
        // A measurement always replaces (a new measuredAt); clearing an unmeasured subtask is a no-op.
        let effort_changed =
            matches!(&input.effort, Some(e) if e.is_some() || sub.effort.is_some());
        if changed.is_empty() && !status_changed && !links_changed && !effort_changed {
            return Ok(sub);
        }
        // Notes history: keep the text being replaced or cleared (no-op when it was empty).
        let notes_version_id = if changed.contains(&"notes") {
            self.note_versions
                .snapshot(
                    tx,
                    NoteTarget {
                        task_id: &task.id,
                        subtask_id: Some(id),
                    },
                    sub.notes.as_deref(),
                    actor,
                )
                .await?
        } else {
            None
        };

        let ts = now();
        let effort: Option<Effort> = input.effort.clone().flatten().map(|e| Effort {
            input: e,
            measured_at: ts.clone(),
            agent_id: actor.agent_id.clone(),
        });
        if status_changed && let Some(s) = input.status {
            next.status = status_str(s);
        }
        if links_changed {
            next.files = to_json!(&next_links.0)?;
            next.commits = to_json!(&next_links.1)?;
        }
        if effort_changed {
            next.effort = effort.as_ref().map(|v| to_json!(v)).transpose()?;
        }
        next.updated_at = subtask_stamp(&sub.updated_at, at, &ts);
        repo::write(tx.conn(), &next).await?;

        if status_changed {
            let (created_at, recorded_at) = status_row_date(at, &ts);
            let mut p = obj(json!({"from": row.status, "to": next.status}));
            if let Some(r) = recorded_at {
                p.insert("recordedAt".into(), json!(r));
            }
            self.record(
                tx,
                &task,
                id,
                actor,
                ActivityType::SubtaskStatusChanged,
                p,
                created_at,
            )
            .await?;
        }
        if links_changed {
            let p = obj(json!({
                "subtaskId": id,
                "added": added,
                "removed": removed,
                "before": {"files": prev_links.0, "commits": prev_links.1},
            }));
            self.record(tx, &task, id, actor, ActivityType::LinksChanged, p, None)
                .await?;
            tasks_repo::set_updated_at(tx.conn(), &task.id, &ts).await?;
            emit_task_changed(tx, &task.project_id, &task.id, None, None).await?;
        }
        if !changed.is_empty() {
            // Time travel undoes the row with the replaced values (`undo_data`).
            let mut p = obj(json!({"changed": changed}));
            p.extend(undo_data(
                &cur_of(&sub),
                &changed,
                notes_version_id.as_deref(),
            ));
            self.record(tx, &task, id, actor, ActivityType::SubtaskUpdated, p, None)
                .await?;
        }
        // Measurement metadata: not tracked by time travel, so no undo data.
        if effort_changed {
            let p = obj(json!({"changed": ["effort"], "effort": effort}));
            self.record(tx, &task, id, actor, ActivityType::SubtaskUpdated, p, None)
                .await?;
        }
        // Budget warnings: only notes + activity, never a pause, question or status change.
        if effort_changed && effort.is_some() {
            self.budget
                .evaluate_task_budget(tx, &task.id, actor)
                .await?;
        }
        tx.emit(changed_event(&task.project_id, &task.id, id));
        if status_changed {
            self.promote_parent(tx, &task, actor, &ts).await?;
        }
        let updated = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Subtask", id, None))?;
        to_subtask(updated)
    }

    /// Moves the subtask in front of sibling `before_id` (CONTRACT "Reordering"); `None` or stale (unknown, itself,
    /// another task) -> end. Renumbers the task's subtasks 1..N and records `subtask.updated {changed: ['position'],
    /// from, to, positions}` (1-based). Never changes a status or promotes the parent.
    pub async fn move_to(
        &self,
        id: &str,
        input: MoveSubtaskInput,
        actor: &Actor,
    ) -> Result<Subtask, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (sub, task) = must_get_with_task(tx.conn(), &id_s).await?;
                    let rows: Vec<PosRow> = repo::positions(tx.conn(), &task.id)
                        .await?
                        .into_iter()
                        .map(|(i, p)| PosRow(i, p))
                        .collect();
                    let before = input.before_id.clone().flatten();
                    let Some(plan) = plan_move(&rows, &id_s, |rest| {
                        before_index(rest, before.as_deref(), |_| true)
                    }) else {
                        return to_subtask(sub);
                    };
                    if plan.to == plan.from {
                        return to_subtask(sub);
                    }
                    // Old positions of every renumbered row (siblings included): time travel undoes the move.
                    let rewritten = renumber(&plan.next);
                    for r in &rewritten {
                        repo::set_position(tx.conn(), &r.id, r.new).await?;
                    }
                    repo::set_updated_at(tx.conn(), &id_s, &now()).await?;
                    let p = obj(json!({
                        "changed": ["position"],
                        "from": plan.from + 1,
                        "to": plan.to + 1,
                        "positions": old_positions(&rewritten),
                    }));
                    this.record(
                        tx,
                        &task,
                        &id_s,
                        &actor_c,
                        ActivityType::SubtaskUpdated,
                        p,
                        None,
                    )
                    .await?;
                    tx.emit(changed_event(&task.project_id, &task.id, &id_s));
                    let row = repo::get(tx.conn(), &id_s)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Subtask", &id_s, None))?;
                    to_subtask(row)
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    /// Moves the subtask to the trash (CONTRACT "Soft delete"): sets `deleted_at`, bumps the task's `updated_at`,
    /// records `subtask.deleted {title}`. Never a status change (no parent promotion).
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (sub, task) = must_get_with_task(tx.conn(), &id_s).await?;
                    let ts = now();
                    repo::set_deleted_at(tx.conn(), &id_s, Some(&ts)).await?;
                    tasks_repo::set_updated_at(tx.conn(), &task.id, &ts).await?;
                    let p = obj(json!({"title": sub.title}));
                    this.record(
                        tx,
                        &task,
                        &id_s,
                        &actor_c,
                        ActivityType::SubtaskDeleted,
                        p,
                        None,
                    )
                    .await?;
                    this.parks
                        .clear_for_subtask(tx, &task.id, &id_s, &task.project_id, &actor_c)
                        .await?;
                    tx.emit(changed_event(&task.project_id, &task.id, &id_s));
                    emit_task_changed(tx, &task.project_id, &task.id, None, None).await
                })
            })
            .await?;
        self.tasks.touch(actor).await
    }

    /// Brings a deleted subtask back (same position, status and notes). Missing -> NotFound; parent task deleted ->
    /// Conflict (restore the task first); not deleted -> Conflict. Records `subtask.restored {title}`; never promotes
    /// the parent.
    pub async fn restore(&self, id: &str, actor: &Actor) -> Result<Subtask, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let sub = repo::get(tx.conn(), &id_s)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Subtask", &id_s, None))?;
                    let task = tasks_repo::get(tx.conn(), &sub.task_id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Task", &sub.task_id, None))?;
                    if task.deleted_at.is_some() {
                        return Err(AwmError::Conflict(
                            "Parent task is deleted; restore the task first".into(),
                        ));
                    }
                    if sub.deleted_at.is_none() {
                        return Err(AwmError::Conflict("Subtask is not deleted".into()));
                    }
                    let ts = now();
                    repo::set_deleted_at(tx.conn(), &id_s, None).await?;
                    tasks_repo::set_updated_at(tx.conn(), &task.id, &ts).await?;
                    let p = obj(json!({"title": sub.title}));
                    this.record(
                        tx,
                        &task,
                        &id_s,
                        &actor_c,
                        ActivityType::SubtaskRestored,
                        p,
                        None,
                    )
                    .await?;
                    tx.emit(changed_event(&task.project_id, &task.id, &id_s));
                    emit_task_changed(tx, &task.project_id, &task.id, None, None).await?;
                    let row = repo::get(tx.conn(), &id_s)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Subtask", &id_s, None))?;
                    to_subtask(row)
                })
            })
            .await?;
        self.tasks.touch(actor).await?;
        Ok(result)
    }

    /// Mirrors a todo list onto the task's subtasks in one transaction (CONTRACT "Subtask sync"): items match
    /// existing live subtasks by trimmed, case-sensitive title in order (each subtask matches at most once); matched
    /// rows get their model / status updated, unmatched items are appended in item order, and unmatched subtasks are
    /// moved to the trash only with `prune`. A no-op sync writes nothing and emits nothing. `opts.at` (a replayed hook
    /// write): per matched subtask, a status change is skipped when its status changed after `at` (a `model` change
    /// when the subtask changed at all after `at`); status rows are dated `at`; written and created rows get
    /// `updated_at` = `at` (never earlier than before) instead of now.
    pub async fn sync(
        &self,
        task_id: &str,
        input: SyncSubtasksInput,
        actor: &Actor,
        opts: SubtaskOpts,
    ) -> Result<TaskDetail, AwmError> {
        let (this, id_s, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.sync_in(tx, &id_s, input, &actor_c, opts).await })
            })
            .await?;
        self.tasks.touch(actor).await?;
        self.tasks
            .must_get(task_id, GetTaskOptions::default())
            .await
    }

    async fn sync_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: SyncSubtasksInput,
        actor: &Actor,
        opts: SubtaskOpts,
    ) -> Result<(), AwmError> {
        let at = opts.at.as_deref();
        let task = must_get_task(tx.conn(), task_id).await?;
        let ts = now();
        let existing = tasks_repo::subtasks_of(tx.conn(), task_id).await?;
        let mut unmatched: Vec<bool> = vec![true; existing.len()];
        let mut to_create: Vec<SyncSubtaskItem> = Vec::new();
        let mut changed_rows = 0;
        let mut status_changed = false;

        for item in &input.items {
            let title = item.title.trim().to_string();
            if title.is_empty() {
                continue;
            }
            let Some(i) = existing
                .iter()
                .enumerate()
                .position(|(i, s)| unmatched[i] && s.title.trim() == title)
            else {
                to_create.push(SyncSubtaskItem {
                    title,
                    status: item.status,
                    model: item.model,
                });
                continue;
            };
            unmatched[i] = false;
            let m = &existing[i];
            let m_sub = to_subtask(m.clone())?;
            let mut row = m.clone();
            // A model given for a matched step is applied (never cleared by omission).
            if let Some(model) = item.model
                && Some(model) != m_sub.model
                && !is_stale_replay(&m.updated_at, at)
            {
                row.model = Some(json_str!(&model));
                row.updated_at = subtask_stamp(&m.updated_at, at, &ts);
                repo::write(tx.conn(), &row).await?;
                let mut p = obj(json!({"changed": ["model"]}));
                p.extend(undo_data(&cur_of(&m_sub), &["model"], None));
                self.record(
                    tx,
                    &task,
                    &m.id,
                    actor,
                    ActivityType::SubtaskUpdated,
                    p,
                    None,
                )
                .await?;
                tx.emit(changed_event(&task.project_id, task_id, &m.id));
                changed_rows += 1;
            }
            // Same status, or a replayed status older than the subtask's last status change: nothing to write.
            if m_sub.status == item.status || is_stale_status(tx.conn(), m, at).await? {
                continue;
            }
            row.status = status_str(item.status);
            row.updated_at = subtask_stamp(&m.updated_at, at, &ts);
            repo::write(tx.conn(), &row).await?;
            let (created_at, recorded_at) = status_row_date(at, &ts);
            let mut p = obj(json!({"from": m.status, "to": row.status}));
            if let Some(r) = recorded_at {
                p.insert("recordedAt".into(), json!(r));
            }
            self.record(
                tx,
                &task,
                &m.id,
                actor,
                ActivityType::SubtaskStatusChanged,
                p,
                created_at,
            )
            .await?;
            tx.emit(changed_event(&task.project_id, task_id, &m.id));
            changed_rows += 1;
            status_changed = true;
        }

        // Trashed subtasks keep their slot: new rows go after every row, deleted ones included.
        let max_pos = repo::max_position(tx.conn(), task_id).await?;
        // A replayed sync dates the rows it creates by its original time.
        let created = at.map_or_else(|| ts.clone(), str::to_string);
        for (i, item) in to_create.iter().enumerate() {
            let row = SubtasksRow {
                id: new_id(),
                task_id: task_id.to_string(),
                title: item.title.clone(),
                status: status_str(item.status),
                notes: None,
                position: max_pos + i as i64 + 1,
                created_at: created.clone(),
                updated_at: created.clone(),
                files: "[]".into(),
                commits: "[]".into(),
                deleted_at: None,
                effort: None,
                estimate: None,
                model: item.model.as_ref().map(|m| json_str!(m)),
            };
            tasks_repo::insert_subtask(tx.conn(), &row).await?;
            let mut p = obj(json!({"title": item.title, "status": row.status}));
            if let Some(m) = &item.model {
                p.insert("model".into(), json!(m));
            }
            self.record(
                tx,
                &task,
                &row.id,
                actor,
                ActivityType::SubtaskCreated,
                p,
                None,
            )
            .await?;
            tx.emit(changed_event(&task.project_id, task_id, &row.id));
            changed_rows += 1;
            // Creating a subtask directly in a non-todo state counts as a status change for the parent rule.
            if item.status != SubtaskStatus::Todo {
                status_changed = true;
            }
        }

        if input.prune == Some(true) {
            for sub in existing
                .iter()
                .zip(&unmatched)
                .filter(|(_, u)| **u)
                .map(|(s, _)| s)
            {
                repo::set_deleted_at(tx.conn(), &sub.id, Some(&ts)).await?;
                let p = obj(json!({"title": sub.title}));
                self.record(
                    tx,
                    &task,
                    &sub.id,
                    actor,
                    ActivityType::SubtaskDeleted,
                    p,
                    None,
                )
                .await?;
                self.parks
                    .clear_for_subtask(tx, task_id, &sub.id, &task.project_id, actor)
                    .await?;
                tx.emit(changed_event(&task.project_id, task_id, &sub.id));
                changed_rows += 1;
            }
        }

        if status_changed {
            self.promote_parent(tx, &task, actor, &ts).await?;
        }
        if changed_rows > 0 {
            emit_task_changed(tx, &task.project_id, task_id, None, None).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
