//! Port of `packages/server/src/services/sprints.ts`: per-project sprints (CONTRACT "Sprints"), time boxes
//! `planned -> active -> completed` holding tasks (`tasks.sprint_id`, null = backlog). Names are unique per project
//! case-insensitively and not reserved (`none` / `active` / `backlog`); at most one sprint per project is active (also
//! a partial unique index); a completed sprint is read-only and keeps the stats snapshot taken at completion. Every
//! mutation records `sprint.*` activity (task_id null) and emits `sprint.changed` after commit (+ `task.changed` when
//! tasks moved or were detached). SQL lives in `awm_db::repo::sprints`.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::tasks::TasksService;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::sprints as repo;
use awm_db::rows::SprintsRow;
use awm_shared::model_a::{ActivityType, ESTIMATE_SIZE_MINUTES, Estimate, EstimateSize};
use awm_shared::model_b::{
    CompleteSprintInput, CompleteSprintResult, CreateSprintInput, MAX_SPRINTS_PER_PROJECT,
    SPRINT_DEFAULT_DAYS, SPRINT_RESERVED_NAMES, SetSprintInput, Sprint, SprintCarryOver,
    SprintCompletedStats, SprintState, SprintStats, SprintWithStats, UpdateSprintInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// Settings (Node `config.sprints`).
#[derive(Clone, Default)]
pub struct SprintsConfig {
    /// Clock (default `Utc::now`) for the default dates; injectable for tests.
    pub clock: Option<Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>>,
}

/// One completed sprint in `velocity` (from its frozen `completedStats`).
#[derive(Debug, Clone, PartialEq)]
pub struct SprintVelocityPoint {
    pub id: String,
    pub name: String,
    pub completed_at: String,
    pub done: i64,
    pub total: i64,
    pub done_minutes: i64,
    pub estimated_minutes: i64,
}

/// Velocity of a project: completed sprints oldest -> newest and the averages of the last 3 (None: none completed).
#[derive(Debug, Clone, PartialEq)]
pub struct SprintVelocity {
    pub sprints: Vec<SprintVelocityPoint>,
    pub average_done_minutes: Option<i64>,
    pub average_done: Option<i64>,
}

impl SprintVelocity {
    /// The JSON of the REST / MCP result (camelCase, as Node).
    pub fn to_value(&self) -> Value {
        json!({
            "sprints": self.sprints.iter().map(|p| json!({
                "id": p.id, "name": p.name, "completedAt": p.completed_at, "done": p.done, "total": p.total,
                "doneMinutes": p.done_minutes, "estimatedMinutes": p.estimated_minutes,
            })).collect::<Vec<_>>(),
            "averageDoneMinutes": self.average_done_minutes,
            "averageDone": self.average_done,
        })
    }
}

/// How many completed sprints the velocity averages cover (the newest ones).
pub const VELOCITY_AVERAGE_OF: usize = 3;

const DAY_MS: i64 = 86_400_000;

/// `YYYY-MM-DD` of `d` in UTC.
fn utc_date(d: DateTime<Utc>) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn parse_date(date: &str) -> NaiveDate {
    NaiveDate::parse_from_str(date, "%Y-%m-%d").unwrap_or_default()
}

/// `date` (`YYYY-MM-DD`) plus `days` days.
pub fn add_days(date: &str, days: i64) -> String {
    (parse_date(date) + Duration::days(days))
        .format("%Y-%m-%d")
        .to_string()
}

/// Days left in a sprint ending on `end_date` (`YYYY-MM-DD`), counted in UTC days with today and the end day both
/// included: 1 on the last day, 0 once it has passed (never negative).
pub fn days_left_utc(end_date: &str, now_ms: i64) -> i64 {
    let today = DateTime::<Utc>::from_timestamp_millis(now_ms)
        .map(|d| d.date_naive())
        .unwrap_or_default();
    let diff = (parse_date(end_date) - today).num_milliseconds() / DAY_MS;
    (diff + 1).max(0)
}

fn empty_stats() -> SprintStats {
    SprintStats {
        total: 0,
        done: 0,
        open: 0,
        estimated_minutes: 0,
        done_minutes: 0,
        unestimated: 0,
    }
}

/// The stats columns of a snapshot (without the carry-over fields).
fn stats_fields(s: &SprintStats) -> SprintStats {
    s.clone()
}

fn estimate_minutes(e: Estimate) -> i64 {
    match e {
        Estimate::Minutes(m) => m,
        Estimate::Size(size) => ESTIMATE_SIZE_MINUTES
            .iter()
            .find(|(s, _)| *s == size)
            .map_or(0, |(_, m): &(EstimateSize, i64)| *m),
    }
}

fn state_of(s: &str) -> Result<SprintState, AwmError> {
    match s {
        "planned" => Ok(SprintState::Planned),
        "active" => Ok(SprintState::Active),
        "completed" => Ok(SprintState::Completed),
        other => Err(AwmError::Internal(format!("bad sprint state: {other}"))),
    }
}

fn to_sprint(r: &SprintsRow) -> Result<Sprint, AwmError> {
    Ok(Sprint {
        id: r.id.clone(),
        project_id: r.project_id.clone(),
        name: r.name.clone(),
        goal: r.goal.clone(),
        start_date: r.start_date.clone(),
        end_date: r.end_date.clone(),
        state: state_of(&r.state)?,
        started_at: r.started_at.clone(),
        completed_at: r.completed_at.clone(),
        capacity_hours: r.capacity_hours,
        created_at: r.created_at.clone(),
        updated_at: r.updated_at.clone(),
    })
}

fn completed_stats_of(r: &SprintsRow) -> Result<Option<SprintCompletedStats>, AwmError> {
    r.completed_stats
        .as_deref()
        .map(|s| {
            serde_json::from_str(s)
                .map_err(|e| AwmError::Internal(format!("bad stored completed_stats: {e}")))
        })
        .transpose()
}

/// `stats` = live for planned / active sprints, the frozen snapshot for completed ones.
fn with_stats(
    r: &SprintsRow,
    live: &HashMap<String, SprintStats>,
) -> Result<SprintWithStats, AwmError> {
    let completed = completed_stats_of(r)?;
    let stats = if r.state == "completed" {
        completed
            .as_ref()
            .map_or_else(empty_stats, |c| stats_fields(&c.stats))
    } else {
        live.get(&r.id).cloned().unwrap_or_else(empty_stats)
    };
    Ok(SprintWithStats {
        sprint: to_sprint(r)?,
        stats,
        completed_stats: completed,
    })
}

fn state_rank(state: &str) -> u8 {
    match state {
        "active" => 0,
        "planned" => 1,
        _ => 2,
    }
}

/// JS `localeCompare` for the names we see: case-insensitive first, the lower-case spelling first on a tie.
/// shortcut: no full ICU collation (accents, digits-as-numbers); upgrade when sprint names need it.
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| b.cmp(a))
}

/// Active first, then planned by start date (then name), then completed by completion time, newest first.
fn compare(a: &SprintsRow, b: &SprintsRow) -> std::cmp::Ordering {
    state_rank(&a.state)
        .cmp(&state_rank(&b.state))
        .then_with(|| {
            if a.state == "completed" {
                b.completed_at
                    .as_deref()
                    .unwrap_or("")
                    .cmp(a.completed_at.as_deref().unwrap_or(""))
            } else {
                a.start_date.cmp(&b.start_date)
            }
        })
        .then_with(|| locale_cmp(&a.name, &b.name))
}

fn is_reserved(name: &str) -> bool {
    SPRINT_RESERVED_NAMES.contains(&name.trim().to_lowercase().as_str())
}

fn is_unique(e: &awm_db::sqlx::Error) -> bool {
    matches!(e, awm_db::sqlx::Error::Database(d) if d.is_unique_violation())
}

fn name_taken(name: &str) -> AwmError {
    AwmError::Conflict(format!("Sprint name already exists: {name}"))
}

fn check_name(name: &str) -> Result<(), AwmError> {
    if is_reserved(name) {
        return Err(AwmError::InvalidInput(format!(
            "Sprint name cannot be {}",
            SPRINT_RESERVED_NAMES.join(" / ")
        )));
    }
    Ok(())
}

fn check_dates(start: &str, end: &str) -> Result<(), AwmError> {
    if end < start {
        return Err(AwmError::InvalidInput(
            "endDate must not be before startDate".into(),
        ));
    }
    Ok(())
}

fn read_only(row: &SprintsRow) -> AwmError {
    AwmError::Conflict(super::tasks::sprint_read_only_message(&row.name))
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn sprint_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(ServerEventType::SprintChanged, project_id));
}

#[derive(Clone)]
pub struct SprintsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    tasks: Arc<TasksService>,
    clock: Option<Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>>,
}

impl Service for SprintsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            tasks: svc.get::<TasksService>(),
            clock: svc.config::<SprintsConfig>().clock.clone(),
        }
    }
}

async fn must_get_row(
    conn: &mut awm_db::sqlx::SqliteConnection,
    id: &str,
) -> Result<SprintsRow, AwmError> {
    repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Sprint", id, None))
}

async fn must_get_project(
    conn: &mut awm_db::sqlx::SqliteConnection,
    id: &str,
) -> Result<(), AwmError> {
    awm_db::repo::projects::get(conn, id)
        .await?
        .map(|_| ())
        .ok_or_else(|| AwmError::not_found("Project", id, None))
}

/// Live stats per sprint id of the project (live tasks: deleted excluded, archived included); sprints without
/// tasks are absent.
async fn stats_of(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: &str,
    sprint_ids: &[&str],
) -> Result<HashMap<String, SprintStats>, AwmError> {
    let mut out: HashMap<String, SprintStats> = HashMap::new();
    if sprint_ids.is_empty() {
        return Ok(out);
    }
    for (sprint_id, status, estimate) in repo::live_task_rows(conn, project_id).await? {
        if !sprint_ids.contains(&sprint_id.as_str()) {
            continue;
        }
        let minutes = match estimate {
            Some(text) => serde_json::from_str::<Option<Estimate>>(&text)
                .map_err(|e| AwmError::Internal(format!("bad stored estimate: {e}")))?
                .map(estimate_minutes),
            None => None,
        };
        let s = out.entry(sprint_id).or_insert_with(empty_stats);
        let done = status == "done";
        s.total += 1;
        if done {
            s.done += 1;
        } else {
            s.open += 1;
        }
        match minutes {
            None => s.unestimated += 1,
            Some(m) => {
                s.estimated_minutes += m;
                if done {
                    s.done_minutes += m;
                }
            }
        }
    }
    Ok(out)
}

impl SprintsService {
    fn today(&self) -> String {
        utc_date(self.clock.as_ref().map_or_else(Utc::now, |c| c()))
    }

    /// Runs a mutation, then marks the acting agent as seen (after commit).
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    // --- reads

    /// Sprints of the project (active, planned by start date, completed newest first) with stats; 404 project.
    pub async fn list(&self, project_id: &str) -> Result<Vec<SprintWithStats>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::list_on(&mut c, project_id).await
    }

    /// [`Self::list`] on the caller's connection (inside its transaction, as the digest does).
    pub async fn list_on(
        c: &mut awm_db::sqlx::SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<SprintWithStats>, AwmError> {
        must_get_project(c, project_id).await?;
        let mut rows = repo::rows_of(c, project_id).await?;
        rows.sort_by(compare);
        let ids: Vec<&str> = rows
            .iter()
            .filter(|r| r.state != "completed")
            .map(|r| r.id.as_str())
            .collect();
        let live = stats_of(c, project_id, &ids).await?;
        rows.iter().map(|r| with_stats(r, &live)).collect()
    }

    pub async fn get(&self, id: &str) -> Result<Option<Sprint>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get(&mut c, id)
            .await?
            .as_ref()
            .map(to_sprint)
            .transpose()
    }

    pub async fn must_get(&self, id: &str) -> Result<Sprint, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        to_sprint(&must_get_row(&mut c, id).await?)
    }

    /// One sprint with its stats (live, or the snapshot when completed); NotFound for an unknown id.
    pub async fn must_get_with_stats(&self, id: &str) -> Result<SprintWithStats, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let row = must_get_row(&mut c, id).await?;
        let live = if row.state == "completed" {
            HashMap::new()
        } else {
            stats_of(&mut c, &row.project_id, &[row.id.as_str()]).await?
        };
        with_stats(&row, &live)
    }

    /// Case-insensitive.
    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<Sprint>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get_by_name(&mut c, project_id, name.trim())
            .await?
            .as_ref()
            .map(to_sprint)
            .transpose()
    }

    /// NotFound whose message lists the available names, so an agent can self-correct.
    pub async fn must_get_by_name(&self, project_id: &str, name: &str) -> Result<Sprint, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if let Some(row) = repo::get_by_name(&mut c, project_id, name.trim()).await? {
            return to_sprint(&row);
        }
        let mut rows = repo::rows_of(&mut c, project_id).await?;
        rows.sort_by(compare);
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        let avail = if names.is_empty() {
            "none defined".to_string()
        } else {
            format!("available: {}", names.join(", "))
        };
        Err(AwmError::NotFound(format!(
            "Sprint not found: {name} ({avail})"
        )))
    }

    /// The project's active sprint, or None.
    pub async fn active(&self, project_id: &str) -> Result<Option<Sprint>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::active(&mut c, project_id)
            .await?
            .as_ref()
            .map(to_sprint)
            .transpose()
    }

    /// Completed sprints oldest -> newest (from their snapshots) and the averages of the newest 3; 404 project.
    pub async fn velocity(&self, project_id: &str) -> Result<SprintVelocity, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_project(&mut c, project_id).await?;
        let mut rows: Vec<SprintsRow> = repo::rows_of(&mut c, project_id)
            .await?
            .into_iter()
            .filter(|r| r.state == "completed")
            .collect();
        rows.sort_by(|a, b| {
            a.completed_at
                .as_deref()
                .unwrap_or("")
                .cmp(b.completed_at.as_deref().unwrap_or(""))
                .then_with(|| locale_cmp(&a.name, &b.name))
        });
        let mut points = Vec::new();
        for r in &rows {
            let s = completed_stats_of(r)?.map_or_else(empty_stats, |c| c.stats);
            points.push(SprintVelocityPoint {
                id: r.id.clone(),
                name: r.name.clone(),
                completed_at: r
                    .completed_at
                    .clone()
                    .unwrap_or_else(|| r.updated_at.clone()),
                done: s.done,
                total: s.total,
                done_minutes: s.done_minutes,
                estimated_minutes: s.estimated_minutes,
            });
        }
        let recent = &points[points.len().saturating_sub(VELOCITY_AVERAGE_OF)..];
        let avg = |pick: fn(&SprintVelocityPoint) -> i64| -> Option<i64> {
            if recent.is_empty() {
                return None;
            }
            let sum: i64 = recent.iter().map(pick).sum();
            // JS Math.round: halves go up (all values here are non-negative).
            Some((sum as f64 / recent.len() as f64 + 0.5).floor() as i64)
        };
        Ok(SprintVelocity {
            average_done_minutes: avg(|p| p.done_minutes),
            average_done: avg(|p| p.done),
            sprints: points,
        })
    }

    // --- writes

    /// New planned sprint with default dates; name taken / cap -> Conflict, end before start -> InvalidInput.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateSprintInput,
        actor: &Actor,
    ) -> Result<Sprint, AwmError> {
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
        input: CreateSprintInput,
        actor: &Actor,
    ) -> Result<Sprint, AwmError> {
        must_get_project(tx.conn(), project_id).await?;
        let name = input.name.trim().to_string();
        check_name(&name)?;
        if repo::get_by_name(tx.conn(), project_id, &name)
            .await?
            .is_some()
        {
            return Err(name_taken(&name));
        }
        if repo::count(tx.conn(), project_id).await? >= MAX_SPRINTS_PER_PROJECT as i64 {
            return Err(AwmError::Conflict(format!(
                "Too many sprints in the project (max {MAX_SPRINTS_PER_PROJECT})"
            )));
        }
        let start_date = match input.start_date {
            Some(d) => d,
            None => self.default_start(tx, project_id).await?,
        };
        let end_date = input
            .end_date
            .unwrap_or_else(|| add_days(&start_date, SPRINT_DEFAULT_DAYS - 1));
        check_dates(&start_date, &end_date)?;
        let ts = now();
        let row = SprintsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name,
            goal: input.goal,
            start_date,
            end_date,
            state: "planned".into(),
            started_at: None,
            completed_at: None,
            completed_stats: None,
            created_at: ts.clone(),
            updated_at: ts,
            capacity_hours: input.capacity_hours,
        };
        if let Err(e) = repo::insert(tx.conn(), &row).await {
            return Err(if is_unique(&e) {
                name_taken(&row.name)
            } else {
                e.into()
            });
        }
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::SprintCreated,
            json!({"name": row.name, "startDate": row.start_date, "endDate": row.end_date}),
        )
        .await?;
        sprint_changed(tx, project_id);
        to_sprint(&row)
    }

    /// Today (UTC) or the day after the latest non-completed sprint's end, whichever is later.
    async fn default_start(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
    ) -> Result<String, AwmError> {
        let today = self.today();
        let latest_end = repo::rows_of(tx.conn(), project_id)
            .await?
            .into_iter()
            .filter(|r| r.state != "completed")
            .map(|r| r.end_date)
            .max();
        Ok(match latest_end {
            None => today,
            Some(end) => {
                let next = add_days(&end, 1);
                if next > today { next } else { today }
            }
        })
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

    /// Diffs the fields (no-op writes nothing); completed -> Conflict (read-only).
    pub async fn update(
        &self,
        id: &str,
        input: UpdateSprintInput,
        actor: &Actor,
    ) -> Result<Sprint, AwmError> {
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
        input: UpdateSprintInput,
        actor: &Actor,
    ) -> Result<Sprint, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        if cur.state == "completed" {
            return Err(read_only(&cur));
        }
        let mut next = cur.clone();
        let mut changed: Vec<&str> = Vec::new();
        if let Some(n) = &input.name {
            let name = n.trim().to_string();
            if name != cur.name {
                check_name(&name)?;
                if let Some(other) = repo::get_by_name(tx.conn(), &cur.project_id, &name).await?
                    && other.id != cur.id
                {
                    return Err(name_taken(&name));
                }
                next.name = name;
                changed.push("name");
            }
        }
        if let Some(goal) = &input.goal
            && *goal != cur.goal
        {
            next.goal = goal.clone();
            changed.push("goal");
        }
        if let Some(d) = &input.start_date
            && *d != cur.start_date
        {
            next.start_date = d.clone();
            changed.push("startDate");
        }
        if let Some(d) = &input.end_date
            && *d != cur.end_date
        {
            next.end_date = d.clone();
            changed.push("endDate");
        }
        if let Some(c) = input.capacity_hours
            && c != cur.capacity_hours
        {
            next.capacity_hours = c;
            changed.push("capacityHours");
        }
        check_dates(&next.start_date, &next.end_date)?;
        if changed.is_empty() {
            return to_sprint(&cur);
        }
        next.updated_at = now();
        if let Err(e) = repo::update_fields(tx.conn(), &next).await {
            return Err(if is_unique(&e) {
                name_taken(&next.name)
            } else {
                e.into()
            });
        }
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::SprintUpdated,
            json!({"name": next.name, "changed": changed}),
        )
        .await?;
        sprint_changed(tx, &cur.project_id);
        to_sprint(&next)
    }

    /// planned -> active; another active sprint / not planned -> Conflict.
    pub async fn start(&self, id: &str, actor: &Actor) -> Result<Sprint, AwmError> {
        let (this, id_c, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.start_in(tx, &id_c, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn start_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<Sprint, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        if cur.state == "completed" {
            return Err(read_only(&cur));
        }
        if cur.state == "active" {
            return Err(AwmError::Conflict(format!(
                "Sprint {} is already active",
                cur.name
            )));
        }
        if let Some(other) = repo::active(tx.conn(), &cur.project_id).await? {
            return Err(AwmError::Conflict(format!(
                "Sprint {} is already active",
                other.name
            )));
        }
        let ts = now();
        if let Err(e) = repo::set_active(tx.conn(), id, &ts).await {
            // The partial unique index: another process started a sprint first.
            return Err(if is_unique(&e) {
                let name = repo::active(tx.conn(), &cur.project_id)
                    .await?
                    .map_or_else(|| "another sprint".to_string(), |r| r.name);
                AwmError::Conflict(format!("Sprint {name} is already active"))
            } else {
                e.into()
            });
        }
        let row = must_get_row(tx.conn(), id).await?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::SprintStarted,
            json!({"name": row.name, "sprintId": row.id, "startDate": row.start_date, "endDate": row.end_date}),
        )
        .await?;
        sprint_changed(tx, &cur.project_id);
        to_sprint(&row)
    }

    /// active -> completed: freezes `completedStats` (taken before the carry-over), then carries the open tasks over
    /// (`backlog` / `keep` / `move` into a planned sprint of the same project). Returns the sprint and the moved ids.
    pub async fn complete(
        &self,
        id: &str,
        input: CompleteSprintInput,
        actor: &Actor,
    ) -> Result<CompleteSprintResult, AwmError> {
        let (this, id_c, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.complete_in(tx, &id_c, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn complete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: CompleteSprintInput,
        actor: &Actor,
    ) -> Result<CompleteSprintResult, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        if cur.state == "completed" {
            return Err(read_only(&cur));
        }
        if cur.state != "active" {
            return Err(AwmError::Conflict(format!(
                "Sprint {} is not active",
                cur.name
            )));
        }
        let mut target: Option<SprintsRow> = None;
        if input.open_tasks == SprintCarryOver::Move {
            let Some(to) = &input.to_sprint_id else {
                return Err(AwmError::InvalidInput(
                    "toSprintId is required when openTasks is move".into(),
                ));
            };
            let t = must_get_row(tx.conn(), to).await?;
            if t.project_id != cur.project_id {
                return Err(AwmError::Conflict(format!(
                    "Sprint {} belongs to another project",
                    t.name
                )));
            }
            if t.state != "planned" {
                return Err(AwmError::Conflict(format!(
                    "Sprint {} is not planned",
                    t.name
                )));
            }
            target = Some(t);
        }
        // Snapshot BEFORE the carry-over, so the frozen stats (and velocity) describe the sprint as it ended.
        let stats = stats_of(tx.conn(), &cur.project_id, &[id])
            .await?
            .remove(id)
            .unwrap_or_else(empty_stats);
        let open_ids = repo::open_task_ids(tx.conn(), id).await?;
        let completed_stats = SprintCompletedStats {
            stats,
            carried_over: open_ids.len() as i64,
            open_tasks: input.open_tasks,
            to_sprint_id: target.as_ref().map(|t| t.id.clone()),
        };
        let stats_json = serde_json::to_string(&completed_stats)
            .map_err(|e| AwmError::Internal(e.to_string()))?;
        let ts = now();
        repo::set_completed(tx.conn(), id, &ts, &stats_json).await?;
        let row = must_get_row(tx.conn(), id).await?;
        // `keep`: the open tasks stay in the completed sprint (they may be moved out later).
        let moved = if input.open_tasks == SprintCarryOver::Keep {
            Vec::new()
        } else {
            self.tasks
                .move_tasks_in(tx, &open_ids, target.as_ref().map(|t| t.id.as_str()), actor)
                .await?
        };
        let mut p = payload(json!({
            "name": row.name,
            "sprintId": row.id,
            "stats": completed_stats,
            "moved": moved.len(),
        }));
        if let Some(t) = &target {
            p.insert("toSprint".into(), Value::String(t.name.clone()));
        }
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::SprintCompleted,
            Value::Object(p),
        )
        .await?;
        sprint_changed(tx, &cur.project_id);
        if !moved.is_empty() {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        Ok(CompleteSprintResult {
            sprint: with_stats(&row, &HashMap::new())?,
            moved,
        })
    }

    /// Deletes a planned sprint; its tasks go back to the backlog. Active / completed -> Conflict.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<Sprint, AwmError> {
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
    ) -> Result<Sprint, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        if cur.state == "completed" {
            return Err(read_only(&cur));
        }
        if cur.state != "planned" {
            return Err(AwmError::Conflict(format!(
                "Sprint {} is {}; only a planned sprint can be deleted",
                cur.name, cur.state
            )));
        }
        let detached = repo::live_task_count(tx.conn(), id).await?;
        // Every task that loses the sprint (deleted ones too).
        let task_ids = repo::all_task_ids(tx.conn(), id).await?;
        repo::delete(tx.conn(), id).await?;
        self.record(
            tx,
            &cur.project_id,
            actor,
            ActivityType::SprintDeleted,
            json!({"name": cur.name, "sprintId": id, "detachedTasks": detached, "taskIds": task_ids}),
        )
        .await?;
        sprint_changed(tx, &cur.project_id);
        if detached > 0 {
            tx.emit(ServerEvent::new(
                ServerEventType::TaskChanged,
                &cur.project_id,
            ));
        }
        to_sprint(&cur)
    }

    /// MCP `set_sprint`: updates the goal / dates / capacity (unless omitted) of the sprint with this name or creates
    /// it; `start: true` then starts it (a no-op when it is already active). A completed sprint -> Conflict.
    pub async fn upsert_by_name(
        &self,
        input: SetSprintInput,
        actor: &Actor,
    ) -> Result<(Sprint, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.upsert_in(tx, input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    async fn upsert_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: SetSprintInput,
        actor: &Actor,
    ) -> Result<(Sprint, bool), AwmError> {
        must_get_project(tx.conn(), &input.project_id).await?;
        let cur = repo::get_by_name(tx.conn(), &input.project_id, input.name.trim()).await?;
        let mut sprint = if let Some(cur) = &cur {
            let upd = UpdateSprintInput {
                name: None,
                goal: input.goal.clone(),
                start_date: input.start_date.clone(),
                end_date: input.end_date.clone(),
                capacity_hours: input.capacity_hours,
            };
            self.update_in(tx, &cur.id, upd, actor).await?
        } else {
            let create = CreateSprintInput {
                name: input.name.clone(),
                goal: input.goal.clone().flatten(),
                start_date: input.start_date.clone(),
                end_date: input.end_date.clone(),
                capacity_hours: input.capacity_hours.flatten(),
            };
            self.create_in(tx, &input.project_id, create, actor).await?
        };
        if input.start == Some(true) && sprint.state == SprintState::Planned {
            sprint = self.start_in(tx, &sprint.id, actor).await?;
        }
        Ok((sprint, cur.is_none()))
    }
}

#[cfg(test)]
mod tests;
