//! Port of `packages/server/src/services/views.ts`: saved filter views (CONTRACT "Saved views").
//!
//! A named set of List / Board URL params plus the tab it opens, for humans (REST / UI only, no MCP). Names are
//! unique per project case-insensitively; at most one default per project (setting a new one clears the old in the
//! same transaction). Every mutation records `view.*` activity (task id null) and emits `view.changed {projectId}`
//! after commit; views carry no undo data.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::labels::{assert_project, map_unique};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::views as repo;
use awm_db::rows::ViewsRow;
use awm_shared::model_a::{
    ActivityType, CreateViewInput, MAX_VIEWS_PER_PROJECT, SavedView, UpdateViewInput, ViewTab,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::sync::Arc;

fn tab_str(t: ViewTab) -> String {
    serde_json::to_value(t)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn to_view(r: ViewsRow) -> Result<SavedView, AwmError> {
    let bad = |what: &str, e: serde_json::Error| {
        AwmError::Internal(format!("view {}: bad {what}: {e}", r.id))
    };
    Ok(SavedView {
        tab: serde_json::from_value(Value::String(r.tab.clone())).map_err(|e| bad("tab", e))?,
        query: serde_json::from_str(&r.query).map_err(|e| bad("query", e))?,
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        is_default: r.is_default,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

fn to_row(v: &SavedView) -> ViewsRow {
    ViewsRow {
        id: v.id.clone(),
        project_id: v.project_id.clone(),
        name: v.name.clone(),
        tab: tab_str(v.tab),
        // BTreeMap<String, String> always serialises.
        query: serde_json::to_string(&v.query).unwrap_or_else(|_| "{}".into()),
        is_default: v.is_default,
        created_at: v.created_at.clone(),
        updated_at: v.updated_at.clone(),
    }
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

#[derive(Clone)]
pub struct ViewsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
}

impl Service for ViewsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
        }
    }
}

/// `mustGetIn` on a connection: NotFound when the view is missing or belongs to another project.
async fn must_get_in(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: &str,
    id: &str,
) -> Result<SavedView, AwmError> {
    match repo::get(conn, id).await? {
        Some(r) if r.project_id == project_id => to_view(r),
        _ => Err(AwmError::not_found("View", id, None)),
    }
}

impl ViewsService {
    /// Views of the project by name (case-insensitively); NotFound for an unknown project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<SavedView>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        assert_project(&mut c, project_id).await?;
        let mut rows = repo::list(&mut c, project_id).await?;
        // shortcut: lowercase comparison, not ICU localeCompare; same order for the names the UI produces.
        rows.sort_by_key(|r| r.name.to_lowercase());
        rows.into_iter().map(to_view).collect()
    }

    /// NotFound when the view is missing or belongs to another project.
    pub async fn must_get_in(&self, project_id: &str, id: &str) -> Result<SavedView, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_in(&mut c, project_id, id).await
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

    /// Conflict for a taken name or `MAX_VIEWS_PER_PROJECT` views; `is_default` clears the old default first.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateViewInput,
        actor: &Actor,
    ) -> Result<SavedView, AwmError> {
        let (this, pid, a) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    assert_project(tx.conn(), &pid).await?;
                    if repo::get_by_name(tx.conn(), &pid, &input.name)
                        .await?
                        .is_some()
                    {
                        return Err(AwmError::Conflict(format!(
                            "View name already exists: {}",
                            input.name
                        )));
                    }
                    if repo::count(tx.conn(), &pid).await? >= MAX_VIEWS_PER_PROJECT as i64 {
                        return Err(AwmError::Conflict(format!(
                            "Too many views in the project (max {MAX_VIEWS_PER_PROJECT})"
                        )));
                    }
                    let is_default = input.is_default == Some(true);
                    if is_default {
                        repo::clear_default(tx.conn(), &pid, None, &now()).await?;
                    }
                    let ts = now();
                    let view = SavedView {
                        id: new_id(),
                        project_id: pid.clone(),
                        name: input.name.clone(),
                        tab: input.tab,
                        query: input.query,
                        is_default,
                        created_at: ts.clone(),
                        updated_at: ts,
                    };
                    repo::insert(tx.conn(), &to_row(&view)).await.map_err(|e| {
                        map_unique(e, format!("View name already exists: {}", input.name))
                    })?;
                    this.record(
                        tx,
                        &pid,
                        &a,
                        ActivityType::ViewCreated,
                        json!({"name": view.name, "tab": tab_str(view.tab), "isDefault": view.is_default}),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(ServerEventType::ViewChanged, &pid));
                    Ok(view)
                })
            })
            .await
    }

    /// Diffs name / tab / query / isDefault; a no-op writes nothing. Rename conflict: Conflict.
    pub async fn update(
        &self,
        project_id: &str,
        id: &str,
        input: UpdateViewInput,
        actor: &Actor,
    ) -> Result<SavedView, AwmError> {
        let (this, pid, id, a) = (
            self.clone(),
            project_id.to_string(),
            id.to_string(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = must_get_in(tx.conn(), &pid, &id).await?;
                    let mut next = cur.clone();
                    let mut changed: Vec<&str> = Vec::new();
                    if let Some(n) = input.name.as_ref().filter(|n| **n != cur.name) {
                        if let Some(other) = repo::get_by_name(tx.conn(), &pid, n).await?
                            && other.id != cur.id
                        {
                            return Err(AwmError::Conflict(format!(
                                "View name already exists: {n}"
                            )));
                        }
                        next.name = n.clone();
                        changed.push("name");
                    }
                    if let Some(t) = input.tab.filter(|t| *t != cur.tab) {
                        next.tab = t;
                        changed.push("tab");
                    }
                    // BTreeMap equality is key-order independent, like Node's sorted `canon`.
                    if let Some(q) = input.query.as_ref().filter(|q| **q != cur.query) {
                        next.query = q.clone();
                        changed.push("query");
                    }
                    if let Some(d) = input.is_default.filter(|d| *d != cur.is_default) {
                        next.is_default = d;
                        changed.push("isDefault");
                    }
                    if changed.is_empty() {
                        return Ok(cur);
                    }
                    if changed.contains(&"isDefault") && next.is_default {
                        repo::clear_default(tx.conn(), &pid, Some(&id), &now()).await?;
                    }
                    next.updated_at = now();
                    repo::update(tx.conn(), &to_row(&next)).await.map_err(|e| {
                        map_unique(e, format!("View name already exists: {}", next.name))
                    })?;
                    this.record(
                        tx,
                        &pid,
                        &a,
                        ActivityType::ViewUpdated,
                        json!({"name": next.name, "changed": changed}),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(ServerEventType::ViewChanged, &pid));
                    Ok(next)
                })
            })
            .await
    }

    /// Hard delete.
    pub async fn delete(
        &self,
        project_id: &str,
        id: &str,
        actor: &Actor,
    ) -> Result<SavedView, AwmError> {
        let (this, pid, id, a) = (
            self.clone(),
            project_id.to_string(),
            id.to_string(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = must_get_in(tx.conn(), &pid, &id).await?;
                    repo::delete(tx.conn(), &id).await?;
                    this.record(
                        tx,
                        &pid,
                        &a,
                        ActivityType::ViewDeleted,
                        json!({"name": cur.name}),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(ServerEventType::ViewChanged, &pid));
                    Ok(cur)
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
