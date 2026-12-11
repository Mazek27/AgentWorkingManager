//! Port of `packages/server/src/services/app-types.ts`: named, coloured per-project app types (CONTRACT "App types").
//!
//! A task or a milestone carries at most one (`tasks.app_type_id`, `milestones.app_type_id`); a task's effective type
//! is resolved on read. Names are unique per project, case-insensitively. Every mutation records `app_type.*`
//! activity (task id null) and emits `app_type.changed` after commit; a change to a type some task or milestone
//! carries also emits `task.changed {projectId}` (and `milestone.changed` when a delete detaches milestones).
//! Other services call the `*_in` functions with their own connection (milestones: [`resolve_ref_in`]).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::labels::{assert_project, color_str, first_unused_color, map_unique, parse_color};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::app_types as repo;
use awm_db::rows::AppTypesRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    ActivityType, AppType, AppTypeWithCount, CreateAppTypeInput, MAX_APP_TYPES_PER_PROJECT,
    SetAppTypeInput, UpdateAppTypeInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

pub(crate) fn to_app_type(r: AppTypesRow) -> Result<AppType, AwmError> {
    Ok(AppType {
        color: parse_color(&r.color)?,
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

/// `appTypes.mustGet` on `conn`.
pub async fn must_get_in(conn: &mut SqliteConnection, id: &str) -> Result<AppType, AwmError> {
    repo::get(conn, id)
        .await?
        .map(to_app_type)
        .transpose()?
        .ok_or_else(|| AwmError::not_found("App type", id, None))
}

/// `appTypes.mustGetByName` on `conn`: NotFound listing the available names, so an agent can self-correct.
pub async fn must_get_by_name_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<AppType, AwmError> {
    if let Some(r) = repo::get_by_name(conn, project_id, name).await? {
        return to_app_type(r);
    }
    let names: Vec<String> = repo::list_plain(conn, project_id)
        .await?
        .into_iter()
        .map(|r| r.name)
        .collect();
    Err(AwmError::NotFound(format!(
        "App type not found: {name} ({})",
        if names.is_empty() {
            "none defined".to_string()
        } else {
            format!("available: {}", names.join(", "))
        }
    )))
}

/// `appTypes.mustGetIn` on `conn`: NotFound when unknown, Conflict for another project's type.
pub async fn must_get_in_project(
    conn: &mut SqliteConnection,
    project_id: &str,
    id: &str,
) -> Result<AppType, AwmError> {
    let t = must_get_in(conn, id).await?;
    if t.project_id != project_id {
        return Err(AwmError::Conflict(format!(
            "App type {} belongs to another project",
            t.name
        )));
    }
    Ok(t)
}

/// `appTypes.resolveRef` on `conn`: the app type id an input asks for. `app_type` (name) wins over `app_type_id`;
/// `Some(None)` clears; the outer `None` = neither given. Unknown name / id -> NotFound, another project's id ->
/// Conflict.
pub async fn resolve_ref_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    app_type: Option<Option<&str>>,
    app_type_id: Option<Option<&str>>,
) -> Result<Option<Option<String>>, AwmError> {
    if let Some(name) = app_type {
        return match name {
            None => Ok(Some(None)),
            Some(n) => Ok(Some(Some(
                must_get_by_name_in(conn, project_id, n).await?.id,
            ))),
        };
    }
    match app_type_id {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(id)) => Ok(Some(Some(
            must_get_in_project(conn, project_id, id).await?.id,
        ))),
    }
}

#[derive(Clone)]
pub struct AppTypesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for AppTypesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

impl AppTypesService {
    // --- reads

    pub async fn get(&self, id: &str) -> Result<Option<AppType>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get(&mut c, id).await?.map(to_app_type).transpose()
    }

    /// NotFound (404) when missing.
    pub async fn must_get(&self, id: &str) -> Result<AppType, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_in(&mut c, id).await
    }

    /// Case-insensitive lookup.
    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<AppType>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get_by_name(&mut c, project_id, name)
            .await?
            .map(to_app_type)
            .transpose()
    }

    /// NotFound whose message lists the available names.
    pub async fn must_get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<AppType, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_by_name_in(&mut c, project_id, name).await
    }

    /// NotFound when unknown, Conflict for another project's type.
    pub async fn must_get_in(&self, project_id: &str, id: &str) -> Result<AppType, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_in_project(&mut c, project_id, id).await
    }

    /// Names of the project's app types, sorted (register_agent `appTypes`).
    pub async fn names_of(&self, project_id: &str) -> Result<Vec<String>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::list_plain(&mut c, project_id)
            .await?
            .into_iter()
            .map(|r| r.name)
            .collect())
    }

    /// App types of the project ordered by name, with direct task / milestone counts; NotFound for an unknown
    /// project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<AppTypeWithCount>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        assert_project(&mut c, project_id).await?;
        let tasks: HashMap<String, i64> = repo::task_counts(&mut c, project_id)
            .await?
            .into_iter()
            .collect();
        let milestones: HashMap<String, i64> = repo::milestone_counts(&mut c, project_id)
            .await?
            .into_iter()
            .collect();
        repo::list_plain(&mut c, project_id)
            .await?
            .into_iter()
            .map(|r| {
                let (task_count, milestone_count) = (
                    tasks.get(&r.id).copied().unwrap_or(0),
                    milestones.get(&r.id).copied().unwrap_or(0),
                );
                let t = to_app_type(r)?;
                Ok(AppTypeWithCount {
                    task_count,
                    milestone_count,
                    id: t.id,
                    project_id: t.project_id,
                    name: t.name,
                    color: t.color,
                    created_at: t.created_at,
                    updated_at: t.updated_at,
                })
            })
            .collect()
    }

    /// `appTypes.resolveRef` (see [`resolve_ref_in`]).
    pub async fn resolve_ref(
        &self,
        project_id: &str,
        app_type: Option<Option<&str>>,
        app_type_id: Option<Option<&str>>,
    ) -> Result<Option<Option<String>>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        resolve_ref_in(&mut c, project_id, app_type, app_type_id).await
    }

    // --- writes

    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
        kind: ActivityType,
        pl: Value,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(project_id, kind, payload(pl));
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }

    /// Conflict when the name is taken (case-insensitively) or the project already has
    /// `MAX_APP_TYPES_PER_PROJECT` types. `color` omitted = the first palette colour no type of the project uses.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateAppTypeInput,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        let (this, pid, a) = (self.clone(), project_id.to_string(), actor.clone());
        let row = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, &pid, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(row)
    }

    async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: CreateAppTypeInput,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        assert_project(tx.conn(), project_id).await?;
        if repo::get_by_name(tx.conn(), project_id, &input.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "App type name already exists: {}",
                input.name
            )));
        }
        let existing = repo::list_plain(tx.conn(), project_id).await?;
        if existing.len() >= MAX_APP_TYPES_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many app types in the project (max {MAX_APP_TYPES_PER_PROJECT})"
            )));
        }
        let color = match input.color {
            Some(c) => c,
            None => first_unused_color(
                existing
                    .iter()
                    .map(|t| parse_color(&t.color))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
        };
        let ts = now();
        let row = AppTypesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            color: color_str(color),
            created_at: ts.clone(),
            updated_at: ts,
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| map_unique(e, format!("App type name already exists: {}", input.name)))?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::AppTypeCreated,
            json!({"name": row.name, "color": row.color}),
        )
        .await?;
        tx.emit(ServerEvent::new(
            ServerEventType::AppTypeChanged,
            project_id,
        ));
        to_app_type(row)
    }

    /// Diffs name / colour; a no-op writes no activity and emits nothing. Rename conflict: Conflict.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateAppTypeInput,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let row = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.update_in(tx, &id, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(row)
    }

    async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: UpdateAppTypeInput,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        let cur = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("App type", id, None))?;
        let mut changed: Vec<&str> = Vec::new();
        let mut new_name = cur.name.clone();
        let mut new_color = cur.color.clone();
        if let Some(n) = input.name.as_ref().filter(|n| **n != cur.name) {
            if let Some(other) = repo::get_by_name(tx.conn(), &cur.project_id, n).await?
                && other.id != cur.id
            {
                return Err(AwmError::Conflict(format!(
                    "App type name already exists: {n}"
                )));
            }
            new_name = n.clone();
            changed.push("name");
        }
        if let Some(c) = input.color.map(color_str).filter(|c| *c != cur.color) {
            new_color = c;
            changed.push("color");
        }
        if changed.is_empty() {
            return to_app_type(cur);
        }
        repo::update(tx.conn(), id, &new_name, &new_color, &now())
            .await
            .map_err(|e| map_unique(e, format!("App type name already exists: {new_name}")))?;
        let row = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("App type", id, None))?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::AppTypeUpdated,
            json!({"name": row.name, "changed": changed}),
        )
        .await?;
        tx.emit(ServerEvent::new(
            ServerEventType::AppTypeChanged,
            &cur.project_id,
        ));
        let used = repo::live_task_count(tx.conn(), id).await?
            + repo::milestone_count(tx.conn(), id).await?;
        // Inherited types come from a typed epic or milestone, so "carried directly" covers every card showing it.
        if used > 0 {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        to_app_type(row)
    }

    /// MCP `set_app_type`: recolours the type with this name (an omitted `color` keeps it), or creates it.
    /// Returns `(app type, created)`.
    pub async fn upsert_by_name(
        &self,
        input: SetAppTypeInput,
        actor: &Actor,
    ) -> Result<(AppType, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    assert_project(tx.conn(), &input.project_id).await?;
                    match repo::get_by_name(tx.conn(), &input.project_id, &input.name).await? {
                        Some(cur) => {
                            let upd = UpdateAppTypeInput {
                                name: None,
                                color: input.color,
                            };
                            Ok((this.update_in(tx, &cur.id, upd, &a).await?, false))
                        }
                        None => {
                            let create = CreateAppTypeInput {
                                name: input.name.clone(),
                                color: input.color,
                            };
                            Ok((
                                this.create_in(tx, &input.project_id, create, &a).await?,
                                true,
                            ))
                        }
                    }
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Hard delete; its tasks and milestones stay and lose the type.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<AppType, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let row = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_in(tx, &id, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(row)
    }

    async fn delete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        let cur = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("App type", id, None))?;
        let tasks = repo::live_task_count(tx.conn(), id).await?;
        let milestones = repo::milestone_count(tx.conn(), id).await?;
        // ON DELETE SET NULL clears tasks.app_type_id and milestones.app_type_id in the same statement.
        repo::delete(tx.conn(), id).await?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::AppTypeDeleted,
            json!({"name": cur.name, "appTypeId": id, "detachedTasks": tasks, "detachedMilestones": milestones}),
        )
        .await?;
        tx.emit(ServerEvent::new(
            ServerEventType::AppTypeChanged,
            &cur.project_id,
        ));
        if milestones > 0 {
            tx.emit(ServerEvent::new(
                ServerEventType::MilestoneChanged,
                &cur.project_id,
            ));
        }
        if tasks + milestones > 0 {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        to_app_type(cur)
    }

    /// MCP `delete_app_type`: NotFound (listing the available names) for an unknown name.
    pub async fn delete_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<AppType, AwmError> {
        let (this, pid, name, a) = (
            self.clone(),
            project_id.to_string(),
            name.to_string(),
            actor.clone(),
        );
        let row = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    assert_project(tx.conn(), &pid).await?;
                    let t = must_get_by_name_in(tx.conn(), &pid, &name).await?;
                    this.delete_in(tx, &t.id, &a).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(row)
    }
}

#[cfg(test)]
mod tests;
