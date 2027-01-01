//! Port of `packages/server/src/services/tasks.ts` (AWM-727): the foundation of the tasks service (reference
//! resolution, dependencies, parent rules, numbering, events), `create` / `create_many` and the reads (`get`,
//! `index`, `counts`, ...). Later steps add their own `mod x;` here and an `impl TasksService` block in `tasks/x.rs`
//! (update, claim / release, lifecycle, ...), using the `pub(crate)` helpers below.
//!
//! Services this one calls that are not ported yet are reached through `tasks/standins.rs` (marked STAND-IN).

/// Serde helpers as macros (awm-core has no direct `serde` dependency to name the traits with).
/// `parse_json!(text)`: a stored JSON column; `parse_enum!(name)`: a string enum from its stored name;
/// `enum_str!(&value)`: the serde name of a string enum; `to_json!(&value)`: JSON text.
macro_rules! parse_json {
    ($s:expr) => {
        serde_json::from_str($s)
            .map_err(|e| crate::errors::AwmError::Internal(format!("bad stored JSON: {e}")))
    };
}
macro_rules! parse_enum {
    ($s:expr) => {
        serde_json::from_value(serde_json::Value::String(($s).to_string()))
            .map_err(|e| crate::errors::AwmError::Internal(format!("bad stored value: {e}")))
    };
}
macro_rules! enum_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}
macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_string($v).map_err(|e| crate::errors::AwmError::Internal(e.to_string()))
    };
}

mod claim;
mod create;
mod lifecycle;
mod list;
mod read;
pub(crate) mod standins;
mod update;

pub(crate) use standins::agent_of;
pub(crate) use update::{dod_on_status_change, dod_summary};

pub use claim::{ClaimOutcome, ReadyRef, ReleaseOutcome};
pub use create::{
    CreateManyInternal, CreateOpts, ImportExtras, ImportNoteEntry, ImportSubtask, ImportSummary,
    ImportedInfo, ScheduleRef,
};
pub use lifecycle::{AddLinksOptions, ArchiveDoneOptions, PrSourceInput};
pub use list::TaskPageItems;
pub use read::{GetTaskOptions, OpenTaskRef};

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::projects::ProjectsService;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::now;
use awm_db::Conn;
use awm_db::Tx;
use awm_db::repo::tasks as repo;
use awm_db::rows::TasksRow;
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::{
    ActivityType, DOD_STATUSES, DodCheck, DodCheckItem, DodItem, DodNotApplicable,
    MAX_CRITERIA_PER_TASK, MAX_DEPENDENCIES, MAX_LABELS_PER_TASK, MAX_TASK_DEPTH, Status,
};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// 409 for `in_review` in a project without the review gate (CONTRACT "Review gate").
pub const REVIEW_GATE_OFF_MESSAGE: &str = "This project has no review gate: in_review is not available; set status \"done\" instead (the gate is turned on in the project Settings)";
/// 409 / isError for an agent setting `done` while the project requires review.
pub const REVIEW_REQUIRED_MESSAGE: &str = "This project requires review: finish with status \"in_review\" (+ summary, dodConfirmed); a human approves it (done) or sends it back";
/// 409 / isError for a worker (or its subagent) setting `done`, whatever the project's gate says.
pub const WORKER_REVIEW_REQUIRED_MESSAGE: &str = "A worker's task requires review: finish with status \"in_review\" (+ summary, dodConfirmed); a human approves it (done) or sends it back";
/// The readiness error of a create as in_progress: planning a waiting task needs no in_progress.
pub(crate) const CREATE_NOT_READY_HINT: &str =
    "create it as todo (the default; any blockedBy is fine then) and claim it once isReady: true";

const CRITERIA_GATE_LIST_MAX: usize = 5;
const CRITERIA_GATE_TEXT_MAX: usize = 80;

/// Dependency edges of a project: task id -> prerequisite ids (`projectEdges`).
pub(crate) type Edges = HashMap<String, Vec<String>>;

/// A cheap-clone handle; `ctx.mutate` closures take a clone.
#[derive(Clone)]
pub struct TasksService {
    pub(crate) ctx: ServiceContext,
    pub(crate) activity: Arc<ActivityService>,
    pub(crate) agents: Arc<AgentsService>,
    pub(crate) counters: Arc<crate::services::counters::CountersService>,
    pub(crate) projects: Arc<ProjectsService>,
    /// The model price table of `effort.costUsd` (the budget service's, `BudgetConfig::prices`).
    pub(crate) prices: awm_shared::helpers::model_prices::ModelPrices,
    pub(crate) questions: Arc<super::questions::QuestionsService>,
    pub(crate) comments: Arc<super::comments::CommentsService>,
    pub(crate) documents: Arc<super::documents::DocumentsService>,
    pub(crate) messages: Arc<super::messages::MessagesService>,
    pub(crate) path_reservations: Arc<super::path_reservations::PathReservationsService>,
    pub(crate) parks: Arc<super::agent_parks::AgentParksService>,
}

impl Service for TasksService {
    fn build(svc: &Services) -> Self {
        Self {
            prices: svc
                .config::<super::budget::BudgetConfig>()
                .prices
                .clone()
                .unwrap_or_else(|| awm_shared::helpers::model_prices::DEFAULT_MODEL_PRICES.clone()),
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            counters: svc.get::<crate::services::counters::CountersService>(),
            projects: svc.get::<ProjectsService>(),
            questions: svc.get::<super::questions::QuestionsService>(),
            comments: svc.get::<super::comments::CommentsService>(),
            documents: svc.get::<super::documents::DocumentsService>(),
            messages: svc.get::<super::messages::MessagesService>(),
            path_reservations: svc.get(),
            parks: svc.get(),
        }
    }
}

impl TasksService {
    /// Registers how `link` with `close: true` sets a task to done (`tasks.update(id, {status: 'done'}, actor)`
    /// inside the link transaction); called from `services::eager`.
    pub fn install_close_hook(&self, relations: &super::relations::RelationsService) {
        let this = self.clone();
        relations.set_close_hook(Arc::new(move |tx, id, actor| {
            let this = this.clone();
            Box::pin(async move {
                let input: awm_shared::model_c::UpdateTaskInput =
                    serde_json::from_value(json!({"status": "done"}))
                        .map_err(|e| AwmError::Internal(e.to_string()))?;
                this.update_overflow_in(tx, id, input, actor)
                    .await
                    .map(|_| ())
            })
        }));
    }
}

// --- pure helpers (top of tasks.ts)

/// A JSON object literal as a payload map (insertion order kept).
pub(crate) fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text` (UTF-16 units).
pub(crate) fn clip_utf16(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut out = String::new();
    let mut units = 0;
    for c in text.chars() {
        units += c.len_utf16();
        if units > max - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

pub fn is_dod_status(s: Status) -> bool {
    DOD_STATUSES.contains(&enum_str!(&s).as_str())
}

/// The review gate (CONTRACT "Review gate") on a move to `to`: `in_review` needs the project's gate; with the gate
/// on, only a human may set `done`.
pub fn assert_review_gate(
    review_required: bool,
    to: Option<Status>,
    actor: &Actor,
) -> Result<(), AwmError> {
    if to == Some(Status::InReview) && !review_required {
        return Err(AwmError::Conflict(REVIEW_GATE_OFF_MESSAGE.into()));
    }
    if to == Some(Status::Done) && review_required && actor.is_agent() {
        return Err(AwmError::Conflict(REVIEW_REQUIRED_MESSAGE.into()));
    }
    Ok(())
}

/// Whether `actor` is under the review gate although the project's gate may be off: a worker or a subagent of one
/// (CONTRACT "Workers"). An MCP call without `agentId` counts as the task's assignee.
pub(crate) async fn is_worker_actor(
    conn: &mut Conn,
    actor: &Actor,
    assignee: Option<&str>,
) -> Result<bool, AwmError> {
    if !actor.is_agent() {
        return Ok(false);
    }
    match actor.agent_id.as_deref().or(assignee) {
        Some(id) => Ok(awm_db::repo::workers::is_worker_agent(conn, id).await?),
        None => Ok(false),
    }
}

/// [`assert_review_gate`] for the actor: workers are always under the gate, everyone else follows the project's.
pub(crate) async fn assert_review_gate_in(
    conn: &mut Conn,
    review_required: bool,
    to: Option<Status>,
    actor: &Actor,
    assignee: Option<&str>,
) -> Result<(), AwmError> {
    if !review_required
        && to.is_some_and(is_dod_status)
        && is_worker_actor(conn, actor, assignee).await?
    {
        return match to {
            Some(Status::Done) => Err(AwmError::Conflict(WORKER_REVIEW_REQUIRED_MESSAGE.into())),
            _ => Ok(()),
        };
    }
    assert_review_gate(review_required, to, actor)
}

/// 409 / isError text for an agent finishing a task with unticked criteria while the project requires them.
pub fn criteria_required_message(open: &[&str], total: usize) -> String {
    let listed: Vec<String> = open
        .iter()
        .take(CRITERIA_GATE_LIST_MAX)
        .map(|t| clip_utf16(t, CRITERIA_GATE_TEXT_MAX))
        .collect();
    let more = if open.len() > CRITERIA_GATE_LIST_MAX {
        format!("; and {} more", open.len() - CRITERIA_GATE_LIST_MAX)
    } else {
        String::new()
    };
    format!(
        "This project requires acceptance criteria: {}/{total} not ticked: {}{more}. Verify them and tick them with \
         update_criterion (done: true), then finish again; a human can also finish the task",
        open.len(),
        listed.join("; ")
    )
}

/// The acceptance-criteria gate (CONTRACT "Acceptance criteria"): with `require_criteria`, an agent cannot move a
/// task to `done` / `in_review` while `criteria` `(text, done)` has unticked items.
pub fn assert_criteria_gate(
    require_criteria: bool,
    to: Option<Status>,
    actor: &Actor,
    criteria: &[(String, bool)],
) -> Result<(), AwmError> {
    let Some(to) = to else { return Ok(()) };
    if !require_criteria || !is_dod_status(to) || !actor.is_agent() {
        return Ok(());
    }
    let open: Vec<&str> = criteria
        .iter()
        .filter(|(_, done)| !done)
        .map(|(t, _)| t.as_str())
        .collect();
    if open.is_empty() {
        return Ok(());
    }
    Err(AwmError::Conflict(criteria_required_message(
        &open,
        criteria.len(),
    )))
}

/// Conflict when `confirmed` has ids that are not in `items` (CONTRACT "Definition of done").
pub fn assert_known_dod_ids(confirmed: &[String], items: &[DodItem]) -> Result<(), AwmError> {
    let unknown: Vec<&str> = confirmed
        .iter()
        .filter(|id| !items.iter().any(|i| &i.id == *id))
        .map(String::as_str)
        .collect();
    if unknown.is_empty() {
        return Ok(());
    }
    let current = if items.is_empty() {
        "(none: the project has no Definition of Done)".to_string()
    } else {
        items
            .iter()
            .map(|i| format!("{}={}", i.id, i.text))
            .collect::<Vec<_>>()
            .join("; ")
    };
    Err(AwmError::Conflict(format!(
        "Unknown DoD item ids: {}. Current items: {current}",
        unknown.join(", ")
    )))
}

/// Marks the items of `check` listed in `na` as not applicable (stored trimmed; the first entry of an id wins).
pub fn mark_not_applicable(check: &mut DodCheck, na: &[DodNotApplicable]) {
    for item in &mut check.items {
        if let Some(n) = na.iter().find(|n| n.id == item.id) {
            item.confirmed = false;
            item.not_applicable = Some(n.reason.trim().to_string());
        }
    }
}

/// A DoD check of `items` with `confirmed` ids ticked (ids must be known).
pub fn dod_check_of(
    items: &[DodItem],
    confirmed: &[String],
    checked_at: &str,
) -> Result<DodCheck, AwmError> {
    assert_known_dod_ids(confirmed, items)?;
    Ok(DodCheck {
        checked_at: checked_at.to_string(),
        items: items
            .iter()
            .map(|i| DodCheckItem {
                id: i.id.clone(),
                text: i.text.clone(),
                confirmed: confirmed.contains(&i.id),
                not_applicable: None,
            })
            .collect(),
    })
}

/// ConflictError message for planning a task into a completed sprint.
pub fn sprint_read_only_message(name: &str) -> String {
    format!("Sprint {name} is completed (read-only)")
}

/// Acceptance criteria of a new task (CONTRACT "Acceptance criteria"): the explicit texts as given, then the
/// template's texts not already present (trimmed, case-insensitive; first spelling wins). Over
/// MAX_CRITERIA_PER_TASK with template criteria -> Conflict.
pub fn merge_criteria(
    explicit: &[String],
    from_template: &[String],
) -> Result<Vec<String>, AwmError> {
    let mut merged = explicit.to_vec();
    let mut seen: HashSet<String> = explicit.iter().map(|t| t.trim().to_lowercase()).collect();
    for text in from_template {
        if seen.insert(text.trim().to_lowercase()) {
            merged.push(text.clone());
        }
    }
    if merged.len() > MAX_CRITERIA_PER_TASK && !from_template.is_empty() {
        return Err(AwmError::Conflict(format!(
            "Too many acceptance criteria (max {MAX_CRITERIA_PER_TASK}) including the template's"
        )));
    }
    Ok(merged)
}

pub(crate) fn assert_label_count(n: usize) -> Result<(), AwmError> {
    if n > MAX_LABELS_PER_TASK {
        return Err(AwmError::Conflict(format!(
            "Too many labels (max {MAX_LABELS_PER_TASK})"
        )));
    }
    Ok(())
}

/// First cycle the edges `task_id -> ids` would close, as a path starting and ending at `task_id` (`findCycle`).
pub(crate) fn find_cycle(task_id: &str, ids: &[String], edges: &Edges) -> Option<Vec<String>> {
    fn walk(
        node: &str,
        target: &str,
        edges: &Edges,
        visited: &mut HashSet<String>,
        path: &mut Vec<String>,
    ) -> bool {
        path.push(node.to_string());
        if node == target {
            return true;
        }
        if visited.insert(node.to_string()) {
            for next in edges.get(node).map(Vec::as_slice).unwrap_or_default() {
                if walk(next, target, edges, visited, path) {
                    return true;
                }
            }
        }
        path.pop();
        false
    }
    let mut visited = HashSet::new();
    let mut path = vec![task_id.to_string()];
    ids.iter()
        .any(|id| walk(id, task_id, edges, &mut visited, &mut path))
        .then_some(path)
}

// --- foundation (inside createTasksService)

impl TasksService {
    /// Refreshes the actor's liveness; a replayed hook write does not (`touch`).
    #[allow(dead_code)] // used by the update / claim steps
    pub(crate) async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let (Some(id), false) = (&actor.agent_id, actor.replayed) {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// NotFound for a missing task, with the restore hint when it is in the trash.
    pub(crate) async fn not_found(conn: &mut Conn, id: &str) -> Result<AwmError, AwmError> {
        let deleted = repo::deleted_at_of(conn, id).await?.flatten();
        Ok(AwmError::not_found(
            "Task",
            id,
            deleted.is_some().then_some(DELETED_TASK_HINT),
        ))
    }

    /// The task id a reference names (CONTRACT "Task keys"): `reference` itself when it is a task id (trashed too),
    /// else the task whose key it is (any case, trashed too), else `reference` unchanged.
    pub(crate) async fn resolve_ref_on(
        conn: &mut Conn,
        reference: &str,
    ) -> Result<String, AwmError> {
        if repo::deleted_at_of(conn, reference).await?.is_some() {
            return Ok(reference.to_string());
        }
        let Some(key) = parse_task_key(reference) else {
            return Ok(reference.to_string());
        };
        let Ok(number) = i64::try_from(key.number) else {
            return Ok(reference.to_string());
        };
        Ok(repo::id_by_key(conn, &key.project_key, number)
            .await?
            .unwrap_or_else(|| reference.to_string()))
    }

    pub async fn resolve_ref(&self, reference: &str) -> Result<String, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::resolve_ref_on(&mut c, reference).await
    }

    /// The live task a reference (id or key) names, or None; never NotFound (the PR key sync uses it).
    pub(crate) async fn find_ref_on(
        conn: &mut Conn,
        reference: &str,
    ) -> Result<Option<TasksRow>, AwmError> {
        let id = Self::resolve_ref_on(conn, reference).await?;
        Ok(repo::get(conn, &id)
            .await?
            .filter(|t| t.deleted_at.is_none()))
    }

    pub async fn find_ref(&self, reference: &str) -> Result<Option<TasksRow>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::find_ref_on(&mut c, reference).await
    }

    /// The live task row; a trashed task is NotFound with the restore hint (CONTRACT "Soft delete").
    pub(crate) async fn must_get_task(conn: &mut Conn, id: &str) -> Result<TasksRow, AwmError> {
        match repo::get(conn, id).await? {
            None => Err(AwmError::not_found("Task", id, None)),
            Some(t) if t.deleted_at.is_some() => {
                Err(AwmError::not_found("Task", id, Some(DELETED_TASK_HINT)))
            }
            Some(t) => Ok(t),
        }
    }

    /// Every dependency edge of the project (`projectEdges`).
    pub(crate) async fn project_edges(
        conn: &mut Conn,
        project_id: &str,
    ) -> Result<Edges, AwmError> {
        let mut edges = Edges::new();
        for (from, to) in repo::project_edges(conn, project_id).await? {
            edges.entry(from).or_default().push(to);
        }
        Ok(edges)
    }

    /// Replaces the task's prerequisites with `ids` (deduped; keys allowed). Unknown id -> NotFound; self, other
    /// project, too many, cycle -> Conflict. Records `task.dependencies_changed {added, removed}`; an unchanged set
    /// writes nothing. `emit: false` (bulk create) writes without events; `edges` (bulk create) is read instead of
    /// the database and updated (`setDependencies`).
    pub(crate) async fn set_dependencies(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        ids: &[String],
        actor: &Actor,
        emit: bool,
        edges: Option<&mut Edges>,
    ) -> Result<(), AwmError> {
        let mut wanted: Vec<String> = Vec::new();
        for id in ids {
            let r = Self::resolve_ref_on(tx.conn(), id).await?;
            if !wanted.contains(&r) {
                wanted.push(r);
            }
        }
        if wanted.contains(&task.id) {
            return Err(AwmError::Conflict(format!(
                "Task #{} cannot depend on itself",
                task.id
            )));
        }
        if wanted.len() > MAX_DEPENDENCIES {
            return Err(AwmError::Conflict(format!(
                "A task can have at most {MAX_DEPENDENCIES} dependencies"
            )));
        }
        for id in &wanted {
            match repo::get(tx.conn(), id).await? {
                None => return Err(AwmError::not_found("Task", id, None)),
                Some(d) if d.deleted_at.is_some() => {
                    return Err(AwmError::not_found("Task", id, Some(DELETED_TASK_HINT)));
                }
                Some(d) if d.project_id != task.project_id => {
                    return Err(AwmError::Conflict(format!(
                        "Task #{id} belongs to another project"
                    )));
                }
                Some(_) => {}
            }
        }
        let current = repo::live_prerequisite_ids(tx.conn(), &task.id).await?;
        let added: Vec<String> = wanted
            .iter()
            .filter(|id| !current.contains(id))
            .cloned()
            .collect();
        let removed: Vec<String> = current
            .iter()
            .filter(|id| !wanted.contains(id))
            .cloned()
            .collect();
        if added.is_empty() && removed.is_empty() {
            return Ok(());
        }
        if !added.is_empty() {
            let cycle = match edges.as_deref() {
                Some(e) => find_cycle(&task.id, &wanted, e),
                None => find_cycle(
                    &task.id,
                    &wanted,
                    &Self::project_edges(tx.conn(), &task.project_id).await?,
                ),
            };
            if let Some(path) = cycle {
                let path: Vec<String> = path.iter().map(|id| format!("#{id}")).collect();
                return Err(AwmError::Conflict(format!(
                    "Dependency cycle: {}",
                    path.join(" -> ")
                )));
            }
        }
        if let Some(e) = edges {
            let list = e.entry(task.id.clone()).or_default();
            list.retain(|id| !removed.contains(id));
            list.extend(added.iter().cloned());
        }
        let ts = now();
        for id in &removed {
            repo::delete_dependency(tx.conn(), &task.id, id).await?;
        }
        for id in &added {
            repo::insert_dependency(tx.conn(), &task.id, id, &ts).await?;
        }
        repo::set_updated_at(tx.conn(), &task.id, &ts).await?;
        let mut input = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::TaskDependenciesChanged,
            obj(json!({"added": added, "removed": removed})),
        );
        input.task_id = Some(task.id.clone());
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions { emit, is_new: None })
            .await?;
        if emit {
            Self::emit_task(
                tx,
                &task.project_id,
                &task.id,
                Some(parse_enum!(&task.status)?),
                None,
            )
            .await?;
        }
        Ok(())
    }

    /// Queues `task.changed` for one task with its status (`emitTask`).
    pub(crate) async fn emit_task(
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: &str,
        status: Option<Status>,
        from: Option<Status>,
    ) -> Result<(), AwmError> {
        emit_task_changed(tx, project_id, task_id, status, from).await
    }

    /// Queues `task.changed` for every task waiting on `task` (`emitDependents`).
    #[allow(dead_code)] // used by the update / delete steps
    pub(crate) async fn emit_dependents(
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
    ) -> Result<(), AwmError> {
        for id in repo::dependent_ids(tx.conn(), &task.id).await? {
            Self::emit_task(tx, &task.project_id, &id, None, None).await?;
        }
        Ok(())
    }

    /// Queues `task.changed` for the parent task (`emitParent`).
    pub(crate) async fn emit_parent(
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        parent_id: Option<&str>,
    ) -> Result<(), AwmError> {
        match parent_id {
            Some(p) => Self::emit_task(tx, project_id, p, None, None).await,
            None => Ok(()),
        }
    }

    /// Levels of the task's subtree (1 = no children; trashed included); 1 for a task not created yet.
    pub(crate) async fn subtree_height(conn: &mut Conn, id: Option<&str>) -> Result<i64, AwmError> {
        let Some(id) = id else { return Ok(1) };
        let mut seen: HashSet<String> = HashSet::from([id.to_string()]);
        let mut frontier = vec![id.to_string()];
        let mut height = 1;
        loop {
            let mut next = Vec::new();
            for p in &frontier {
                for c in repo::child_ids(conn, p).await? {
                    if seen.insert(c.clone()) {
                        next.push(c);
                    }
                }
            }
            if next.is_empty() {
                return Ok(height);
            }
            frontier = next;
            height += 1;
        }
    }

    /// Parent rules (CONTRACT "Parent tasks (epics)") for putting task `task_id` (`None` = not created yet) of
    /// `project_id` under `parent_id`: unknown / trashed parent -> NotFound; itself, another project, a cycle,
    /// more than MAX_TASK_DEPTH levels -> Conflict. Walks trashed rows too (`assertParent`).
    pub(crate) async fn assert_parent(
        conn: &mut Conn,
        task_id: Option<&str>,
        project_id: &str,
        parent_id: &str,
    ) -> Result<(), AwmError> {
        if task_id == Some(parent_id) {
            return Err(AwmError::Conflict(format!(
                "Task #{parent_id} cannot be its own parent"
            )));
        }
        let parent = match repo::get(conn, parent_id).await? {
            None => return Err(AwmError::not_found("Task", parent_id, None)),
            Some(p) if p.deleted_at.is_some() => {
                return Err(AwmError::not_found(
                    "Task",
                    parent_id,
                    Some(DELETED_TASK_HINT),
                ));
            }
            Some(p) => p,
        };
        if parent.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Task #{parent_id} belongs to another project"
            )));
        }
        let mut chain = vec![parent_id.to_string()];
        let mut next = parent.parent_id;
        while let Some(n) = next {
            if Some(n.as_str()) == task_id {
                let mut ids = vec![n.clone()];
                ids.extend(chain.iter().cloned());
                ids.push(n.clone());
                let path: Vec<String> = ids.iter().map(|id| format!("#{id}")).collect();
                return Err(AwmError::Conflict(format!(
                    "Parent cycle: {}",
                    path.join(" -> ")
                )));
            }
            if chain.contains(&n) {
                break; // a cycle above the task (corrupt data): stop walking
            }
            chain.push(n.clone());
            next = repo::raw_parent_of(conn, &n).await?.flatten();
        }
        if chain.len() as i64 + Self::subtree_height(conn, task_id).await? > MAX_TASK_DEPTH {
            return Err(AwmError::Conflict(format!(
                "Tasks nest at most {MAX_TASK_DEPTH} levels"
            )));
        }
        Ok(())
    }

    /// The project's highest task position (`maxPosition`).
    pub(crate) async fn max_position(conn: &mut Conn, project_id: &str) -> Result<i64, AwmError> {
        Ok(repo::max_position(conn, project_id).await?)
    }

    /// The next task number of the project (CONTRACT "Task keys"); a counter behind the numbers in use is lifted
    /// first (`nextTaskNumber`). Inside a transaction.
    pub(crate) async fn next_task_number(
        conn: &mut Conn,
        project_id: &str,
    ) -> Result<i64, AwmError> {
        let in_use = repo::max_number(conn, project_id).await?;
        let next = repo::bump_next_task_number(conn, project_id, in_use).await?;
        Ok(next.unwrap_or(in_use + 2) - 1)
    }
}

#[cfg(test)]
mod tests;
