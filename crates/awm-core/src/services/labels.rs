//! Port of `packages/server/src/services/labels.ts`: named, coloured per-project labels (CONTRACT "Labels").
//!
//! A task carries any number of them (`task_labels`, written by the tasks service). Names are unique per project,
//! case-insensitively. Every mutation records `label.*` activity (task id null) and emits `label.changed` after
//! commit; a rename / recolour of a label tasks carry, and a delete that detaches tasks, also emit `task.changed`
//! `{projectId}` so chips re-render. Other services call [`resolve_names_in`] / [`resolve_ids_in`] with their own
//! connection, and [`first_unused_color`].

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Conn;
use awm_db::repo::labels as repo;
use awm_db::rows::LabelsRow;
use awm_db::{Tx, repo::projects as projects_repo};
use awm_shared::model_a::{
    ActivityType, CreateLabelInput, LABEL_COLORS, Label, LabelColor, LabelWithCount,
    MAX_LABELS_PER_PROJECT, SetLabelInput, UpdateLabelInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// A UNIQUE violation (e.g. another process inserted the same name first) becomes a Conflict with `msg`.
pub(crate) fn map_unique(err: awm_db::sqlx::Error, msg: String) -> AwmError {
    match &err {
        awm_db::sqlx::Error::Database(d) if d.is_unique_violation() => AwmError::Conflict(msg),
        _ => err.into(),
    }
}

/// A worker's marker label is the owner's approval to run a task (CONTRACT "Workers"): Conflict when an agent adds one
/// to something, or renames or deletes it (its name would be free for an unguarded copy). `label_ids` = the labels the
/// request attaches (without those already there), renames or deletes.
pub(crate) async fn assert_no_marker_label(
    conn: &mut Conn,
    project_id: &str,
    label_ids: &[&str],
    actor: &Actor,
) -> Result<(), AwmError> {
    if label_ids.is_empty() || !(actor.is_agent() || actor.agent_request) {
        return Ok(());
    }
    let ids = json!(label_ids).to_string();
    match awm_db::repo::workers::marker_label_names(conn, project_id, &ids)
        .await?
        .first()
    {
        Some(name) => Err(AwmError::Conflict(format!(
            "Label \"{name}\" is the marker label of a worker: it is the owner's approval, so only a person can add, \
             rename or delete it (in the UI)"
        ))),
        None => Ok(()),
    }
}

/// The stored key of a palette colour.
pub(crate) fn color_str(c: LabelColor) -> String {
    serde_json::to_value(c)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

pub(crate) fn parse_color(s: &str) -> Result<LabelColor, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|_| AwmError::Internal(format!("bad label colour in the database: {s}")))
}

/// The first palette colour none of `used` has, else `gray`.
pub fn first_unused_color(used: impl IntoIterator<Item = LabelColor>) -> LabelColor {
    let taken: Vec<String> = used.into_iter().map(color_str).collect();
    LABEL_COLORS
        .iter()
        .find(|c| !taken.iter().any(|t| t == **c))
        .and_then(|c| parse_color(c).ok())
        .unwrap_or(LabelColor::Gray)
}

pub(crate) fn to_label(r: LabelsRow) -> Result<Label, AwmError> {
    Ok(Label {
        color: parse_color(&r.color)?,
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

/// `projects.mustGet` inside the caller's connection.
pub(crate) async fn assert_project(conn: &mut Conn, project_id: &str) -> Result<(), AwmError> {
    projects_repo::get(conn, project_id)
        .await?
        .map(|_| ())
        .ok_or_else(|| AwmError::not_found("Project", project_id, None))
}

/// `labels.mustGetByName` on `conn`: NotFound listing the available names, so an agent can self-correct.
pub async fn must_get_by_name_in(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> Result<Label, AwmError> {
    if let Some(r) = repo::get_by_name(conn, project_id, name).await? {
        return to_label(r);
    }
    let names: Vec<String> = repo::list_plain(conn, project_id)
        .await?
        .into_iter()
        .map(|r| r.name)
        .collect();
    Err(AwmError::NotFound(format!(
        "Label not found: {name} ({})",
        if names.is_empty() {
            "none defined".to_string()
        } else {
            format!("available: {}", names.join(", "))
        }
    )))
}

/// `labels.resolveNames` on `conn`: the project's labels named `names` (case-insensitive), deduplicated, in input
/// order (a repeated label keeps its first position). An unknown name is a NotFound listing the available names.
pub async fn resolve_names_in(
    conn: &mut Conn,
    project_id: &str,
    names: &[String],
) -> Result<Vec<Label>, AwmError> {
    let mut out: Vec<Label> = Vec::new();
    for name in names {
        let l = must_get_by_name_in(conn, project_id, name).await?;
        // JS Map.set keeps the first insertion position.
        match out.iter_mut().find(|e| e.id == l.id) {
            Some(e) => *e = l,
            None => out.push(l),
        }
    }
    Ok(out)
}

/// `labels.resolveIds` on `conn`: the labels with these ids, deduplicated, in input order. Unknown id -> NotFound;
/// a label of another project -> Conflict.
pub async fn resolve_ids_in(
    conn: &mut Conn,
    project_id: &str,
    ids: &[String],
) -> Result<Vec<Label>, AwmError> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        let l = repo::get(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))?;
        if l.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Label {} belongs to another project",
                l.name
            )));
        }
        out.push(to_label(l)?);
    }
    Ok(out)
}

#[derive(Clone)]
pub struct LabelsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for LabelsService {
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

fn changed_event(t: ServerEventType, project_id: &str) -> ServerEvent {
    ServerEvent::new(t, project_id)
}

impl LabelsService {
    // --- reads

    pub async fn get(&self, id: &str) -> Result<Option<Label>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get(&mut c, id).await?.map(to_label).transpose()
    }

    /// NotFound (404) when missing.
    pub async fn must_get(&self, id: &str) -> Result<Label, AwmError> {
        self.get(id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))
    }

    /// Case-insensitive lookup.
    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<Label>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get_by_name(&mut c, project_id, name)
            .await?
            .map(to_label)
            .transpose()
    }

    /// NotFound whose message lists the available names.
    pub async fn must_get_by_name(&self, project_id: &str, name: &str) -> Result<Label, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_by_name_in(&mut c, project_id, name).await
    }

    /// Labels of the project ordered by name (case-insensitively), with live task counts; NotFound for an unknown
    /// project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<LabelWithCount>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        assert_project(&mut c, project_id).await?;
        let counts: HashMap<String, i64> = repo::counts(&mut c, project_id)
            .await?
            .into_iter()
            .collect();
        repo::list_plain(&mut c, project_id)
            .await?
            .into_iter()
            .map(|r| {
                let n = counts.get(&r.id).copied().unwrap_or(0);
                let l = to_label(r)?;
                Ok(LabelWithCount {
                    task_count: n,
                    id: l.id,
                    project_id: l.project_id,
                    name: l.name,
                    color: l.color,
                    created_at: l.created_at,
                    updated_at: l.updated_at,
                })
            })
            .collect()
    }

    /// `labels.resolveNames` (see [`resolve_names_in`]).
    pub async fn resolve_names(
        &self,
        project_id: &str,
        names: &[String],
    ) -> Result<Vec<Label>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        resolve_names_in(&mut c, project_id, names).await
    }

    /// `labels.resolveIds` (see [`resolve_ids_in`]).
    pub async fn resolve_ids(
        &self,
        project_id: &str,
        ids: &[String],
    ) -> Result<Vec<Label>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        resolve_ids_in(&mut c, project_id, ids).await
    }

    // --- writes

    /// Marks the acting agent as seen, after commit.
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

    /// ConflictError when the name is taken (case-insensitively) in the project or the project already has
    /// `MAX_LABELS_PER_PROJECT` labels. `color` omitted = the first palette colour no label of the project uses.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateLabelInput,
        actor: &Actor,
    ) -> Result<Label, AwmError> {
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
        input: CreateLabelInput,
        actor: &Actor,
    ) -> Result<Label, AwmError> {
        assert_project(tx.conn(), project_id).await?;
        if repo::get_by_name(tx.conn(), project_id, &input.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Label name already exists: {}",
                input.name
            )));
        }
        let existing = repo::list_plain(tx.conn(), project_id).await?;
        if existing.len() >= MAX_LABELS_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many labels in the project (max {MAX_LABELS_PER_PROJECT})"
            )));
        }
        let color = match input.color {
            Some(c) => c,
            None => first_unused_color(
                existing
                    .iter()
                    .map(|l| parse_color(&l.color))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
        };
        let ts = now();
        let row = LabelsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            color: color_str(color),
            created_at: ts.clone(),
            updated_at: ts,
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| map_unique(e, format!("Label name already exists: {}", input.name)))?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::LabelCreated,
            json!({"name": row.name, "color": row.color}),
        )
        .await?;
        tx.emit(changed_event(ServerEventType::LabelChanged, project_id));
        to_label(row)
    }

    /// Diffs name / colour; a no-op writes no activity and emits nothing. Rename conflict: Conflict.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateLabelInput,
        actor: &Actor,
    ) -> Result<Label, AwmError> {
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
        input: UpdateLabelInput,
        actor: &Actor,
    ) -> Result<Label, AwmError> {
        let cur = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))?;
        let mut name = None;
        let mut color = None;
        let mut changed: Vec<&str> = Vec::new();
        if let Some(n) = input.name.as_ref().filter(|n| **n != cur.name) {
            assert_no_marker_label(tx.conn(), &cur.project_id, &[id], actor).await?;
            if let Some(other) = repo::get_by_name(tx.conn(), &cur.project_id, n).await?
                && other.id != cur.id
            {
                return Err(AwmError::Conflict(format!(
                    "Label name already exists: {n}"
                )));
            }
            name = Some(n.clone());
            changed.push("name");
        }
        if let Some(c) = input.color.map(color_str).filter(|c| *c != cur.color) {
            color = Some(c);
            changed.push("color");
        }
        if changed.is_empty() {
            return to_label(cur);
        }
        let new_name = name.unwrap_or_else(|| cur.name.clone());
        let new_color = color.unwrap_or_else(|| cur.color.clone());
        repo::update(tx.conn(), id, &new_name, &new_color, &now())
            .await
            .map_err(|e| map_unique(e, format!("Label name already exists: {new_name}")))?;
        let row = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::LabelUpdated,
            json!({"name": row.name, "changed": changed}),
        )
        .await?;
        tx.emit(changed_event(
            ServerEventType::LabelChanged,
            &cur.project_id,
        ));
        if repo::live_task_count(tx.conn(), id).await? > 0 {
            tx.emit(changed_event(ServerEventType::TaskChanged, &cur.project_id));
        }
        to_label(row)
    }

    /// MCP `set_label`: recolours the label with this name (an omitted `color` keeps it), or creates it.
    pub async fn upsert_by_name(
        &self,
        input: SetLabelInput,
        actor: &Actor,
    ) -> Result<(Label, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    assert_project(tx.conn(), &input.project_id).await?;
                    match repo::get_by_name(tx.conn(), &input.project_id, &input.name).await? {
                        Some(cur) => {
                            let upd = UpdateLabelInput {
                                name: None,
                                color: input.color,
                            };
                            Ok((this.update_in(tx, &cur.id, upd, &a).await?, false))
                        }
                        None => {
                            let create = CreateLabelInput {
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

    /// Hard delete; its tasks stay and lose the label.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<Label, AwmError> {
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
    ) -> Result<Label, AwmError> {
        let cur = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))?;
        assert_no_marker_label(tx.conn(), &cur.project_id, &[id], actor).await?;
        let detached = repo::live_task_count(tx.conn(), id).await?;
        // Every task that loses the label (deleted ones too): time travel puts it back on them.
        let task_ids = repo::task_ids(tx.conn(), id).await?;
        repo::delete(tx.conn(), id).await?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::LabelDeleted,
            json!({"name": cur.name, "detachedTasks": detached, "labelId": id, "taskIds": task_ids}),
        )
        .await?;
        tx.emit(changed_event(
            ServerEventType::LabelChanged,
            &cur.project_id,
        ));
        if detached > 0 {
            tx.emit(changed_event(ServerEventType::TaskChanged, &cur.project_id));
        }
        to_label(cur)
    }

    /// MCP `delete_label`: NotFound (listing the available names) for an unknown name.
    pub async fn delete_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<Label, AwmError> {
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
                    let l = must_get_by_name_in(tx.conn(), &pid, &name).await?;
                    this.delete_in(tx, &l.id, &a).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(row)
    }
}

#[cfg(test)]
mod tests;
