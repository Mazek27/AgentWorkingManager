//! Phase 2 of the import (`write` of `project-import.ts`, inside ONE `ctx.mutate`): app types, labels, milestones,
//! sprints, custom fields, the tasks (`tasks.createMany` with the importer's extras), comments, relations, the
//! archiving of fields and the `project.imported` activity row.
//!
//! In Node the importer calls the public methods of the other services, which join the outer transaction. The
//! Rust services open their own transaction in every public method and keep their `*_in` variants private, so the
//! creates below are STAND-INs that do what `create_in` of each service does (same checks, same rows, same
//! activity payloads and events) on the caller's transaction. Each names the service whose `create_in` should be
//! made `pub` to replace it:
//!
//! * labels / milestones / sprints / app types: `LabelsService::create_in`, `MilestonesService::create_in`,
//!   `SprintsService::create_in`, `AppTypesService::create_in`
//! * relations: `RelationsService::link` (no `link_in`; only the checks an import can hit are repeated)
//! * custom fields: the fields service is not ported at all (`fields.create`, `fields.update(archived)`)
//! * tasks: `TasksService::create_many` opens its own transaction and `InsertOpts` is not nameable here;
//!   see [`CreateManyIn`].

use super::draft::RelationKind;
use super::plan::{NewAppType, NewLabel, NewMilestone, Plan, PlannedField, PlannedSprint};
use crate::errors::AwmError;
use crate::services::activity::{ActivityService, RecordActivityInput};
use crate::services::agents::AgentsService;
use crate::services::app_types::resolve_ref_in;
use crate::services::comments::CommentsService;
use crate::services::context::Actor;
use crate::services::labels::{first_unused_color, parse_color};
use crate::services::sprints::add_days;
use crate::services::task_events::emit_task_changed;
use crate::services::tasks::{
    CreateManyInternal, ImportExtras, ImportNoteEntry, ImportSubtask, ImportSummary, ImportedInfo,
    TasksService,
};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::{
    app_types as app_types_repo, labels as labels_repo, milestones as milestones_repo,
    project_import as repo, relations as relations_repo, sprints as sprints_repo,
};
use awm_db::rows::{AppTypesRow, CustomFieldsRow, LabelsRow, MilestonesRow, SprintsRow, TasksRow};
use awm_shared::model_a::{
    ActivityType, LabelColor, MAX_APP_TYPES_PER_PROJECT, MAX_FIELDS_PER_PROJECT,
    MAX_LABELS_PER_PROJECT, MAX_RELATIONS_PER_TASK, TaskRelationKind, TaskRelationSide,
};
use awm_shared::model_b::{
    MAX_SPRINTS_PER_PROJECT, RelationChange, SPRINT_DEFAULT_DAYS, TaskRelationsChangedPayload,
};
use awm_shared::model_c::{CreateTasksInput, CreateTasksItem};
use awm_shared::model_d::{ImportCreated, ImportRequest, ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

pub(super) struct Written {
    pub labels_new: Vec<(String, LabelColor)>,
    pub created: ImportCreated,
}

/// `(batch key, inserted row, subtask ids)` of one task `create_many_in` created.
pub type CreatedRow = (Option<String>, TasksRow, Vec<String>);

/// STAND-IN (tasks): `TasksService::create_many_in(tx, input, actor, internal)`, the body of `create_many` that runs
/// inside the caller's transaction (everything of `create_many` from `si::project_in` to the two `tx.emit`s; the
/// cap / key checks, `projects.must_get`, the agent heartbeat and the `CreatedTaskRef` reads stay in `create_many`).
/// It cannot be written outside `services/tasks/` (`InsertOpts` is private to `tasks::create`). This trait gives the
/// call site its final shape: once the inherent method exists it wins over the trait method, and this trait and
/// its impl can be deleted.
pub trait CreateManyIn {
    async fn create_many_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: CreateTasksInput,
        actor: &Actor,
        internal: Option<CreateManyInternal>,
    ) -> Result<Vec<CreatedRow>, AwmError>;
}

impl CreateManyIn for TasksService {
    async fn create_many_in(
        &self,
        _tx: &mut Tx<ServerEvent>,
        _input: CreateTasksInput,
        _actor: &Actor,
        _internal: Option<CreateManyInternal>,
    ) -> Result<Vec<CreatedRow>, AwmError> {
        Err(AwmError::Internal(
            "project import: TasksService::create_many_in is not exposed yet (STAND-IN)".into(),
        ))
    }
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn color_str(c: LabelColor) -> String {
    serde_json::to_value(c)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

pub(super) struct Writer<'a> {
    pub activity: &'a ActivityService,
    pub agents: &'a AgentsService,
    pub comments: &'a CommentsService,
    pub tasks: &'a TasksService,
}

impl Writer<'_> {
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
        self.activity.record(tx, input, Default::default()).await?;
        Ok(())
    }

    /// STAND-IN (app_types: `create_in` is private).
    async fn create_app_type(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        t: &NewAppType,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        if app_types_repo::get_by_name(tx.conn(), project_id, &t.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "App type name already exists: {}",
                t.name
            )));
        }
        let existing = app_types_repo::list_plain(tx.conn(), project_id).await?;
        if existing.len() >= MAX_APP_TYPES_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many app types in the project (max {MAX_APP_TYPES_PER_PROJECT})"
            )));
        }
        let ts = now();
        let row = AppTypesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: t.name.clone(),
            color: color_str(t.color),
            created_at: ts.clone(),
            updated_at: ts,
        };
        app_types_repo::insert(tx.conn(), &row).await?;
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
        Ok(())
    }

    /// STAND-IN (labels: `create_in` is private).
    async fn create_label(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        l: &NewLabel,
        actor: &Actor,
    ) -> Result<(String, LabelColor), AwmError> {
        if labels_repo::get_by_name(tx.conn(), project_id, &l.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Label name already exists: {}",
                l.name
            )));
        }
        let existing = labels_repo::list_plain(tx.conn(), project_id).await?;
        if existing.len() >= MAX_LABELS_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many labels in the project (max {MAX_LABELS_PER_PROJECT})"
            )));
        }
        let ts = now();
        let row = LabelsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: l.name.clone(),
            color: color_str(l.color),
            created_at: ts.clone(),
            updated_at: ts,
        };
        labels_repo::insert(tx.conn(), &row).await?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::LabelCreated,
            json!({"name": row.name, "color": row.color}),
        )
        .await?;
        tx.emit(ServerEvent::new(ServerEventType::LabelChanged, project_id));
        Ok((row.name, parse_color(&row.color)?))
    }

    /// STAND-IN (milestones: `create_in` is private).
    async fn create_milestone(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        m: &NewMilestone,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        if milestones_repo::get_by_name(tx.conn(), project_id, m.name.trim())
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Milestone name already exists: {}",
                m.name
            )));
        }
        let app_type_id =
            resolve_ref_in(tx.conn(), project_id, m.app_type.as_deref().map(Some), None)
                .await?
                .flatten();
        let ts = now();
        let row = MilestonesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: m.name.clone(),
            description: m.description.clone(),
            due_date: m.due_date.clone(),
            app_type_id,
            created_at: ts.clone(),
            updated_at: ts,
        };
        milestones_repo::insert(tx.conn(), &row).await?;
        let mut p = json!({"name": row.name});
        if let Some(d) = row.due_date.as_deref().filter(|d| !d.is_empty()) {
            p["dueDate"] = json!(d);
        }
        if let Some(a) = &row.app_type_id {
            p["appTypeId"] = json!(a);
        }
        self.record(tx, project_id, actor, ActivityType::MilestoneCreated, p)
            .await?;
        tx.emit(ServerEvent::new(
            ServerEventType::MilestoneChanged,
            project_id,
        ));
        Ok(())
    }

    /// STAND-IN (sprints: `create_in` is private). Default dates: today (UTC) or the day after the latest
    /// non-completed sprint's end, whichever is later; 14 days.
    async fn create_sprint(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        s: &PlannedSprint,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let name = s.name.trim().to_string();
        if sprints_repo::get_by_name(tx.conn(), project_id, &name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Sprint name already exists: {name}"
            )));
        }
        if sprints_repo::count(tx.conn(), project_id).await? >= MAX_SPRINTS_PER_PROJECT as i64 {
            return Err(AwmError::Conflict(format!(
                "Too many sprints in the project (max {MAX_SPRINTS_PER_PROJECT})"
            )));
        }
        let start_date = match &s.start_date {
            Some(d) => d.clone(),
            None => {
                let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
                let latest_end = sprints_repo::rows_of(tx.conn(), project_id)
                    .await?
                    .into_iter()
                    .filter(|r| r.state != "completed")
                    .map(|r| r.end_date)
                    .max();
                match latest_end {
                    None => today,
                    Some(end) => {
                        let next = add_days(&end, 1);
                        if next > today { next } else { today }
                    }
                }
            }
        };
        let end_date = s
            .end_date
            .clone()
            .unwrap_or_else(|| add_days(&start_date, SPRINT_DEFAULT_DAYS - 1));
        if end_date < start_date {
            return Err(AwmError::InvalidInput(
                "endDate must not be before startDate".into(),
            ));
        }
        let ts = now();
        let row = SprintsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name,
            goal: s.goal.clone(),
            start_date,
            end_date,
            state: "planned".into(),
            started_at: None,
            completed_at: None,
            completed_stats: None,
            created_at: ts.clone(),
            updated_at: ts,
            capacity_hours: None,
        };
        sprints_repo::insert(tx.conn(), &row).await?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::SprintCreated,
            json!({"name": row.name, "startDate": row.start_date, "endDate": row.end_date}),
        )
        .await?;
        tx.emit(ServerEvent::new(ServerEventType::SprintChanged, project_id));
        Ok(())
    }

    /// STAND-IN (fields: the service is not ported; `fields.create`). Returns the new field's id.
    async fn create_field(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        f: &PlannedField,
        actor: &Actor,
    ) -> Result<(String, String), AwmError> {
        let input = &f.input;
        if repo::field_by_name(tx.conn(), project_id, &input.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Field name already exists: {}",
                input.name
            )));
        }
        let existing = repo::fields(tx.conn(), project_id).await?;
        if existing.len() >= MAX_FIELDS_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many fields in the project (max {MAX_FIELDS_PER_PROJECT})"
            )));
        }
        let mut options: Vec<Value> = Vec::new();
        let mut used: Vec<LabelColor> = Vec::new();
        if input.field_type.is_choice() {
            for o in input.options.iter().flatten() {
                let color = o.color.unwrap_or_else(|| first_unused_color(used.clone()));
                used.push(color);
                options.push(json!({"id": new_id(), "name": o.name, "color": color_str(color)}));
            }
        }
        let ts = now();
        let type_name = serde_json::to_value(input.field_type)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let row = CustomFieldsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            r#type: type_name,
            options: Value::Array(options).to_string(),
            on_card: input.on_card.unwrap_or(false),
            in_list: input.in_list.unwrap_or(false),
            filterable: input.filterable.unwrap_or(false),
            required: input.required.unwrap_or(false),
            position: existing.iter().map(|f| f.position).max().unwrap_or(0) + 1,
            archived_at: None,
            created_at: ts.clone(),
            updated_at: ts,
        };
        repo::field_insert(tx.conn(), &row).await?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::FieldCreated,
            json!({"fieldId": row.id, "name": row.name, "type": row.r#type}),
        )
        .await?;
        tx.emit(ServerEvent::new(ServerEventType::FieldChanged, project_id));
        Ok((row.id, row.name))
    }

    /// STAND-IN (fields: `fields.update(id, {archived: true})`).
    async fn archive_field(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let cur = repo::field_get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Field", id, None))?;
        if cur.archived_at.is_some() {
            return Ok(());
        }
        let had_values = repo::field_live_value_count(tx.conn(), id).await? > 0;
        repo::field_archive(tx.conn(), id, &now()).await?;
        self.record(
            tx,
            project_id,
            actor,
            ActivityType::FieldUpdated,
            json!({"fieldId": id, "name": cur.name, "changed": ["archived"], "archived": true}),
        )
        .await?;
        tx.emit(ServerEvent::new(ServerEventType::FieldChanged, project_id));
        if had_values {
            tx.emit(ServerEvent::new(ServerEventType::TaskChanged, project_id));
        }
        Ok(())
    }

    /// STAND-IN (relations: no `link_in`): `relations.link(from, {kind, targets: [to]}, actor)` for two tasks of
    /// this batch. A fresh pair has no relation yet (the plan dropped repeated pairs); the second-original, duplicate
    /// cycle and per-task cap checks are kept.
    async fn link(
        &self,
        tx: &mut Tx<ServerEvent>,
        from: &str,
        to: &str,
        kind: TaskRelationKind,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let rows =
            relations_repo::tasks_by_ids(tx.conn(), &[from.to_string(), to.to_string()]).await?;
        let find = |id: &str| {
            rows.iter()
                .find(|r| r.id == id)
                .cloned()
                .ok_or_else(|| AwmError::not_found("Task", id, None))
        };
        let (task, other) = (find(from)?, find(to)?);
        if kind == TaskRelationKind::Duplicates {
            if let Some(original) = relations_repo::original_of(tx.conn(), &task.id).await?
                && original != other.id
            {
                return Err(AwmError::Conflict(format!(
                    "Task #{} is already a duplicate of #{original}",
                    task.id
                )));
            }
            // The duplicates chain: each task has at most one original, so the walk is a path.
            let mut path = vec![task.id.clone(), other.id.clone()];
            let mut cur = relations_repo::original_of(tx.conn(), &other.id).await?;
            let mut seen: std::collections::HashSet<String> = path.iter().cloned().collect();
            while let Some(c) = cur {
                path.push(c.clone());
                if c == task.id {
                    let shown: Vec<String> = path.iter().map(|id| format!("#{id}")).collect();
                    return Err(AwmError::Conflict(format!(
                        "Duplicate cycle: {}",
                        shown.join(" -> ")
                    )));
                }
                if !seen.insert(c.clone()) {
                    break;
                }
                cur = relations_repo::original_of(tx.conn(), &c).await?;
            }
        }
        for (id, extra) in [(&task.id, 1usize), (&other.id, 1usize)] {
            let n = crate::services::relations::relation_refs(tx.conn(), id)
                .await?
                .len()
                + extra;
            if n > MAX_RELATIONS_PER_TASK {
                return Err(AwmError::Conflict(format!(
                    "Task #{id} can have at most {MAX_RELATIONS_PER_TASK} relations"
                )));
            }
        }
        let kind_name = match kind {
            TaskRelationKind::Relates => "relates",
            TaskRelationKind::Duplicates => "duplicates",
        };
        let ts = now();
        relations_repo::insert(tx.conn(), &task.id, &other.id, kind_name, &ts).await?;
        relations_repo::touch_tasks(tx.conn(), &[task.id.clone(), other.id.clone()], &now())
            .await?;
        let (side, mirror) = match kind {
            TaskRelationKind::Relates => (TaskRelationSide::Relates, TaskRelationSide::Relates),
            TaskRelationKind::Duplicates => {
                (TaskRelationSide::Duplicates, TaskRelationSide::DuplicatedBy)
            }
        };
        let make = |added: RelationChange, mirror: bool| -> Result<Map<String, Value>, AwmError> {
            let p = TaskRelationsChangedPayload {
                added: vec![added],
                removed: vec![],
                mirror: mirror.then_some(true),
            };
            match serde_json::to_value(p) {
                Ok(Value::Object(m)) => Ok(m),
                other => Err(AwmError::Internal(format!("relations payload: {other:?}"))),
            }
        };
        let mut first = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::TaskRelationsChanged,
            make(
                RelationChange {
                    task_id: other.id.clone(),
                    title: other.title.clone(),
                    relation: side,
                },
                false,
            )?,
        );
        first.task_id = Some(task.id.clone());
        first.agent_id = actor.agent_id.clone();
        self.activity.record(tx, first, Default::default()).await?;
        let mut second = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::TaskRelationsChanged,
            make(
                RelationChange {
                    task_id: task.id.clone(),
                    title: task.title.clone(),
                    relation: mirror,
                },
                true,
            )?,
        );
        second.task_id = Some(other.id.clone());
        second.agent_id = actor.agent_id.clone();
        self.activity.record(tx, second, Default::default()).await?;
        for id in [&task.id, &other.id] {
            emit_task_changed(tx, &task.project_id, id, None, None).await?;
        }
        Ok(())
    }

    /// Phase 2 body (inside `ctx.mutate`): app types, labels, milestones, sprints, fields, tasks, comments,
    /// relations, `project.imported`.
    pub(super) async fn write(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        req: &ImportRequest,
        plan: &Plan,
        actor: &Actor,
    ) -> Result<Written, AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch_in(tx, id).await?;
        }
        for t in &plan.app_types_new {
            self.create_app_type(tx, project_id, t, actor).await?;
        }
        let mut created_labels = Vec::new();
        for l in &plan.labels_new {
            created_labels.push(self.create_label(tx, project_id, l, actor).await?);
        }
        for m in &plan.milestones_new {
            self.create_milestone(tx, project_id, m, actor).await?;
        }
        for s in &plan.sprints_new {
            self.create_sprint(tx, project_id, s, actor).await?;
        }
        let mut created_fields: Vec<(String, bool)> = Vec::new();
        for f in &plan.fields_new {
            let (id, _name) = self.create_field(tx, project_id, f, actor).await?;
            created_fields.push((id, f.archive));
        }

        let (items, extras) = items_of(req, plan)?;
        let rows = if items.is_empty() {
            Vec::new()
        } else {
            self.tasks
                .create_many_in(
                    tx,
                    CreateTasksInput {
                        project_id: project_id.to_string(),
                        agent_id: None,
                        tasks: items,
                    },
                    actor,
                    Some(CreateManyInternal {
                        skip_review_gate: true,
                        extras,
                    }),
                )
                .await?
        };
        // Relations after the insert, inside the same mutate; never `close` (the file's statuses are kept as they are).
        let id_of_key: std::collections::HashMap<&str, &str> = rows
            .iter()
            .filter_map(|(k, t, _)| k.as_deref().map(|k| (k, t.id.as_str())))
            .collect();
        let mut comment_count = 0;
        for p in &plan.tasks {
            if !p.task.comments.is_empty() {
                let bodies: Vec<String> = p.task.comments.iter().map(|c| c.body.clone()).collect();
                comment_count += self
                    .comments
                    .import_many_in(tx, id_of_key[p.key.as_str()], &bodies, actor)
                    .await?;
            }
        }
        for r in &plan.relations {
            let kind = match r.kind {
                RelationKind::Relates => TaskRelationKind::Relates,
                RelationKind::Duplicates => TaskRelationKind::Duplicates,
            };
            self.link(
                tx,
                id_of_key[r.from.as_str()],
                id_of_key[r.to.as_str()],
                kind,
                actor,
            )
            .await?;
        }
        // Fields the file marks archived are archived only now: an archived field accepts no values.
        for (id, archive) in &created_fields {
            if *archive {
                self.archive_field(tx, project_id, id, actor).await?;
            }
        }
        let subtasks: usize = plan.tasks.iter().map(|p| p.task.subtasks.len()).sum();
        let criteria: usize = plan.tasks.iter().map(|p| p.task.criteria.len()).sum();
        let source = json!(req.source).as_str().unwrap_or_default().to_string();
        let mut pl = Map::new();
        pl.insert("source".into(), json!(source));
        if let Some(f) = req.options.as_ref().and_then(|o| o.file_name.as_ref())
            && !f.is_empty()
        {
            pl.insert("fileName".into(), json!(f));
        }
        pl.insert("tasks".into(), json!(rows.len()));
        pl.insert("subtasks".into(), json!(subtasks));
        if criteria > 0 {
            pl.insert("criteria".into(), json!(criteria));
        }
        pl.insert("labelsCreated".into(), json!(created_labels.len()));
        pl.insert("milestonesCreated".into(), json!(plan.milestones_new.len()));
        if !created_fields.is_empty() {
            pl.insert("fieldsCreated".into(), json!(created_fields.len()));
        }
        if !plan.sprints_new.is_empty() {
            pl.insert("sprintsCreated".into(), json!(plan.sprints_new.len()));
        }
        if comment_count > 0 {
            pl.insert("comments".into(), json!(comment_count));
        }
        pl.insert("skipped".into(), json!(plan.skipped));
        pl.insert("warnings".into(), json!(plan.warnings.len()));
        let mut input = RecordActivityInput::new(project_id, ActivityType::ProjectImported, pl);
        input.agent_id = actor.agent_id.clone();
        self.activity.record(tx, input, Default::default()).await?;
        Ok(Written {
            labels_new: created_labels,
            created: ImportCreated {
                tasks: rows.len() as i64,
                subtasks: subtasks as i64,
                labels: plan.labels_new.len() as i64,
                milestones: plan.milestones_new.len() as i64,
                task_ids: rows
                    .iter()
                    .take(super::IMPORT_CREATED_IDS)
                    .map(|(_, t, _)| t.id.clone())
                    .collect(),
            },
        })
    }
}

/// The `createMany` items and the importer's extras of the plan (index-aligned).
fn items_of(
    req: &ImportRequest,
    plan: &Plan,
) -> Result<(Vec<CreateTasksItem>, Vec<Option<ImportExtras>>), AwmError> {
    let preserve = req
        .options
        .as_ref()
        .is_some_and(|o| o.preserve_timestamps == Some(true));
    let source = json!(req.source).as_str().unwrap_or_default().to_string();
    let mut items = Vec::with_capacity(plan.tasks.len());
    let mut extras = Vec::with_capacity(plan.tasks.len());
    for p in &plan.tasks {
        let task = &p.task;
        let mut m = Map::new();
        m.insert("key".into(), json!(p.key));
        m.insert("title".into(), json!(task.title));
        if let Some(d) = &task.description {
            m.insert("description".into(), json!(d));
        }
        m.insert("status".into(), json!(task.status));
        m.insert("priority".into(), json!(task.priority));
        if let Some(e) = &task.estimate {
            m.insert("estimate".into(), json!(e));
        }
        if !task.labels.is_empty() {
            m.insert("labels".into(), json!(task.labels));
        }
        if let Some(ms) = &task.milestone {
            m.insert("milestone".into(), json!(ms));
        }
        if let Some(a) = task.app_type.as_deref().filter(|a| !a.is_empty()) {
            m.insert("appType".into(), json!(a));
        }
        if !p.blocked_by_keys.is_empty() {
            m.insert("blockedBy".into(), json!(p.blocked_by_keys));
        }
        if let Some(k) = &p.parent_key {
            m.insert("parentId".into(), json!(k));
        }
        if let Some(d) = &task.due_date {
            m.insert("dueDate".into(), json!(d));
        }
        if !p.fields.is_empty() {
            let f: BTreeMap<&str, &awm_shared::model_a::FieldValue> =
                p.fields.iter().map(|(k, v)| (k.as_str(), v)).collect();
            m.insert("fields".into(), json!(f));
        }
        if let Some(s) = &p.sprint {
            m.insert("sprint".into(), json!(s));
        }
        if !task.subtasks.is_empty() {
            let subs: Vec<Value> = task
                .subtasks
                .iter()
                .map(|s| {
                    let mut o = Map::new();
                    o.insert("title".into(), json!(s.title));
                    if let Some(e) = &s.estimate {
                        o.insert("estimate".into(), json!(e));
                    }
                    if let Some(md) = &s.model {
                        o.insert("model".into(), json!(md));
                    }
                    Value::Object(o)
                })
                .collect();
            m.insert("subtasks".into(), Value::Array(subs));
        }
        let item: CreateTasksItem = serde_json::from_value(Value::Object(m))
            .map_err(|e| AwmError::Internal(format!("project import item: {e}")))?;
        items.push(item);

        let o = &task.original;
        extras.push(Some(ImportExtras {
            archived: task.archived,
            notes: task.notes.clone(),
            summary: task.summary.as_ref().map(|s| ImportSummary {
                changed: s.changed.clone(),
                remaining: s.remaining.clone(),
            }),
            subtasks: task
                .subtasks
                .iter()
                .map(|s| {
                    Some(ImportSubtask {
                        status: Some(s.status),
                        notes: s.notes.clone(),
                        files: s.files.clone(),
                        commits: s.commits.clone(),
                    })
                })
                .collect(),
            note_entries: task
                .note_entries
                .iter()
                .map(|e| ImportNoteEntry {
                    body: e.body.clone(),
                    author: e.author.clone(),
                    subtask_index: e.subtask_index,
                })
                .collect(),
            link_files: task.links.files.clone(),
            link_commits: task.links.commits.clone(),
            link_prs: task.links.prs.clone(),
            documents: task
                .documents
                .iter()
                .map(|d| (d.name.clone(), d.content.clone()))
                .collect(),
            criteria: task
                .criteria
                .iter()
                .map(|c| (c.text.clone(), c.done))
                .collect(),
            created_at: o.created_at.clone().filter(|_| preserve),
            completed_at: o.completed_at.clone().filter(|_| {
                preserve
                    && o.created_at.is_some()
                    && task.status == awm_shared::model_a::Status::Done
            }),
            agent_id: p.agent_id.clone(),
            imported: ImportedInfo {
                source: source.clone(),
                original_created_at: o.created_at.clone(),
                original_completed_at: o.completed_at.clone(),
                external_ref: o.external_ref.clone(),
                assignee: o.assignee.clone(),
            },
        }));
    }
    Ok((items, extras))
}
