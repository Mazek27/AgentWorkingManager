//! Port of `packages/server/src/services/milestones.ts`: named per-project milestones (CONTRACT "Milestones"), groups
//! of tasks (`tasks.milestone_id`). Names are unique per project, case-insensitively (stored as first written). Every
//! mutation records `milestone.*` activity (task_id null) and emits `milestone.changed` after commit. Deleting a
//! milestone detaches its tasks (the DB sets `milestone_id` to null) and emits `task.changed` for the project so lists
//! refresh. The forecast replay lives in `milestone_forecast`; SQL in `awm_db::repo::milestones`.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::app_types::resolve_ref_in;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::labels::map_unique;
use super::milestone_forecast::{ForecastMilestone, forecast_of};
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::milestone_forecast as fc_repo;
use awm_db::repo::milestones as repo;
use awm_db::rows::MilestonesRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::ActivityType;
use awm_shared::model_b::{
    CreateMilestoneInput, Milestone, MilestoneForecast, MilestoneForecastSummary, MilestoneRisk,
    MilestoneTaskCounts, MilestoneWithCounts, SetMilestoneInput, UpdateMilestoneInput,
};
use awm_shared::model_c::{
    MilestonePageItem, MilestonesPage, MilestonesPageQuery, OverviewMilestone,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

fn empty_counts() -> MilestoneTaskCounts {
    MilestoneTaskCounts {
        total: 0,
        todo: 0,
        in_progress: 0,
        in_review: 0,
        done: 0,
        blocked: 0,
    }
}

fn to_milestone(r: &MilestonesRow) -> Milestone {
    Milestone {
        id: r.id.clone(),
        project_id: r.project_id.clone(),
        name: r.name.clone(),
        description: r.description.clone(),
        due_date: r.due_date.clone(),
        app_type_id: r.app_type_id.clone(),
        created_at: r.created_at.clone(),
        updated_at: r.updated_at.clone(),
    }
}

fn name_taken(name: &str) -> AwmError {
    AwmError::Conflict(format!("Milestone name already exists: {name}"))
}

/// A UNIQUE violation (another process inserted the same name first) becomes a Conflict.
fn unique(name: &str, e: awm_db::sqlx::Error) -> AwmError {
    map_unique(e, format!("Milestone name already exists: {name}"))
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn milestone_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(
        ServerEventType::MilestoneChanged,
        project_id,
    ));
}

/// JS `localeCompare` for the names we see (see sprints.rs).
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| b.cmp(a))
}

async fn must_get_row(conn: &mut SqliteConnection, id: &str) -> Result<MilestonesRow, AwmError> {
    repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Milestone", id, None))
}

async fn must_get_project(conn: &mut SqliteConnection, id: &str) -> Result<(), AwmError> {
    awm_db::repo::projects::get(conn, id)
        .await?
        .map(|_| ())
        .ok_or_else(|| AwmError::not_found("Project", id, None))
}

/// `mustGetByName` on `conn`: NotFound whose message lists the available names, so an agent can self-correct.
pub async fn must_get_by_name_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<Milestone, AwmError> {
    if let Some(r) = repo::get_by_name(conn, project_id, name.trim()).await? {
        return Ok(to_milestone(&r));
    }
    let names: Vec<String> = repo::list_plain(conn, project_id)
        .await?
        .into_iter()
        .map(|r| r.name)
        .collect();
    Err(AwmError::NotFound(format!(
        "Milestone not found: {name} ({})",
        if names.is_empty() {
            "none defined".to_string()
        } else {
            format!("available: {}", names.join(", "))
        }
    )))
}

/// `milestones.mustGet(id).name` on `conn`.
pub(crate) async fn milestone_name_in(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<String, AwmError> {
    Ok(must_get_row(conn, id).await?.name)
}

/// tasks.ts `resolveMilestoneId`: `milestone` (a name) wins over `milestone_id`; `Some(None)` clears; `None` = not
/// mentioned. Unknown id -> NotFound, another project's milestone -> Conflict.
pub(crate) async fn resolve_milestone_id_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    milestone: Option<Option<&str>>,
    milestone_id: Option<Option<&str>>,
) -> Result<Option<Option<String>>, AwmError> {
    if let Some(name) = milestone {
        return match name {
            None => Ok(Some(None)),
            Some(n) => Ok(Some(Some(
                must_get_by_name_in(conn, project_id, n).await?.id,
            ))),
        };
    }
    let Some(Some(id)) = milestone_id else {
        return Ok(milestone_id.map(|_| None));
    };
    let m = must_get_row(conn, id).await?;
    if m.project_id != project_id {
        return Err(AwmError::Conflict(format!(
            "Milestone {} belongs to another project",
            m.name
        )));
    }
    Ok(Some(Some(m.id)))
}

/// Live task counts per milestone of the project (archived tasks included, deleted ones excluded).
async fn counts_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<HashMap<String, MilestoneTaskCounts>, AwmError> {
    let mut out: HashMap<String, MilestoneTaskCounts> = HashMap::new();
    for (milestone_id, status, n) in repo::live_task_counts(conn, project_id).await? {
        let c = out.entry(milestone_id).or_insert_with(empty_counts);
        match status.as_str() {
            "todo" => c.todo += n,
            "in_progress" => c.in_progress += n,
            "in_review" => c.in_review += n,
            "done" => c.done += n,
            "blocked" => c.blocked += n,
            _ => {}
        }
        c.total += n;
    }
    Ok(out)
}

fn fc_milestone(r: &MilestonesRow) -> ForecastMilestone {
    ForecastMilestone {
        id: r.id.clone(),
        name: r.name.clone(),
        due_date: r.due_date.clone(),
        created_at: r.created_at.clone(),
    }
}

fn summary(f: &MilestoneForecast) -> MilestoneForecastSummary {
    MilestoneForecastSummary {
        eta_date: f.eta_date.clone(),
        risk: f.risk,
        uncertain: f.uncertain,
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone)]
pub struct MilestonesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for MilestonesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

impl MilestonesService {
    /// Runs a mutation, then marks the acting agent as seen (after commit).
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
        t: ActivityType,
        p: Value,
    ) -> Result<(), AwmError> {
        let input = RecordActivityInput {
            agent_id: actor.agent_id.clone(),
            ..RecordActivityInput::new(project_id, t, payload(p))
        };
        self.activity.record(tx, input, Default::default()).await?;
        Ok(())
    }

    // --- reads

    /// Milestones of the project ordered by name, with live task counts; NotFound for an unknown project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<MilestoneWithCounts>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_project(&mut c, project_id).await?;
        let counts = counts_of(&mut c, project_id).await?;
        Ok(repo::list_plain(&mut c, project_id)
            .await?
            .iter()
            .map(|r| MilestoneWithCounts {
                milestone: to_milestone(r),
                task_counts: counts.get(&r.id).cloned().unwrap_or_else(empty_counts),
            })
            .collect())
    }

    /// One page of `list` with the completed milestones (tasks, all done) moved last, name order kept within each
    /// group, and the project's milestone `total` (CONTRACT "Pagination"). `now_ms` (default: now) drives the
    /// forecast summaries.
    pub async fn page(
        &self,
        project_id: &str,
        query: &MilestonesPageQuery,
        now_ms_opt: Option<i64>,
    ) -> Result<MilestonesPage, AwmError> {
        let all = self.list(project_id).await?;
        let completed = |m: &MilestoneWithCounts| {
            m.task_counts.total > 0 && m.task_counts.done == m.task_counts.total
        };
        let (done, open): (Vec<_>, Vec<_>) = all.iter().partition(|m| completed(m));
        let ordered: Vec<&MilestoneWithCounts> = open.into_iter().chain(done).collect();
        let from = query.offset.max(0) as usize;
        let to = (query.offset + query.limit).max(0) as usize;
        let at = now_ms_opt.unwrap_or_else(now_ms);
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut items = Vec::new();
        for m in ordered.iter().skip(from).take(to.saturating_sub(from)) {
            // Forecast only for milestones that show a risk chip: due date and open work.
            let mut forecast = None;
            if m.milestone.due_date.is_some() && m.task_counts.done < m.task_counts.total {
                let f = forecast_of(
                    &mut c,
                    &ForecastMilestone {
                        id: m.milestone.id.clone(),
                        name: m.milestone.name.clone(),
                        due_date: m.milestone.due_date.clone(),
                        created_at: m.milestone.created_at.clone(),
                    },
                    project_id,
                    at,
                )
                .await?;
                forecast = Some(summary(&f));
            }
            items.push(MilestonePageItem {
                milestone: (*m).clone(),
                forecast: Some(forecast),
            });
        }
        Ok(MilestonesPage {
            items,
            total: all.len() as i64,
        })
    }

    /// Burn-down + ETA + risk of one milestone; NotFound for an unknown id. `now_ms`: default now.
    pub async fn forecast(
        &self,
        id: &str,
        now_ms_opt: Option<i64>,
    ) -> Result<MilestoneForecast, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let r = must_get_row(&mut c, id).await?;
        forecast_of(
            &mut c,
            &fc_milestone(&r),
            &r.project_id,
            now_ms_opt.unwrap_or_else(now_ms),
        )
        .await
    }

    /// ETA / risk of every milestone of the project, by lower-cased name (MCP `list_milestones`).
    pub async fn forecast_summaries(
        &self,
        project_id: &str,
        now_ms_opt: Option<i64>,
    ) -> Result<HashMap<String, MilestoneForecastSummary>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_project(&mut c, project_id).await?;
        let at = now_ms_opt.unwrap_or_else(now_ms);
        let mut out = HashMap::new();
        for r in repo::list_plain(&mut c, project_id).await? {
            let f = forecast_of(&mut c, &fc_milestone(&r), project_id, at).await?;
            out.insert(r.name.to_lowercase(), summary(&f));
        }
        Ok(out)
    }

    /// Milestones of all projects with open work and a risk of `at_risk` / `late` (overview tile), late first, then
    /// by due date and name. Milestones without a due date are never at risk.
    pub async fn at_risk(
        &self,
        project_names: &HashMap<String, String>,
        now_ms_opt: Option<i64>,
    ) -> Result<Vec<OverviewMilestone>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let at = now_ms_opt.unwrap_or_else(now_ms);
        // Milestones without live open tasks are never at risk: skip their activity replay.
        let with_open: HashSet<String> = fc_repo::ids_with_open_tasks(&mut c)
            .await?
            .into_iter()
            .collect();
        let mut out = Vec::new();
        for m in fc_repo::with_due_date(&mut c).await? {
            if !with_open.contains(&m.id) {
                continue;
            }
            let f = forecast_of(&mut c, &fc_milestone(&m), &m.project_id, at).await?;
            if f.risk == MilestoneRisk::Ok {
                continue;
            }
            out.push(OverviewMilestone {
                forecast: summary(&f),
                id: m.id.clone(),
                project_id: m.project_id.clone(),
                project_name: project_names
                    .get(&m.project_id)
                    .cloned()
                    .unwrap_or_default(),
                name: m.name.clone(),
                due_date: m.due_date.clone(),
                open: f.open,
            });
        }
        let rank = |r: &OverviewMilestone| u8::from(r.forecast.risk != MilestoneRisk::Late);
        out.sort_by(|a, b| {
            rank(a)
                .cmp(&rank(b))
                .then_with(|| {
                    a.due_date
                        .as_deref()
                        .unwrap_or("")
                        .cmp(b.due_date.as_deref().unwrap_or(""))
                })
                .then_with(|| locale_cmp(&a.name, &b.name))
        });
        Ok(out)
    }

    pub async fn get(&self, id: &str) -> Result<Option<Milestone>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::get(&mut c, id).await?.as_ref().map(to_milestone))
    }

    pub async fn must_get(&self, id: &str) -> Result<Milestone, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(to_milestone(&must_get_row(&mut c, id).await?))
    }

    /// Case-insensitive.
    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<Milestone>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::get_by_name(&mut c, project_id, name.trim())
            .await?
            .as_ref()
            .map(to_milestone))
    }

    /// NotFound whose message lists the available names, so an agent can self-correct.
    pub async fn must_get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Milestone, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_by_name_in(&mut c, project_id, name).await
    }

    // --- writes

    /// Conflict when the name is taken (case-insensitively) in the project.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateMilestoneInput,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        let (this, pid, a) = (self.clone(), project_id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, &pid, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: CreateMilestoneInput,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        must_get_project(tx.conn(), project_id).await?;
        if repo::get_by_name(tx.conn(), project_id, input.name.trim())
            .await?
            .is_some()
        {
            return Err(name_taken(&input.name));
        }
        let app_type_id = resolve_ref_in(
            tx.conn(),
            project_id,
            input.app_type.as_deref().map(Some),
            input.app_type_id.as_deref().map(Some),
        )
        .await?
        .flatten();
        let ts = now();
        let row = MilestonesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name,
            description: input.description,
            due_date: input.due_date,
            app_type_id,
            created_at: ts.clone(),
            updated_at: ts,
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| unique(&row.name, e))?;
        let mut p = json!({"name": row.name});
        if let Some(d) = row.due_date.as_deref().filter(|d| !d.is_empty()) {
            p["dueDate"] = json!(d);
        }
        if let Some(a) = &row.app_type_id {
            p["appTypeId"] = json!(a);
        }
        self.record(tx, project_id, actor, ActivityType::MilestoneCreated, p)
            .await?;
        milestone_changed(tx, project_id);
        Ok(to_milestone(&row))
    }

    /// Diffs the fields; a no-op writes no activity and emits nothing. Rename conflict: Conflict.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateMilestoneInput,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        let (this, id_c, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.update_in(tx, &id_c, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: UpdateMilestoneInput,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        let mut next = cur.clone();
        let mut changed: Vec<&str> = Vec::new();
        if let Some(name) = &input.name
            && *name != cur.name
        {
            if let Some(other) = repo::get_by_name(tx.conn(), &cur.project_id, name.trim()).await?
                && other.id != cur.id
            {
                return Err(name_taken(name));
            }
            next.name = name.clone();
            changed.push("name");
        }
        if let Some(d) = &input.description
            && *d != cur.description
        {
            next.description = d.clone();
            changed.push("description");
        }
        if let Some(d) = &input.due_date
            && *d != cur.due_date
        {
            next.due_date = d.clone();
            changed.push("dueDate");
        }
        let app_type_id = resolve_ref_in(
            tx.conn(),
            &cur.project_id,
            input.app_type.as_ref().map(|o| o.as_deref()),
            input.app_type_id.as_ref().map(|o| o.as_deref()),
        )
        .await?;
        let app_type_changed = matches!(&app_type_id, Some(a) if *a != cur.app_type_id);
        if let Some(a) = app_type_id.filter(|_| app_type_changed) {
            next.app_type_id = a;
            changed.push("appTypeId");
        }
        if changed.is_empty() {
            return Ok(to_milestone(&cur));
        }
        next.updated_at = now();
        repo::update_fields(tx.conn(), &next)
            .await
            .map_err(|e| unique(&next.name, e))?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::MilestoneUpdated,
            json!({"name": next.name, "changed": changed}),
        )
        .await?;
        milestone_changed(tx, &cur.project_id);
        // Its untyped tasks inherit the type on read: their cards re-render.
        if app_type_changed {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        Ok(to_milestone(&next))
    }

    /// MCP `set_milestone`: updates the description / due date / app type (unless omitted) of the milestone with this
    /// name, or creates it. The stored name keeps its original case. Last writer wins. Returns `(milestone, created)`.
    pub async fn upsert_by_name(
        &self,
        input: SetMilestoneInput,
        actor: &Actor,
    ) -> Result<(Milestone, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_get_project(tx.conn(), &input.project_id).await?;
                    let cur =
                        repo::get_by_name(tx.conn(), &input.project_id, input.name.trim()).await?;
                    if let Some(cur) = cur {
                        let patch = UpdateMilestoneInput {
                            name: None,
                            description: input.description,
                            due_date: input.due_date,
                            app_type_id: None,
                            app_type: input.app_type,
                        };
                        let m = this.update_in(tx, &cur.id, patch, &a).await?;
                        return Ok((m, false));
                    }
                    let create = CreateMilestoneInput {
                        name: input.name,
                        description: input.description.flatten(),
                        due_date: input.due_date.flatten(),
                        app_type_id: None,
                        app_type: input.app_type.flatten(),
                    };
                    let m = this.create_in(tx, &input.project_id, create, &a).await?;
                    Ok((m, true))
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Hard delete; its tasks stay and lose their milestone.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<Milestone, AwmError> {
        let (this, id_c, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_in(tx, &id_c, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn delete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        let detached = repo::live_task_count(tx.conn(), id).await?;
        // Every task that loses the milestone (deleted ones too): time travel puts it back on them.
        let task_ids = repo::all_task_ids(tx.conn(), id).await?;
        // ON DELETE SET NULL detaches the tasks (live and deleted ones) in the same statement.
        repo::delete(tx.conn(), id).await?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::MilestoneDeleted,
            json!({"name": cur.name, "detachedTasks": detached, "milestoneId": id, "taskIds": task_ids}),
        )
        .await?;
        milestone_changed(tx, &cur.project_id);
        if detached > 0 {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        Ok(to_milestone(&cur))
    }

    /// MCP `delete_milestone`: NotFound (listing the available names) for an unknown name.
    pub async fn delete_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<Milestone, AwmError> {
        let (this, pid, n, a) = (
            self.clone(),
            project_id.to_string(),
            name.to_string(),
            actor.clone(),
        );
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_get_project(tx.conn(), &pid).await?;
                    let m = must_get_by_name_in(tx.conn(), &pid, &n).await?;
                    this.delete_in(tx, &m.id, &a).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }
}

#[cfg(test)]
mod tests;
