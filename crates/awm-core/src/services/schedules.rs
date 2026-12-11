//! Recurring tasks (`services/schedules.ts`, CONTRACT "Recurring tasks"): named per-project cron schedules. Each run
//! creates one task titled `<title> <YYYY-MM-DD>` (the run's date in the schedule's time zone) with the schedule's
//! description, template steps, milestone and labels; while the previous run's task is still open (live, not done) the
//! new one is `blockedBy` it. Config writes record `schedule.*` activity (taskId null) and emit `schedule.changed`; a
//! run records the task's own `task.created` (with `scheduleId` / `schedule`) and emits `schedule.changed`.
//! SQL lives in `awm_db::repo::schedules`.
//!
//! The scheduler loop (another ticket) calls [`SchedulesService::run_due`] once per tick.
//!
//! DEVIATION (tasks: no `create_in(tx, ..)`): `TasksService::create` opens its own transaction, so a run is the task's
//! transaction followed by the schedule's, not one. `run_due` therefore first claims the due row (moves `next_run_at`
//! past `at` in a write transaction, so another process does not run it too) and puts the old value back with the
//! failure bookkeeping when the task cannot be created. Once tasks exposes a transaction form, fold the three back
//! into one `mutate` as in Node.
//!
//! STAND-INs: `labels.resolveNames` / label names read through `awm_db::repo::templates`, `milestones.mustGetByName`
//! through `awm_db::repo::tasks::standins`, until those services are ported.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::cron_due::{iso_ms, latest_run_up_to, next_cron_run_iso, parse_ms};
use super::tasks::{CreateOpts, ScheduleRef, TasksService};
use super::templates::TemplatesService;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::schedules::{self as repo, ScheduleView};
use awm_db::repo::tasks::standins as ms_repo;
use awm_db::repo::templates as labels_repo;
use awm_db::rows::SchedulesRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::cron::{canonical_time_zone, zoned_date};
use awm_shared::model_a::{ActivityType, MAX_LABELS_PER_TASK};
use awm_shared::model_b::{
    CreateScheduleInput, DEFAULT_SCHEDULE_TIMEZONE, Patch, SCHEDULE_AUTO_DISABLE_AFTER,
    SCHEDULE_RETRY_BASE_MS, SCHEDULE_RETRY_MAX_MS, Schedule, ScheduleRunResult, SetScheduleInput,
    UpdateScheduleInput,
};
use awm_shared::model_c::{CreateTaskFields, CreateTaskInput};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Settings of the service; tests inject a clock (Node `config.clock`) for `nextRunAt` and "run now".
#[derive(Clone)]
pub struct SchedulesConfig {
    pub clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl Default for SchedulesConfig {
    fn default() -> Self {
        Self {
            clock: Arc::new(Utc::now),
        }
    }
}

/// One schedule the scheduler could not run (retried after a backoff, or disabled after too many failures).
#[derive(Debug, Clone)]
pub struct ScheduleRunFailure {
    pub schedule_id: String,
    pub name: String,
    pub error: AwmError,
    /// Failed runs in a row, this one included.
    pub failures: i64,
    /// True when this failure disabled the schedule (SCHEDULE_AUTO_DISABLE_AFTER).
    pub disabled: bool,
}

#[derive(Debug, Clone, Default)]
pub struct RunDueResult {
    pub created: Vec<ScheduleRunResult>,
    pub failed: Vec<ScheduleRunFailure>,
}

/// Max chars of the stored `lastError`.
const LAST_ERROR_MAX: usize = 500;

/// Wait after the n-th failure in a row (n >= 1) before the next attempt: 1, 2, 4, ... min, capped at 1 h.
pub fn schedule_retry_delay_ms(failures: i64) -> i64 {
    let exp = (failures - 1).clamp(0, 32) as u32;
    SCHEDULE_RETRY_BASE_MS
        .saturating_mul(2i64.saturating_pow(exp))
        .min(SCHEDULE_RETRY_MAX_MS)
}

/// `errorText`: the error's message, clipped to LAST_ERROR_MAX UTF-16 units. A database failure keeps SQLite's own
/// message (what Node's `SqliteError.message` is), not the generic 500 text.
fn error_text(error: &AwmError) -> String {
    let text = match error {
        AwmError::Internal(d) => {
            let d = d
                .strip_prefix("error returned from database: ")
                .unwrap_or(d);
            match (d.starts_with("(code: "), d.find(") ")) {
                (true, Some(i)) => d[i + 2..].to_string(),
                _ => d.to_string(),
            }
        }
        e => e.message().to_string(),
    };
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > LAST_ERROR_MAX {
        format!(
            "{}…",
            String::from_utf16_lossy(&units[..LAST_ERROR_MAX - 1])
        )
    } else {
        text
    }
}

/// Field names in `schedule.updated {changed}` (the API names: `template` / `milestone`, not the ids).
/// Edits that may fix a failing schedule: they reset its failure bookkeeping.
const RESETS_FAILURES: [&str; 5] = ["template", "labels", "milestone", "cron", "timezone"];

fn same_set(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|x| b.contains(x))
}

fn not_found_listing(entity: &str, name: &str, names: &[String]) -> AwmError {
    let avail = if names.is_empty() {
        "none defined".to_string()
    } else {
        format!("available: {}", names.join(", "))
    };
    AwmError::NotFound(format!("{entity} not found: {name} ({avail})"))
}

/// A UNIQUE violation (another process inserted the same name first) becomes a Conflict.
fn map_unique(name: &str, e: awm_db::sqlx::Error) -> AwmError {
    if let awm_db::sqlx::Error::Database(d) = &e
        && d.is_unique_violation()
    {
        return AwmError::Conflict(format!("Schedule name already exists: {name}"));
    }
    e.into()
}

fn to_json(v: &[String]) -> Result<String, AwmError> {
    serde_json::to_string(v).map_err(|e| AwmError::Internal(e.to_string()))
}

/// The row's label ids that still exist.
fn live_label_ids(row: &SchedulesRow, names: &HashMap<String, String>) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(&row.label_ids)
        .unwrap_or_default()
        .into_iter()
        .filter(|id| names.contains_key(id))
        .collect()
}

/// The next scheduled run after `from_ms` as ISO, or None while disabled / when the expression never fires again.
fn next_run_after(
    cron: &str,
    timezone: &str,
    enabled: bool,
    from_ms: i64,
) -> Result<Option<String>, AwmError> {
    if !enabled {
        return Ok(None);
    }
    next_cron_run_iso(cron, from_ms, timezone)
}

fn changed_event(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(
        ServerEventType::ScheduleChanged,
        project_id,
    ));
}

/// Label names of the project by id.
async fn label_names_by_id(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<HashMap<String, String>, AwmError> {
    Ok(labels_repo::label_names_by_id(conn, project_id)
        .await?
        .into_iter()
        .collect())
}

/// STAND-IN (labels, `resolveNames`): label ids for names, deduplicated, in input order; unknown name -> NotFound
/// listing the available ones.
async fn label_ids_for(
    conn: &mut SqliteConnection,
    project_id: &str,
    names: &[String],
) -> Result<Vec<String>, AwmError> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        let Some(l) = labels_repo::label_by_name(conn, project_id, name).await? else {
            return Err(not_found_listing(
                "Label",
                name,
                &labels_repo::label_names(conn, project_id).await?,
            ));
        };
        if !out.contains(&l.id) {
            out.push(l.id);
        }
    }
    Ok(out)
}

/// STAND-IN (milestones, `mustGetByName`): the milestone id for a name; NotFound listing the available names.
async fn milestone_id_for(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<String, AwmError> {
    match ms_repo::milestone_by_name(conn, project_id, name).await? {
        Some(m) => Ok(m.id),
        None => Err(not_found_listing(
            "Milestone",
            name,
            &ms_repo::milestone_names(conn, project_id).await?,
        )),
    }
}

/// Template / milestone names -> ids in the project; `Some(None)` clears, `None` = not mentioned.
async fn resolve_refs(
    conn: &mut SqliteConnection,
    project_id: &str,
    template: &Patch<String>,
    milestone: &Patch<String>,
) -> Result<(Patch<String>, Patch<String>), AwmError> {
    let template_id = match template {
        None => None,
        Some(None) => Some(None),
        Some(Some(n)) => Some(Some(
            TemplatesService::must_get_by_name_in(conn, project_id, n)
                .await?
                .id,
        )),
    };
    let milestone_id = match milestone {
        None => None,
        Some(None) => Some(None),
        Some(Some(n)) => Some(Some(milestone_id_for(conn, project_id, n).await?)),
    };
    Ok((template_id, milestone_id))
}

/// Each run's task gets the schedule's labels plus the template's (deduplicated union, see `tasks.create`), so a
/// union over MAX_LABELS_PER_TASK would fail every run: reject it when the schedule is written instead.
async fn assert_combined_label_count(
    conn: &mut SqliteConnection,
    project_id: &str,
    label_ids: &[String],
    template_id: Option<&str>,
) -> Result<(), AwmError> {
    let template = match template_id {
        Some(id) => TemplatesService::get_in(conn, id).await?,
        None => None,
    };
    let template_label_ids = match template {
        Some(t) => {
            TemplatesService::for_task_in(conn, project_id, &t.name)
                .await?
                .label_ids
        }
        None => Vec::new(),
    };
    let union: HashSet<&String> = label_ids.iter().chain(&template_label_ids).collect();
    if union.len() > MAX_LABELS_PER_TASK {
        return Err(AwmError::Conflict(format!(
            "Too many labels (max {MAX_LABELS_PER_TASK}) including the template's"
        )));
    }
    Ok(())
}

async fn must_have_project(conn: &mut SqliteConnection, project_id: &str) -> Result<(), AwmError> {
    if awm_db::repo::projects::get(conn, project_id)
        .await?
        .is_none()
    {
        return Err(AwmError::not_found("Project", project_id, None));
    }
    Ok(())
}

fn to_schedule(v: ScheduleView, names: &HashMap<String, String>) -> Schedule {
    let labels = live_label_ids(&v.row, names)
        .iter()
        .map(|id| names[id].clone())
        .collect();
    let r = v.row;
    Schedule {
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        cron: r.cron,
        timezone: r.timezone,
        title: r.title,
        description: r.description,
        template_id: r.template_id,
        template: v.template,
        milestone_id: r.milestone_id,
        milestone: v.milestone,
        labels,
        enabled: r.enabled,
        consecutive_failures: r.consecutive_failures,
        last_error: r.last_error,
        last_failed_at: r.last_failed_at,
        last_run_at: r.last_run_at,
        next_run_at: r.next_run_at,
        last_task_id: r.last_task_id,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

async fn get_in(conn: &mut SqliteConnection, id: &str) -> Result<Option<Schedule>, AwmError> {
    let Some(v) = repo::view_by_id(conn, id).await? else {
        return Ok(None);
    };
    let names = label_names_by_id(conn, &v.row.project_id).await?;
    Ok(Some(to_schedule(v, &names)))
}

async fn must_get_in(conn: &mut SqliteConnection, id: &str) -> Result<Schedule, AwmError> {
    get_in(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Schedule", id, None))
}

async fn list_in(conn: &mut SqliteConnection, project_id: &str) -> Result<Vec<Schedule>, AwmError> {
    must_have_project(conn, project_id).await?;
    let names = label_names_by_id(conn, project_id).await?;
    Ok(repo::views_of_project(conn, project_id)
        .await?
        .into_iter()
        .map(|v| to_schedule(v, &names))
        .collect())
}

async fn must_get_row(conn: &mut SqliteConnection, id: &str) -> Result<SchedulesRow, AwmError> {
    repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Schedule", id, None))
}

/// Case-insensitive lookup (the column is COLLATE NOCASE).
async fn get_row_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<Option<SchedulesRow>, AwmError> {
    Ok(repo::get_by_name(conn, project_id, name.trim()).await?)
}

/// NotFound whose message lists the available names, so an agent can self-correct.
async fn must_get_row_by_name(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<SchedulesRow, AwmError> {
    if let Some(s) = get_row_by_name(conn, project_id, name).await? {
        return Ok(s);
    }
    let names: Vec<String> = list_in(conn, project_id)
        .await?
        .into_iter()
        .map(|s| s.name)
        .collect();
    Err(not_found_listing("Schedule", name, &names))
}

/// The previous run's task when it is still open (live and not done), for the new task's `blockedBy`.
async fn open_previous(
    conn: &mut SqliteConnection,
    task_id: Option<&str>,
) -> Result<Option<String>, AwmError> {
    let Some(id) = task_id else { return Ok(None) };
    Ok(match repo::task_state(conn, id).await? {
        Some((status, None)) if status != "done" => Some(id.to_string()),
        _ => None,
    })
}

/// A failing schedule waits for its backoff.
fn backing_off(r: &SchedulesRow, at_ms: i64) -> bool {
    r.consecutive_failures > 0
        && r.last_failed_at
            .as_deref()
            .and_then(parse_ms)
            .is_some_and(|f| f + schedule_retry_delay_ms(r.consecutive_failures) > at_ms)
}

#[derive(Clone)]
pub struct SchedulesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    tasks: Arc<TasksService>,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl Service for SchedulesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            tasks: svc.get::<TasksService>(),
            clock: svc.config::<SchedulesConfig>().clock.clone(),
        }
    }
}

impl SchedulesService {
    fn clock_ms(&self) -> i64 {
        (self.clock)().timestamp_millis()
    }

    /// Runs after a mutation commits: marks the acting agent as seen.
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    // --- reads

    /// Schedules of the project ordered by name; NotFound for an unknown project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<Schedule>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        list_in(&mut c, project_id).await
    }

    pub async fn get(&self, id: &str) -> Result<Option<Schedule>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        get_in(&mut c, id).await
    }

    pub async fn must_get(&self, id: &str) -> Result<Schedule, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_in(&mut c, id).await
    }

    // --- config writes

    /// Conflict when the name is taken (case-insensitively); an unknown template / milestone / label is NotFound.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateScheduleInput,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        let (this, pid, a) = (self.clone(), project_id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, &pid, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `create` inside the caller's transaction (no touch).
    pub async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: &CreateScheduleInput,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        must_have_project(tx.conn(), project_id).await?;
        if get_row_by_name(tx.conn(), project_id, &input.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Schedule name already exists: {}",
                input.name
            )));
        }
        let template = input.template.clone().map(Some);
        let milestone = input.milestone.clone().map(Some);
        let (template_id, milestone_id) =
            resolve_refs(tx.conn(), project_id, &template, &milestone).await?;
        let (template_id, milestone_id) = (template_id.flatten(), milestone_id.flatten());
        let label_ids = label_ids_for(
            tx.conn(),
            project_id,
            input.labels.as_deref().unwrap_or_default(),
        )
        .await?;
        assert_combined_label_count(tx.conn(), project_id, &label_ids, template_id.as_deref())
            .await?;
        let ts = now();
        let timezone = canonical_time_zone(
            input
                .timezone
                .as_deref()
                .unwrap_or(DEFAULT_SCHEDULE_TIMEZONE),
        );
        let enabled = input.enabled.unwrap_or(true);
        let row = SchedulesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            cron: input.cron.clone(),
            next_run_at: next_run_after(&input.cron, &timezone, enabled, self.clock_ms())?,
            timezone,
            title: input.title.clone(),
            description: input.description.clone(),
            template_id,
            milestone_id,
            enabled,
            last_run_at: None,
            last_task_id: None,
            created_at: ts.clone(),
            updated_at: ts,
            label_ids: to_json(&label_ids)?,
            consecutive_failures: 0,
            last_error: None,
            last_failed_at: None,
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| map_unique(&input.name, e))?;
        let mut payload = Map::new();
        payload.insert("name".into(), row.name.clone().into());
        payload.insert("cron".into(), row.cron.clone().into());
        payload.insert("timezone".into(), row.timezone.clone().into());
        payload.insert("enabled".into(), row.enabled.into());
        let mut rec = RecordActivityInput::new(project_id, ActivityType::ScheduleCreated, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, project_id);
        must_get_in(tx.conn(), &row.id).await
    }

    /// Diffs the fields; a no-op writes no activity and emits nothing. A changed cron / time zone or `enabled`
    /// recomputes `next_run_at` from now (None while disabled). Rename conflict: Conflict.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateScheduleInput,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.update_in(tx, &id, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `update` inside the caller's transaction (no touch).
    pub async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: &UpdateScheduleInput,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        if let Some(name) = input.name.as_ref().filter(|n| **n != cur.name)
            && let Some(other) = get_row_by_name(tx.conn(), &cur.project_id, name).await?
            && other.id != cur.id
        {
            return Err(AwmError::Conflict(format!(
                "Schedule name already exists: {name}"
            )));
        }
        let (template_id, milestone_id) = resolve_refs(
            tx.conn(),
            &cur.project_id,
            &input.template,
            &input.milestone,
        )
        .await?;
        let mut next = cur.clone();
        let mut changed: Vec<&'static str> = Vec::new();
        macro_rules! set {
            ($field:literal, $key:ident, $value:expr) => {
                if let Some(v) = $value
                    && v != cur.$key
                {
                    next.$key = v;
                    changed.push($field);
                }
            };
        }
        set!("name", name, input.name.clone());
        set!("cron", cron, input.cron.clone());
        set!(
            "timezone",
            timezone,
            input.timezone.as_deref().map(canonical_time_zone)
        );
        set!("title", title, input.title.clone());
        set!("description", description, input.description.clone());
        set!("template", template_id, template_id);
        set!("milestone", milestone_id, milestone_id);
        let names = label_names_by_id(tx.conn(), &cur.project_id).await?;
        let live = live_label_ids(&cur, &names);
        let mut labels = live.clone();
        if let Some(l) = &input.labels {
            let wanted = label_ids_for(tx.conn(), &cur.project_id, l).await?;
            if !same_set(&wanted, &live) {
                next.label_ids = to_json(&wanted)?;
                labels = wanted;
                changed.push("labels");
            }
        }
        set!("enabled", enabled, input.enabled);
        if changed.is_empty() {
            return must_get_in(tx.conn(), id).await;
        }
        if changed.contains(&"labels") || changed.contains(&"template") {
            assert_combined_label_count(
                tx.conn(),
                &cur.project_id,
                &labels,
                next.template_id.as_deref(),
            )
            .await?;
        }
        // Re-enabling, or an edit that may fix what made runs fail, starts the failure count afresh (so the next run is
        // not held back by the backoff; also after an auto-disable).
        if (next.enabled && !cur.enabled) || changed.iter().any(|f| RESETS_FAILURES.contains(f)) {
            next.consecutive_failures = 0;
            next.last_error = None;
            next.last_failed_at = None;
        }
        // A new cron / time zone, or (re-)enabling, schedules from now; disabling clears next_run_at.
        if changed
            .iter()
            .any(|f| matches!(*f, "cron" | "timezone" | "enabled"))
        {
            next.next_run_at =
                next_run_after(&next.cron, &next.timezone, next.enabled, self.clock_ms())?;
        }
        next.updated_at = now();
        repo::update(tx.conn(), &next)
            .await
            .map_err(|e| map_unique(&next.name, e))?;
        let mut payload = Map::new();
        payload.insert("name".into(), next.name.clone().into());
        payload.insert("changed".into(), json!(changed));
        let mut rec = RecordActivityInput::new(
            cur.project_id.clone(),
            ActivityType::ScheduleUpdated,
            payload,
        );
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, &cur.project_id);
        must_get_in(tx.conn(), id).await
    }

    /// MCP `set_schedule`: updates the given fields of the schedule with this name (omitted = keep), or creates it
    /// (then `cron` and `title` are required: InvalidInput). The stored name keeps its original case. Returns
    /// `(schedule, created)`.
    pub async fn upsert_by_name(
        &self,
        input: SetScheduleInput,
        actor: &Actor,
    ) -> Result<(Schedule, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let pid = input.project_id.clone();
                    must_have_project(tx.conn(), &pid).await?;
                    if let Some(cur) = get_row_by_name(tx.conn(), &pid, &input.name).await? {
                        let fields = UpdateScheduleInput {
                            name: None,
                            cron: input.cron,
                            timezone: input.timezone,
                            title: input.title,
                            description: input.description,
                            template: input.template,
                            milestone: input.milestone,
                            labels: input.labels,
                            enabled: input.enabled,
                        };
                        return Ok((this.update_in(tx, &cur.id, &fields, &a).await?, false));
                    }
                    let (Some(cron), Some(title)) = (input.cron, input.title) else {
                        return Err(AwmError::InvalidInput(format!(
                            "Schedule not found: {}; creating it needs cron and title",
                            input.name
                        )));
                    };
                    let create = CreateScheduleInput {
                        name: input.name,
                        cron,
                        title,
                        timezone: input.timezone,
                        description: input.description.flatten(),
                        template: input.template.flatten(),
                        milestone: input.milestone.flatten(),
                        labels: input.labels,
                        enabled: input.enabled,
                    };
                    Ok((this.create_in(tx, &pid, &create, &a).await?, true))
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Hard delete; the tasks it created stay.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<Schedule, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_in(tx, &id, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `delete` inside the caller's transaction (no touch).
    pub async fn delete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        let cur = must_get_in(tx.conn(), id).await?;
        repo::delete(tx.conn(), id).await?;
        let mut payload = Map::new();
        payload.insert("name".into(), cur.name.clone().into());
        let mut rec = RecordActivityInput::new(
            cur.project_id.clone(),
            ActivityType::ScheduleDeleted,
            payload,
        );
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, &cur.project_id);
        Ok(cur)
    }

    /// MCP `delete_schedule`: NotFound (listing the available names) for an unknown name.
    pub async fn delete_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<Schedule, AwmError> {
        let (this, pid, name, a) = (
            self.clone(),
            project_id.to_string(),
            name.to_string(),
            actor.clone(),
        );
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_have_project(tx.conn(), &pid).await?;
                    let row = must_get_row_by_name(tx.conn(), &pid, &name).await?;
                    this.delete_in(tx, &row.id, &a).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    // --- runs

    /// Creates the run's task, then records the run on the schedule. `date_ms` is the instant whose calendar day (in
    /// the schedule's zone) goes into the title: the scheduled time for a due run, now for "run now". A due run moves
    /// `next_run_at` to the first occurrence after `at_ms` (missed occurrences are not replayed); "run now" keeps it.
    async fn run_row(
        &self,
        cur: &SchedulesRow,
        at_ms: i64,
        date_ms: i64,
        manual: bool,
        actor: &Actor,
    ) -> Result<ScheduleRunResult, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let previous = open_previous(&mut c, cur.last_task_id.as_deref()).await?;
        let template = match &cur.template_id {
            Some(id) => TemplatesService::get_in(&mut c, id).await?,
            None => None,
        };
        let names = label_names_by_id(&mut c, &cur.project_id).await?;
        drop(c);
        let label_ids = live_label_ids(cur, &names);
        let day = zoned_date(date_ms, &cur.timezone).ok_or_else(|| {
            AwmError::InvalidInput(format!("Invalid time zone: {}", cur.timezone))
        })?;
        let mut f = Map::new();
        f.insert("title".into(), format!("{} {day}", cur.title).into());
        if let Some(d) = cur.description.as_ref().filter(|d| !d.is_empty()) {
            f.insert("description".into(), d.clone().into());
        }
        if let Some(t) = template {
            f.insert("template".into(), t.name.into());
        }
        if let Some(m) = &cur.milestone_id {
            f.insert("milestoneId".into(), m.clone().into());
        }
        if !label_ids.is_empty() {
            f.insert("labelIds".into(), json!(label_ids));
        }
        if let Some(p) = previous {
            f.insert("blockedBy".into(), json!([p]));
        }
        let task: CreateTaskFields = serde_json::from_value(Value::Object(f))
            .map_err(|e| AwmError::Internal(format!("schedule run fields: {e}")))?;
        let created = self
            .tasks
            .create(
                CreateTaskInput {
                    project_id: cur.project_id.clone(),
                    agent_id: None,
                    task,
                },
                actor,
                CreateOpts {
                    schedule: Some(ScheduleRef {
                        id: cur.id.clone(),
                        name: cur.name.clone(),
                        run: if manual { "manual" } else { "auto" }.into(),
                    }),
                    ..Default::default()
                },
            )
            .await?;
        let (sid, pid, task_id) = (
            cur.id.clone(),
            cur.project_id.clone(),
            created.task.id.clone(),
        );
        let next_run_at = if manual {
            None
        } else {
            Some(next_run_after(
                &cur.cron,
                &cur.timezone,
                cur.enabled,
                at_ms,
            )?)
        };
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut row = must_get_row(tx.conn(), &sid).await?;
                    row.last_run_at = Some(iso_ms(at_ms));
                    row.last_task_id = Some(task_id.clone());
                    row.consecutive_failures = 0;
                    row.last_error = None;
                    row.last_failed_at = None;
                    if let Some(n) = next_run_at {
                        row.next_run_at = n;
                    }
                    repo::update(tx.conn(), &row).await?;
                    changed_event(tx, &pid);
                    Ok(ScheduleRunResult {
                        schedule: must_get_in(tx.conn(), &sid).await?,
                        task_id,
                    })
                })
            })
            .await
    }

    /// "Run now": creates the task at once (also while disabled); `next_run_at` is unchanged.
    pub async fn run_now(&self, id: &str, actor: &Actor) -> Result<ScheduleRunResult, AwmError> {
        let cur = {
            let mut c = self.ctx.db.pool().acquire().await?;
            must_get_row(&mut c, id).await?
        };
        let at = self.clock_ms();
        let out = self.run_row(&cur, at, at, true, actor).await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// MCP `run_schedule`: "run now" by name (NotFound listing the available names for an unknown one).
    pub async fn run_now_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<ScheduleRunResult, AwmError> {
        let cur = {
            let mut c = self.ctx.db.pool().acquire().await?;
            must_have_project(&mut c, project_id).await?;
            must_get_row_by_name(&mut c, project_id, name).await?
        };
        let at = self.clock_ms();
        let out = self.run_row(&cur, at, at, true, actor).await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// Bookkeeping of a failed scheduled run (its own transaction): puts back the claimed `next_run_at` (`restore`),
    /// counts the failure and, at SCHEDULE_AUTO_DISABLE_AFTER in a row, disables the schedule (`next_run_at` None) with
    /// activity `schedule.disabled {name, failures, error}` (no agent). Never fails: the scheduler goes on.
    async fn record_failure(
        &self,
        id: &str,
        at_ms: i64,
        error: &AwmError,
        restore: Option<Option<String>>,
    ) -> (i64, bool) {
        let (this, id, last_error) = (self.clone(), id.to_string(), error_text(error));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(mut row) = repo::get(tx.conn(), &id).await? else {
                        return Ok((0, false));
                    };
                    let failures = row.consecutive_failures + 1;
                    let disabled = row.enabled && failures >= SCHEDULE_AUTO_DISABLE_AFTER;
                    if let Some(n) = restore {
                        row.next_run_at = n;
                    }
                    row.consecutive_failures = failures;
                    row.last_error = Some(last_error.clone());
                    row.last_failed_at = Some(iso_ms(at_ms));
                    if disabled {
                        row.enabled = false;
                        row.next_run_at = None;
                        row.updated_at = now();
                    }
                    repo::update(tx.conn(), &row).await?;
                    if disabled {
                        let mut payload = Map::new();
                        payload.insert("name".into(), row.name.clone().into());
                        payload.insert("failures".into(), failures.into());
                        payload.insert("error".into(), last_error.into());
                        let rec = RecordActivityInput::new(
                            row.project_id.clone(),
                            ActivityType::ScheduleDisabled,
                            payload,
                        );
                        this.activity.record(tx, rec, Default::default()).await?;
                    }
                    changed_event(tx, &row.project_id);
                    Ok((failures, disabled))
                })
            })
            .await
            .unwrap_or((0, false))
    }

    /// The scheduler job: runs every enabled schedule whose `next_run_at` is at or before `at` (default: the clock),
    /// oldest first, as the system (no agent). A failing run is reported in `failed`; the schedule records the failure
    /// (`consecutive_failures`, `last_error`, `last_failed_at`) and is retried after a backoff
    /// ([`schedule_retry_delay_ms`]: 1 min doubling up to 1 h); the SCHEDULE_AUTO_DISABLE_AFTER-th failure in a row
    /// disables it (activity `schedule.disabled`). The others still run. Errs only when the due list cannot be read.
    pub async fn run_due(&self, at: Option<DateTime<Utc>>) -> Result<RunDueResult, AwmError> {
        let at_ms = at.map_or_else(|| self.clock_ms(), |a| a.timestamp_millis());
        let at_iso = iso_ms(at_ms);
        let due: Vec<SchedulesRow> = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::due(&mut c, &at_iso).await?
        };
        let mut result = RunDueResult::default();
        for r in due.into_iter().filter(|r| !backing_off(r, at_ms)) {
            let (id, iso_c) = (r.id.clone(), at_iso.clone());
            // Claim: re-read in a write transaction (another process may have run, disabled or deleted it meanwhile)
            // and move next_run_at past `at`, so the run is not repeated while its task is being created.
            let claim = self
                .ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        let Some(mut cur) = repo::get(tx.conn(), &id).await? else {
                            return Ok(None);
                        };
                        let due_at = match &cur.next_run_at {
                            Some(n) if cur.enabled && *n <= iso_c && !backing_off(&cur, at_ms) => {
                                n.clone()
                            }
                            _ => return Ok(None),
                        };
                        let original = cur.clone();
                        let date = latest_run_up_to(&cur.cron, &cur.timezone, &due_at, at_ms);
                        cur.next_run_at = next_run_after(&cur.cron, &cur.timezone, true, at_ms)?;
                        repo::update(tx.conn(), &cur).await?;
                        Ok(Some((original, date)))
                    })
                })
                .await;
            let run = match claim {
                Ok(None) => continue,
                Ok(Some((cur, date))) => self
                    .run_row(&cur, at_ms, date, false, &Actor::default())
                    .await
                    .map_err(|e| (e, Some(cur.next_run_at.clone()))),
                Err(e) => Err((e, None)),
            };
            match run {
                Ok(run) => result.created.push(run),
                Err((error, restore)) => {
                    let (failures, disabled) =
                        self.record_failure(&r.id, at_ms, &error, restore).await;
                    result.failed.push(ScheduleRunFailure {
                        schedule_id: r.id,
                        name: r.name,
                        error,
                        failures,
                        disabled,
                    });
                }
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
