//! Port of `packages/server/src/services/relations.ts`: non-blocking relations between two tasks of one project
//! (CONTRACT "Task relations"): `relates` (symmetric) and `duplicates` (the task is a duplicate of the target, the
//! original). One relation per pair of tasks; a task has at most one original and the duplicates chain has no
//! cycle. Relations never affect readiness (`blockedBy` does).
//!
//! `link ... close: true` sets the duplicate to done through `tasks.update` in Node. The tasks service is ported
//! separately and depends on this module's reads, so the call goes through a hook the tasks service registers with
//! [`RelationsService::set_close_hook`] (as `AgentsService::set_register_tail`).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::projects::ProjectsService;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::now;
use awm_db::repo::relations::{self as repo, TaskLite};
use awm_db::{BoxFut, Tx};
use awm_shared::model_a::{
    ActivityType, MAX_RELATIONS_PER_TASK, Status, TaskRelationKind, TaskRelationRef,
    TaskRelationSide,
};
use awm_shared::model_b::{
    LinkTasksInput, LinkTasksResult, RelationChange, TaskRelationEdge, TaskRelationsChangedPayload,
    UnlinkTasksInput,
};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// Sets task `id` to done as `actor` inside the caller's transaction (`tasks.update(id, {status: 'done'}, actor)`).
pub type CloseTaskHook = Arc<
    dyn for<'a> Fn(&'a mut Tx<ServerEvent>, &'a str, &'a Actor) -> BoxFut<'a, Result<(), AwmError>>
        + Send
        + Sync,
>;

/// The side of a stored relation (`task_id`, `kind`) seen from `task_id` (one of its two ends).
pub fn side_from(row_task_id: &str, kind: TaskRelationKind, task_id: &str) -> TaskRelationSide {
    if row_task_id == task_id {
        return match kind {
            TaskRelationKind::Relates => TaskRelationSide::Relates,
            TaskRelationKind::Duplicates => TaskRelationSide::Duplicates,
        };
    }
    match kind {
        TaskRelationKind::Duplicates => TaskRelationSide::DuplicatedBy,
        TaskRelationKind::Relates => TaskRelationSide::Relates,
    }
}

fn kind_side(kind: TaskRelationKind) -> TaskRelationSide {
    side_from("", kind, "")
}

/// The same relation seen from the other end.
fn mirror_side(side: TaskRelationSide) -> TaskRelationSide {
    match side {
        TaskRelationSide::Duplicates => TaskRelationSide::DuplicatedBy,
        TaskRelationSide::DuplicatedBy => TaskRelationSide::Duplicates,
        TaskRelationSide::Relates => TaskRelationSide::Relates,
    }
}

fn kind_of(s: &str) -> Result<TaskRelationKind, AwmError> {
    serde_json::from_value(Value::String(s.into()))
        .map_err(|e| AwmError::Internal(format!("bad relation kind {s}: {e}")))
}

fn kind_str(k: TaskRelationKind) -> &'static str {
    match k {
        TaskRelationKind::Relates => "relates",
        TaskRelationKind::Duplicates => "duplicates",
    }
}

/// `#A relates to #B` / `#A duplicates #B` / `#A is duplicated by #B` (error texts).
fn describe_side(a: &str, side: TaskRelationSide, b: &str) -> String {
    match side {
        TaskRelationSide::Relates => format!("#{a} relates to #{b}"),
        TaskRelationSide::Duplicates => format!("#{a} duplicates #{b}"),
        TaskRelationSide::DuplicatedBy => format!("#{a} is duplicated by #{b}"),
    }
}

fn side_rank(s: TaskRelationSide) -> u8 {
    match s {
        TaskRelationSide::Relates => 0,
        TaskRelationSide::Duplicates => 1,
        TaskRelationSide::DuplicatedBy => 2,
    }
}

fn status_of(s: &str) -> Result<Status, AwmError> {
    serde_json::from_value(Value::String(s.into()))
        .map_err(|e| AwmError::Internal(format!("bad task status {s}: {e}")))
}

/// The task's relations for TaskDetail (CONTRACT "Task relations"), each seen from `task_id`. Relations whose other
/// task is in the trash are left out. Order: relates, then duplicates (the original), then duplicatedBy; within each
/// by createdAt, then insertion order. (`relationRefs` of `task-queries.ts`.)
pub async fn relation_refs(
    conn: &mut awm_db::sqlx::SqliteConnection,
    task_id: &str,
) -> Result<Vec<TaskRelationRef>, AwmError> {
    let mut rows = Vec::new();
    for r in repo::relation_rows(conn, task_id).await? {
        let kind = kind_of(&r.kind)?;
        let relation = if r.incoming {
            side_from("", kind, task_id)
        } else {
            kind_side(kind)
        };
        rows.push((relation, r));
    }
    rows.sort_by(|a, b| {
        side_rank(a.0)
            .cmp(&side_rank(b.0))
            .then_with(|| a.1.created_at.cmp(&b.1.created_at))
            .then_with(|| a.1.rowid.cmp(&b.1.rowid))
    });
    rows.into_iter()
        .map(|(relation, r)| {
            Ok(TaskRelationRef {
                status: status_of(&r.status)?,
                id: r.id,
                key: r.key,
                title: r.title,
                relation,
                created_at: r.created_at,
            })
        })
        .collect()
}

/// Every relation between two live tasks of the project, oldest first (`projectRelations` of `task-queries.ts`).
pub async fn project_relations(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: &str,
) -> Result<Vec<TaskRelationEdge>, AwmError> {
    repo::project_edges(conn, project_id)
        .await?
        .into_iter()
        .map(|r| {
            Ok(TaskRelationEdge {
                kind: kind_of(&r.kind)?,
                task_id: r.task_id,
                related_task_id: r.related_task_id,
                created_at: r.created_at,
            })
        })
        .collect()
}

#[derive(Clone)]
pub struct RelationsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    close_hook: Arc<Mutex<Option<CloseTaskHook>>>,
}

impl Service for RelationsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            close_hook: Arc::default(),
        }
    }
}

/// A live task and a change seen from it.
struct Change {
    other: TaskLite,
    side: TaskRelationSide,
}

impl RelationsService {
    /// Registers how `link` with `close: true` sets a task to done (the tasks service does, from its `build`).
    pub fn set_close_hook(&self, hook: CloseTaskHook) {
        *self.close_hook.lock().unwrap_or_else(|p| p.into_inner()) = Some(hook);
    }

    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = actor.agent_id.as_deref().filter(|_| !actor.replayed) {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// The live task and the deduped live targets (404 unknown / deleted; 409 self / another project for `strict`).
    async fn lookup(
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        targets: &[String],
        strict: bool,
    ) -> Result<(TaskLite, Vec<TaskLite>), AwmError> {
        let mut wanted: Vec<String> = Vec::new();
        for t in targets {
            if !wanted.contains(t) {
                wanted.push(t.clone());
            }
        }
        let mut ids = vec![task_id.to_string()];
        ids.extend(wanted.iter().cloned());
        let rows = repo::tasks_by_ids(tx.conn(), &ids).await?;
        let live = |id: &str| -> Result<TaskLite, AwmError> {
            let row = rows
                .iter()
                .find(|r| r.id == id)
                .ok_or_else(|| AwmError::not_found("Task", id, None))?;
            if row.deleted_at.is_some() {
                return Err(AwmError::not_found("Task", id, Some(DELETED_TASK_HINT)));
            }
            Ok(row.clone())
        };
        let task = live(task_id)?;
        let mut others = Vec::new();
        for id in &wanted {
            if id == task_id {
                if strict {
                    return Err(AwmError::Conflict(format!(
                        "Task #{id} cannot be related to itself"
                    )));
                }
                continue;
            }
            let other = live(id)?;
            if other.project_id != task.project_id {
                if strict {
                    return Err(AwmError::Conflict(format!(
                        "Task #{id} belongs to another project"
                    )));
                }
                continue;
            }
            others.push(other);
        }
        Ok((task, others))
    }

    /// The cycle `task -> target -> ... -> task` that a new `task duplicates target` would close along the duplicates
    /// chain (each task has at most one original, so the walk is a path), or None. Hidden rows count.
    async fn duplicate_cycle(
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        target: &str,
    ) -> Result<Option<Vec<String>>, AwmError> {
        let mut path = vec![task_id.to_string(), target.to_string()];
        let mut seen: HashSet<String> = path.iter().cloned().collect();
        let mut cur = repo::original_of(tx.conn(), target).await?;
        while let Some(c) = cur {
            path.push(c.clone());
            if c == task_id {
                return Ok(Some(path));
            }
            if !seen.insert(c.clone()) {
                return Ok(None);
            }
            cur = repo::original_of(tx.conn(), &c).await?;
        }
        Ok(None)
    }

    /// Records `task.relations_changed` on the task, a `mirror: true` copy on each other affected task (seen from
    /// that task), bumps `updated_at` on all of them and queues `task.changed` for each.
    async fn record_change(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TaskLite,
        changes: &[Change],
        added: bool,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let mut ids = vec![task.id.clone()];
        ids.extend(changes.iter().map(|c| c.other.id.clone()));
        repo::touch_tasks(tx.conn(), &ids, &now()).await?;
        let payload =
            |list: Vec<RelationChange>, mirror: bool| -> Result<Map<String, Value>, AwmError> {
                let p = TaskRelationsChangedPayload {
                    added: if added { list.clone() } else { vec![] },
                    removed: if added { vec![] } else { list },
                    mirror: mirror.then_some(true),
                };
                match serde_json::to_value(p) {
                    Ok(Value::Object(m)) => Ok(m),
                    other => Err(AwmError::Internal(format!("relations payload: {other:?}"))),
                }
            };
        let own = changes
            .iter()
            .map(|c| RelationChange {
                task_id: c.other.id.clone(),
                title: c.other.title.clone(),
                relation: c.side,
            })
            .collect();
        let mut first = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::TaskRelationsChanged,
            payload(own, false)?,
        );
        first.task_id = Some(task.id.clone());
        first.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, first, RecordActivityOptions::default())
            .await?;
        for c in changes {
            let seen = RelationChange {
                task_id: task.id.clone(),
                title: task.title.clone(),
                relation: mirror_side(c.side),
            };
            let mut input = RecordActivityInput::new(
                task.project_id.clone(),
                ActivityType::TaskRelationsChanged,
                payload(vec![seen], true)?,
            );
            input.task_id = Some(c.other.id.clone());
            input.agent_id = actor.agent_id.clone();
            self.activity
                .record(tx, input, RecordActivityOptions::default())
                .await?;
        }
        for id in &ids {
            emit_task_changed(tx, &task.project_id, id, None, None).await?;
        }
        Ok(())
    }

    /// Relates the task to each target (deduped) with `input.kind`, in one transaction. Unknown / deleted task ->
    /// NotFound (restore hint); self, another project, a pair already related with another kind or direction, a
    /// second original, a duplicates cycle or more than MAX_RELATIONS_PER_TASK on an end -> Conflict (nothing
    /// written). An existing identical relation is a no-op. `close: true` (duplicates) sets a task that is not done
    /// to done through the close hook (`tasks.update`: review gate, DoD snapshot, question cancelling); when that
    /// fails the link rolls back too.
    pub async fn link(
        &self,
        task_id: &str,
        input: LinkTasksInput,
        actor: &Actor,
    ) -> Result<LinkTasksResult, AwmError> {
        self.touch(actor).await?;
        let (this, task_id, actor) = (self.clone(), task_id.to_string(), actor.clone());
        let kind = input.kind;
        let (added, closed) = self
            .ctx
            .mutate(|tx| {
                let tid = task_id.clone();
                Box::pin(async move {
                    let (task, others) = Self::lookup(tx, &tid, &input.targets, true).await?;
                    let mut to_add: Vec<TaskLite> = Vec::new();
                    for other in others {
                        if let Some(existing) =
                            repo::pair_row(tx.conn(), &task.id, &other.id).await?
                        {
                            let side =
                                side_from(&existing.task_id, kind_of(&existing.kind)?, &task.id);
                            if side == kind_side(kind) {
                                continue;
                            }
                            return Err(AwmError::Conflict(format!(
                                "#{} and #{} are already related ({}); unlink_tasks first",
                                task.id,
                                other.id,
                                describe_side(&task.id, side, &other.id)
                            )));
                        }
                        to_add.push(other);
                    }
                    if kind == TaskRelationKind::Duplicates && !to_add.is_empty() {
                        let target = &to_add[0];
                        if let Some(original) = repo::original_of(tx.conn(), &task.id).await?
                            && original != target.id
                        {
                            return Err(AwmError::Conflict(format!(
                                "Task #{} is already a duplicate of #{original}",
                                task.id
                            )));
                        }
                        if let Some(cycle) = Self::duplicate_cycle(tx, &task.id, &target.id).await?
                        {
                            let path: Vec<String> =
                                cycle.iter().map(|id| format!("#{id}")).collect();
                            return Err(AwmError::Conflict(format!(
                                "Duplicate cycle: {}",
                                path.join(" -> ")
                            )));
                        }
                    }
                    if !to_add.is_empty() {
                        let mut counts = vec![(
                            task.id.clone(),
                            relation_refs(tx.conn(), &task.id).await?.len() + to_add.len(),
                        )];
                        for o in &to_add {
                            counts.push((
                                o.id.clone(),
                                relation_refs(tx.conn(), &o.id).await?.len() + 1,
                            ));
                        }
                        if let Some((id, _)) =
                            counts.iter().find(|(_, n)| *n > MAX_RELATIONS_PER_TASK)
                        {
                            return Err(AwmError::Conflict(format!(
                                "Task #{id} can have at most {MAX_RELATIONS_PER_TASK} relations"
                            )));
                        }
                        let ts = now();
                        for other in &to_add {
                            repo::insert(tx.conn(), &task.id, &other.id, kind_str(kind), &ts)
                                .await?;
                        }
                        let changes: Vec<Change> = to_add
                            .iter()
                            .map(|o| Change {
                                other: o.clone(),
                                side: kind_side(kind),
                            })
                            .collect();
                        this.record_change(tx, &task, &changes, true, &actor)
                            .await?;
                    }
                    let mut closed = false;
                    if input.close == Some(true)
                        && kind == TaskRelationKind::Duplicates
                        && task.status != "done"
                    {
                        let hook = this
                            .close_hook
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .clone()
                            .ok_or_else(|| {
                                AwmError::Internal("relations: no close hook registered".into())
                            })?;
                        hook(tx, &task.id, &actor).await?;
                        closed = true;
                    }
                    Ok((to_add.len() as i64, closed))
                })
            })
            .await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(LinkTasksResult {
            relations: relation_refs(&mut c, &task_id).await?,
            task_id,
            added,
            removed: 0,
            closed,
        })
    }

    /// Removes the relation (any kind, either direction) between the task and each target. Unknown / deleted ids ->
    /// NotFound; targets without a relation (the task itself, another project's task) are skipped; nothing changed
    /// -> nothing written. Records the same activity rows and events as `link`, with `removed` set.
    pub async fn unlink(
        &self,
        task_id: &str,
        input: UnlinkTasksInput,
        actor: &Actor,
    ) -> Result<LinkTasksResult, AwmError> {
        self.touch(actor).await?;
        let (this, task_id, actor) = (self.clone(), task_id.to_string(), actor.clone());
        let removed = self
            .ctx
            .mutate(|tx| {
                let tid = task_id.clone();
                Box::pin(async move {
                    let (task, others) = Self::lookup(tx, &tid, &input.targets, false).await?;
                    let mut changes: Vec<Change> = Vec::new();
                    for other in others {
                        let Some(existing) = repo::pair_row(tx.conn(), &task.id, &other.id).await?
                        else {
                            continue;
                        };
                        repo::delete(tx.conn(), &existing.task_id, &existing.related_task_id)
                            .await?;
                        changes.push(Change {
                            side: side_from(&existing.task_id, kind_of(&existing.kind)?, &task.id),
                            other,
                        });
                    }
                    if !changes.is_empty() {
                        this.record_change(tx, &task, &changes, false, &actor)
                            .await?;
                    }
                    Ok(changes.len() as i64)
                })
            })
            .await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(LinkTasksResult {
            relations: relation_refs(&mut c, &task_id).await?,
            task_id,
            added: 0,
            removed,
            closed: false,
        })
    }

    /// Relations between live tasks of the project (the Graph tab); NotFound for an unknown project.
    pub async fn for_project(&self, project_id: &str) -> Result<Vec<TaskRelationEdge>, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        project_relations(&mut c, project_id).await
    }

    /// The task's relations (TaskDetail), see [`relation_refs`].
    pub async fn refs(&self, task_id: &str) -> Result<Vec<TaskRelationRef>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        relation_refs(&mut c, task_id).await
    }
}

#[cfg(test)]
mod tests;
