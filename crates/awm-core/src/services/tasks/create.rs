//! `create` / `createMany` and their shared insert (`insertTask`, `insertImportedRows`, `importedTaskColumns`).

use super::standins::{self as si, ProjectGate};
use super::{
    CREATE_NOT_READY_HINT, TasksService, assert_criteria_gate, assert_label_count,
    assert_review_gate_in, dod_check_of, is_dod_status, merge_criteria, obj,
};
use crate::errors::AwmError;
use crate::services::activity::{RecordActivityInput, RecordActivityOptions};
use crate::services::context::Actor;
use crate::services::fields::FieldsService;
use crate::services::labels::assert_no_marker_label;
use crate::services::task_fields::{
    FieldCatalog, FieldChange, apply_field_changes, assert_required_fields, copy_field_values,
    decode_field_value, named_field_values, resolve_field_input, stored_field_values,
};
use crate::services::templates::{TemplatesService, apply_template_params};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::tasks as repo;
use awm_db::rows::{NoteEntriesRow, SubtasksRow, TaskCriteriaRow, TaskDocumentsRow, TasksRow};
use awm_shared::helpers::task_key::format_task_key;
use awm_shared::model_a::{
    ActivityType, CustomField, DEFAULT_PRIORITY, Estimate, FieldValue, LINK_LIMITS, Status,
    SubtaskModel, SubtaskStatus,
};
use awm_shared::model_b::{HandoffLists, TaskDetail, TaskSummary};
use awm_shared::model_c::{
    CreateTaskFields, CreateTaskInput, CreateTasksInput, CreateTasksResult, CreatedTaskRef,
    MAX_BULK_TASKS, SubtaskSpec,
};
use awm_shared::model_d::{IMPORT_MAX_TASKS, ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

/// `opts.schedule` of `create` (recurring tasks): `run` is `auto` (the scheduler) or `manual` ("run now").
#[derive(Debug, Clone)]
pub struct ScheduleRef {
    pub id: String,
    pub name: String,
    pub run: String,
}

/// Internal options of `create` (never on the wire).
#[derive(Debug, Clone, Default)]
pub struct CreateOpts {
    /// GitHub import: stored on the row and added to `task.created`; the caller checked it is free.
    pub external_ref: Option<String>,
    pub schedule: Option<ScheduleRef>,
    pub skip_review_gate: bool,
    /// Skip the required custom fields check (schedule runs and GitHub imports skip it anyway).
    pub skip_required_fields: bool,
}

/// Handoff of an imported task (stored with the importing actor as author).
#[derive(Debug, Clone)]
pub struct ImportSummary {
    pub changed: String,
    pub remaining: String,
    pub lists: HandoffLists,
}

/// Import data of one subtask (index-aligned with the item's subtasks).
#[derive(Debug, Clone, Default)]
pub struct ImportSubtask {
    pub status: Option<SubtaskStatus>,
    pub notes: Option<String>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
}

/// An imported note entry; `author` = the original author name (`None` = the importing actor).
#[derive(Debug, Clone)]
pub struct ImportNoteEntry {
    pub body: String,
    pub author: Option<String>,
    pub subtask_index: Option<usize>,
}

/// `task.created` payload `imported` (keys in this order, absent ones left out).
#[derive(Debug, Clone, Default)]
pub struct ImportedInfo {
    pub source: String,
    pub original_created_at: Option<String>,
    pub original_completed_at: Option<String>,
    pub external_ref: Option<String>,
    pub assignee: Option<String>,
}

/// Import-only data of one `create_many` item (`ImportExtras`, CONTRACT "Export and import"), written right after
/// the task in the same transaction, without activity of its own (except `task.archived`).
#[derive(Debug, Clone, Default)]
pub struct ImportExtras {
    pub archived: bool,
    pub notes: Option<String>,
    pub summary: Option<ImportSummary>,
    pub subtasks: Vec<Option<ImportSubtask>>,
    pub note_entries: Vec<ImportNoteEntry>,
    pub link_files: Vec<String>,
    pub link_commits: Vec<String>,
    pub link_prs: Vec<String>,
    /// `(name, content)`, version 1.
    pub documents: Vec<(String, String)>,
    /// `(text, done)` in order; no `criterion.added` rows.
    pub criteria: Vec<(String, bool)>,
    pub created_at: Option<String>,
    pub completed_at: Option<String>,
    pub agent_id: Option<String>,
    pub imported: ImportedInfo,
}

/// Internal options of `create_many` (the importer).
#[derive(Debug, Clone, Default)]
pub struct CreateManyInternal {
    pub skip_review_gate: bool,
    /// Index-aligned with `input.tasks`.
    pub extras: Vec<Option<ImportExtras>>,
}

/// Options of `insert_task` (`insertTask`).
#[derive(Default)]
pub(crate) struct InsertOpts<'a> {
    pub external_ref: Option<&'a str>,
    pub schedule: Option<&'a ScheduleRef>,
    pub emit: bool,
    /// The original's id when the task is a clone (`clonedFrom` in `task.created`).
    pub cloned_from: Option<&'a str>,
    pub extras: Option<&'a ImportExtras>,
    pub require_fields: bool,
    pub required_prefix: &'a str,
    /// Run the acceptance-criteria gate for this actor.
    pub criteria_gate: Option<&'a Actor>,
}

/// `(title, estimate, model)` of a step.
type Step = (String, Option<Estimate>, Option<SubtaskModel>);

fn spec_of(s: &SubtaskSpec) -> Step {
    match s {
        SubtaskSpec::Title(t) => (t.clone(), None, None),
        SubtaskSpec::Full(f) => (f.title.clone(), f.estimate, f.model),
    }
}

impl TasksService {
    /// `importedTaskColumns`: handoff, links and `archived_at` (done tasks only) of an imported task.
    fn apply_imported_columns(
        row: &mut TasksRow,
        extras: &ImportExtras,
        root: &[String],
        author: &(
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
        ts: &str,
    ) -> Result<(), AwmError> {
        if let Some(s) = extras
            .summary
            .as_ref()
            .filter(|s| !s.changed.trim().is_empty())
        {
            let summary = TaskSummary {
                changed: s.changed.trim().to_string(),
                files: Vec::new(),
                remaining: s.remaining.trim().to_string(),
                retro: None,
                lists: s.lists.clone(),
                agent_id: author.0.clone(),
                agent_name: author.1.clone(),
                user_id: author.2.clone(),
                user_name: author.3.clone(),
                created_at: ts.to_string(),
            };
            row.summary = Some(to_json!(&summary)?);
        }
        let cap = |mut v: Vec<String>, n: usize| {
            v.truncate(n);
            v
        };
        if !extras.link_files.is_empty() {
            let f = cap(
                si::merge_files(&[], &extras.link_files, root),
                LINK_LIMITS.files_per_entity,
            );
            row.files = to_json!(&f)?;
        }
        if !extras.link_commits.is_empty() {
            let c = cap(
                si::merge_commits(&[], &extras.link_commits),
                LINK_LIMITS.commits_per_entity,
            );
            row.commits = to_json!(&c)?;
        }
        if !extras.link_prs.is_empty() {
            let p = cap(
                si::merge_prs(&[], &extras.link_prs),
                LINK_LIMITS.prs_per_entity,
            );
            row.prs = to_json!(&p)?;
        }
        if extras.archived && row.status == "done" {
            row.archived_at = Some(ts.to_string());
        }
        Ok(())
    }

    /// Inserts one task at `position` with its subtasks (explicit ones, then the template's steps, then its
    /// verification steps) and records `task.created` + one `subtask.created` per subtask (`insertTask`); inside the
    /// caller's transaction. Dependencies, the readiness gate, the parent rules and `task.changed` are the caller's
    /// job; `input.parent_id` is stored as given (create resolved and checked it). `actor` = who asks (its rights);
    /// `actor_id` = the agent the activity names, which may come from the request body.
    #[allow(clippy::too_many_arguments)] // mirrors insertTask in tasks.ts
    pub(crate) async fn insert_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        project: &ProjectGate,
        input: &CreateTaskFields,
        assignee: Option<&str>,
        actor: &Actor,
        actor_id: Option<&str>,
        position: i64,
        opts: InsertOpts<'_>,
    ) -> Result<(TasksRow, Vec<String>), AwmError> {
        // Custom field values (by id / by name); a clone copies the original's rows instead.
        let all_fields = FieldsService::all_of_in(tx.conn(), &project.id).await?;
        let live_fields: Vec<CustomField> = all_fields
            .iter()
            .filter(|f| f.archived_at.is_none())
            .cloned()
            .collect();
        let resolved_fields = if opts.cloned_from.is_some() {
            None
        } else {
            resolve_field_input(
                &FieldCatalog(all_fields),
                &project.id,
                input.field_values.as_ref(),
                input.fields.as_ref(),
            )?
        };
        if opts.require_fields {
            assert_required_fields(&live_fields, resolved_fields.as_ref(), opts.required_prefix)?;
        }
        let from_template = match &input.template {
            Some(name) => Some(TemplatesService::for_task_in(tx.conn(), &project.id, name).await?),
            None => None,
        };
        if input
            .template_params
            .as_ref()
            .is_some_and(|p| !p.is_empty())
            && from_template.is_none()
        {
            return Err(AwmError::InvalidInput(
                "templateParams needs template".into(),
            ));
        }
        let applied = match &from_template {
            Some(t) => Some(apply_template_params(
                &t.template,
                input.template_params.as_ref(),
            )?),
            None => None,
        };
        let conn = tx.conn();
        let milestone_id = si::resolve_milestone_id(
            conn,
            &project.id,
            input.milestone.as_deref().map(Some),
            input.milestone_id.as_deref().map(Some),
        )
        .await?
        .flatten();
        let sprint_id = si::resolve_sprint_id(
            conn,
            &project.id,
            input.sprint.as_deref().map(Some),
            input.sprint_id.as_deref().map(Some),
            None,
        )
        .await?
        .flatten();
        // The explicit app type wins over the template's (`??` also passes over an explicit null).
        let app_type_id = si::resolve_app_type(
            conn,
            &project.id,
            input.app_type.as_deref().map(Some),
            input.app_type_id.as_deref().map(Some),
        )
        .await?
        .flatten()
        .or_else(|| from_template.as_ref().and_then(|t| t.app_type_id.clone()));
        let explicit_labels = si::resolve_labels(
            conn,
            &project.id,
            input.labels.as_deref(),
            input.label_ids.as_deref(),
        )
        .await?
        .unwrap_or_default();
        let template_labels = match &from_template {
            Some(t) => si::resolve_label_ids(conn, &project.id, &t.label_ids).await?,
            None => Vec::new(),
        };
        let mut labels = explicit_labels.clone();
        labels.extend(
            template_labels
                .into_iter()
                .filter(|(id, _)| !explicit_labels.iter().any(|(e, _)| e == id)),
        );
        assert_label_count(labels.len())?;
        let added: Vec<&str> = labels.iter().map(|(id, _)| id.as_str()).collect();
        assert_no_marker_label(conn, &project.id, &added, actor).await?;
        let criteria_texts = merge_criteria(
            input.criteria.as_deref().unwrap_or_default(),
            applied
                .as_ref()
                .map(|a| a.criteria.as_slice())
                .unwrap_or_default(),
        )?;
        if let Some(actor) = opts.criteria_gate {
            let items: Vec<(String, bool)> =
                criteria_texts.iter().map(|t| (t.clone(), false)).collect();
            assert_criteria_gate(project.require_criteria, input.status, actor, &items)?;
        }

        let ts = now();
        let status = input.status.unwrap_or(Status::Todo);
        let extras = opts.extras;
        let root = match extras {
            Some(_) => si::root_paths_of(conn, &project.id).await?,
            None => Vec::new(),
        };
        let author = match extras {
            Some(_) => Some(si::author_of(conn, actor_id).await?),
            None => None,
        };
        let number = Self::next_task_number(conn, &project.id).await?;
        let created_at = extras
            .and_then(|e| e.created_at.clone())
            .unwrap_or_else(|| ts.clone());
        let completed_at = extras
            .and_then(|e| e.completed_at.clone())
            .filter(|_| status == Status::Done);
        let template = from_template.as_ref().map(|t| &t.template);
        let dod_check = if is_dod_status(status) && !project.definition_of_done.is_empty() {
            Some(to_json!(&dod_check_of(
                &project.definition_of_done,
                &[],
                &ts
            )?)?)
        } else {
            None
        };
        let priority = input
            .priority
            .or_else(|| template.and_then(|t| t.priority))
            .unwrap_or(DEFAULT_PRIORITY);
        let estimate = input.estimate.or_else(|| template.and_then(|t| t.estimate));
        let mut row = TasksRow {
            id: new_id(),
            project_id: project.id.clone(),
            title: input.title.clone(),
            // The task's own description wins (an empty string counts as given).
            description: input
                .description
                .clone()
                .or_else(|| applied.as_ref().and_then(|a| a.task_description.clone())),
            status: enum_str!(&status),
            assigned_agent_id: assignee
                .map(str::to_string)
                .or_else(|| extras.and_then(|e| e.agent_id.clone())),
            notes: extras
                .and_then(|e| e.notes.clone())
                .filter(|n| !n.is_empty()),
            position,
            created_at: created_at.clone(),
            updated_at: completed_at.clone().unwrap_or_else(|| created_at.clone()),
            summary: None,
            files: "[]".into(),
            commits: "[]".into(),
            dod_check,
            archived_at: None,
            external_ref: opts.external_ref.map(str::to_string),
            deleted_at: None,
            milestone_id: milestone_id.clone(),
            priority: enum_str!(&priority),
            prs: "[]".into(),
            estimate: match &estimate {
                Some(e) => Some(to_json!(e)?),
                None => None,
            },
            parent_id: input.parent_id.clone(),
            number: Some(number),
            due_date: input.due_date.clone(),
            sprint_id: sprint_id.clone(),
            gate_check: None,
            budget_usd: input.budget_usd,
            app_type_id: app_type_id.clone(),
            owner_action: input.owner_action.unwrap_or(false),
        };
        if let (Some(e), Some(a)) = (extras, &author) {
            Self::apply_imported_columns(&mut row, e, &root, a, &ts)?;
        }
        repo::insert(conn, &row).await?;
        for (label_id, _) in &labels {
            repo::insert_task_label(conn, &row.id, label_id, &ts).await?;
        }
        let mut fields_set = Map::new();
        let has_values = resolved_fields.as_ref().is_some_and(|r| !r.is_empty());
        if opts.cloned_from.is_some() || has_values {
            let conn = tx.conn();
            if let Some(from) = opts.cloned_from {
                copy_field_values(conn, from, &row.id, &ts).await?;
            } else if let Some(r) = &resolved_fields {
                let changes: Vec<FieldChange> = r
                    .iter()
                    .map(|v| FieldChange {
                        field: v.field.clone(),
                        from: None,
                        to: v.value.clone(),
                    })
                    .collect();
                apply_field_changes(conn, &row.id, &changes, &ts).await?;
            }
            let stored = stored_field_values(conn, &row.id, None).await?;
            let by_id: BTreeMap<String, FieldValue> = live_fields
                .iter()
                .filter_map(|f| {
                    let cols = stored.get(&f.id)?;
                    Some((f.id.clone(), decode_field_value(f.field_type, cols)?))
                })
                .collect();
            fields_set = named_field_values(&live_fields, Some(&by_id));
        }

        let mut steps: Vec<Step> = input.subtasks.iter().flatten().map(spec_of).collect();
        if let Some(a) = &applied {
            steps.extend(
                a.steps
                    .iter()
                    .map(|s| (s.title.clone(), s.estimate, s.model)),
            );
            steps.extend(a.verify_steps.iter().map(|t| (t.clone(), None, None)));
        }
        let mut criteria_items: Vec<(String, bool)> =
            criteria_texts.into_iter().map(|t| (t, false)).collect();
        if let Some(e) = extras {
            criteria_items.extend(e.criteria.iter().cloned());
        }

        let base = |kind: ActivityType, payload: Map<String, Value>| {
            let mut i = RecordActivityInput::new(project.id.clone(), kind, payload);
            i.task_id = Some(row.id.clone());
            i.agent_id = actor_id.map(str::to_string);
            i
        };
        let mut p = Map::new();
        p.insert("title".into(), json!(row.title));
        if let Some(k) = &project.key {
            p.insert("key".into(), json!(format_task_key(k, number as u64)));
        }
        p.insert("subtaskCount".into(), json!(steps.len()));
        if !criteria_items.is_empty() {
            p.insert("criteriaCount".into(), json!(criteria_items.len()));
        }
        let created_status = if completed_at.is_some() {
            "todo".to_string()
        } else {
            row.status.clone()
        };
        p.insert("status".into(), json!(created_status));
        p.insert("priority".into(), json!(row.priority));
        if let Some(e) = &estimate {
            p.insert("estimate".into(), json!(e));
        }
        if let Some(v) = &row.parent_id {
            p.insert("parentId".into(), json!(v));
        }
        if let Some(v) = &row.due_date {
            p.insert("dueDate".into(), json!(v));
        }
        if let Some(t) = template {
            p.insert("template".into(), json!(t.name));
        }
        if let Some(id) = &milestone_id {
            p.insert(
                "milestone".into(),
                json!(si::milestone_name(tx.conn(), id).await?),
            );
        }
        if let Some(id) = &sprint_id {
            p.insert(
                "sprint".into(),
                json!(si::sprint_name(tx.conn(), id).await?),
            );
        }
        if !labels.is_empty() {
            let names: Vec<&str> = labels.iter().map(|(_, n)| n.as_str()).collect();
            p.insert("labels".into(), json!(names));
        }
        if let Some(id) = &app_type_id {
            p.insert(
                "appType".into(),
                json!(si::app_type_name(tx.conn(), id).await?),
            );
        }
        if !fields_set.is_empty() {
            p.insert("fields".into(), Value::Object(fields_set));
        }
        if let Some(v) = opts.external_ref.filter(|v| !v.is_empty()) {
            p.insert("externalRef".into(), json!(v));
        }
        if let Some(v) = opts.cloned_from {
            p.insert("clonedFrom".into(), json!(v));
        }
        if let Some(s) = opts.schedule {
            p.insert("scheduleId".into(), json!(s.id));
            p.insert("schedule".into(), json!(s.name));
            p.insert("scheduleRun".into(), json!(s.run));
        }
        if let Some(e) = extras {
            let i = &e.imported;
            let mut m = Map::new();
            m.insert("source".into(), json!(i.source));
            for (k, v) in [
                ("originalCreatedAt", &i.original_created_at),
                ("originalCompletedAt", &i.original_completed_at),
                ("externalRef", &i.external_ref),
                ("assignee", &i.assignee),
            ] {
                if let Some(v) = v {
                    m.insert(k.into(), json!(v));
                }
            }
            p.insert("imported".into(), Value::Object(m));
        }
        let quiet = RecordActivityOptions {
            emit: opts.emit,
            is_new: None,
        };
        let mut created = base(ActivityType::TaskCreated, p);
        if extras.is_some_and(|e| e.created_at.is_some()) {
            created.created_at = Some(created_at.clone());
        }
        self.activity.record(tx, created, quiet).await?;
        if let Some(done_at) = &completed_at {
            let mut i = base(
                ActivityType::TaskStatusChanged,
                obj(json!({"from": "todo", "to": "done", "imported": true})),
            );
            i.created_at = Some(done_at.clone());
            self.activity.record(tx, i, quiet).await?;
        }

        let mut subtask_ids = Vec::new();
        for (i, (title, estimate, model)) in steps.iter().enumerate() {
            let x = extras
                .and_then(|e| e.subtasks.get(i))
                .and_then(Option::as_ref);
            let files = match x.filter(|x| !x.files.is_empty()) {
                Some(x) => {
                    let mut f = si::merge_files(&[], &x.files, &root);
                    f.truncate(LINK_LIMITS.files_per_entity);
                    to_json!(&f)?
                }
                None => "[]".into(),
            };
            let commits = match x.filter(|x| !x.commits.is_empty()) {
                Some(x) => {
                    let mut c = si::merge_commits(&[], &x.commits);
                    c.truncate(LINK_LIMITS.commits_per_entity);
                    to_json!(&c)?
                }
                None => "[]".into(),
            };
            let sub_status = x.and_then(|x| x.status).unwrap_or(SubtaskStatus::Todo);
            let sub = SubtasksRow {
                id: new_id(),
                task_id: row.id.clone(),
                title: title.clone(),
                status: enum_str!(&sub_status),
                notes: x.and_then(|x| x.notes.clone()).filter(|n| !n.is_empty()),
                position: i as i64 + 1,
                created_at: created_at.clone(),
                updated_at: created_at.clone(),
                files,
                commits,
                deleted_at: None,
                effort: None,
                estimate: match estimate {
                    Some(e) => Some(to_json!(e)?),
                    None => None,
                },
                model: model.as_ref().map(|m| enum_str!(m)),
            };
            repo::insert_subtask(tx.conn(), &sub).await?;
            let mut sp = Map::new();
            sp.insert("title".into(), json!(title));
            sp.insert("status".into(), json!(sub.status));
            if let Some(e) = estimate {
                sp.insert("estimate".into(), json!(e));
            }
            if let Some(m) = model {
                sp.insert("model".into(), json!(m));
            }
            let mut si_input = base(ActivityType::SubtaskCreated, sp);
            si_input.subtask_id = Some(sub.id.clone());
            if extras.is_some_and(|e| e.created_at.is_some()) {
                si_input.created_at = Some(created_at.clone());
            }
            let silent = RecordActivityOptions {
                emit: false,
                is_new: None,
            };
            self.activity.record(tx, si_input, silent).await?;
            subtask_ids.push(sub.id);
        }
        for (i, (text, done)) in criteria_items.iter().enumerate() {
            let c = TaskCriteriaRow {
                id: new_id(),
                task_id: row.id.clone(),
                text: text.clone(),
                done: *done,
                position: i as i64 + 1,
                created_at: ts.clone(),
                updated_at: ts.clone(),
            };
            repo::insert_criterion(tx.conn(), &c).await?;
        }
        if let (Some(e), Some(a)) = (extras, &author) {
            self.insert_imported_rows(tx, &row, &subtask_ids, e, a, &ts, actor_id, opts.emit)
                .await?;
        }
        Ok((row, subtask_ids))
    }

    /// Note entries, documents and the `task.archived` row of an imported task (`insertImportedRows`).
    #[allow(clippy::too_many_arguments)]
    async fn insert_imported_rows(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        subtask_ids: &[String],
        extras: &ImportExtras,
        author: &(
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
        ts: &str,
        actor_id: Option<&str>,
        emit: bool,
    ) -> Result<(), AwmError> {
        for e in &extras.note_entries {
            let (agent_id, agent_name, user_id, user_name) = match &e.author {
                Some(name) => (None, Some(name.clone()), None, None),
                None => author.clone(),
            };
            let row = NoteEntriesRow {
                id: new_id(),
                task_id: task.id.clone(),
                subtask_id: e.subtask_index.and_then(|i| subtask_ids.get(i).cloned()),
                body: e.body.clone(),
                agent_id,
                agent_name,
                created_at: ts.to_string(),
                user_id,
                user_name,
            };
            repo::insert_note_entry(tx.conn(), &row).await?;
        }
        for (name, content) in &extras.documents {
            let row = TaskDocumentsRow {
                id: new_id(),
                project_id: task.project_id.clone(),
                task_id: task.id.clone(),
                subtask_id: None,
                name: name.clone(),
                content: content.clone(),
                size: content.len() as i64,
                version: 1,
                agent_id: author.0.clone(),
                agent_name: author.1.clone(),
                created_at: ts.to_string(),
                updated_at: ts.to_string(),
                user_id: author.2.clone(),
                user_name: author.3.clone(),
            };
            repo::insert_document(tx.conn(), &row).await?;
        }
        if task.archived_at.is_some() {
            let mut i = RecordActivityInput::new(
                task.project_id.clone(),
                ActivityType::TaskArchived,
                obj(json!({"auto": false})),
            );
            i.task_id = Some(task.id.clone());
            i.agent_id = actor_id.map(str::to_string);
            self.activity
                .record(tx, i, RecordActivityOptions { emit, is_new: None })
                .await?;
        }
        Ok(())
    }

    /// The transaction body of `create`, for a caller that creates the task inside its own transaction (a schedule
    /// run). `input.task.parent_id` must already be a task id; the project and `agent_id` checks of `create` are the
    /// caller's. Returns the new task's id.
    pub(crate) async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: CreateTaskInput,
        actor: &Actor,
        opts: CreateOpts,
    ) -> Result<String, AwmError> {
        let actor_id = actor.agent_id.clone().or_else(|| input.agent_id.clone());
        let this = self;
        let project = si::project_in(tx.conn(), &input.project_id).await?;
        if !opts.skip_review_gate {
            assert_review_gate_in(
                tx.conn(),
                project.review_required,
                input.task.status,
                actor,
                None,
            )
            .await?;
        }
        if let Some(parent) = &input.task.parent_id {
            Self::assert_parent(tx.conn(), None, &project.id, parent).await?;
        }
        let require_fields =
            !(opts.schedule.is_some() || opts.external_ref.is_some() || opts.skip_required_fields);
        let position = Self::max_position(tx.conn(), &project.id).await? + 1;
        let (task, _) = this
            .insert_task(
                tx,
                &project,
                &input.task,
                input.agent_id.as_deref(),
                actor,
                actor_id.as_deref(),
                position,
                InsertOpts {
                    external_ref: opts.external_ref.as_deref(),
                    schedule: opts.schedule.as_ref(),
                    emit: true,
                    require_fields,
                    criteria_gate: Some(actor),
                    ..InsertOpts::default()
                },
            )
            .await?;
        let creator = Actor {
            agent_id: actor_id.clone(),
            ..Actor::default()
        };
        if let Some(refs) = input.task.blocked_by.as_ref().filter(|r| !r.is_empty()) {
            this.set_dependencies(tx, &task, refs, &creator, true, None)
                .await?;
        }
        let status: Status = parse_enum!(&task.status)?;
        if status == Status::InProgress {
            si::assert_ready(
                tx.conn(),
                &task.id,
                actor_id.as_deref(),
                Some(CREATE_NOT_READY_HINT),
            )
            .await?;
        }
        if let Some(a) = &input.agent_id {
            this.agents.restore_if_working(tx, a).await?; // CONTRACT "Agent cleanup"
        }
        Self::emit_task(tx, &task.project_id, &task.id, Some(status), None).await?;
        Self::emit_parent(tx, &task.project_id, task.parent_id.as_deref()).await?;
        Ok(task.id)
    }

    /// Creates one task (CONTRACT "Tasks"): `parentId` / `blockedBy` may be task keys; the review gate (unless
    /// `skip_review_gate`), the parent rules, the template, the criteria gate, `blockedBy` and the readiness gate of
    /// an agent creating it as in_progress. Emits `task.changed` for it (and its parent) plus `activity.added`.
    pub async fn create(
        &self,
        raw: CreateTaskInput,
        actor: &Actor,
        opts: CreateOpts,
    ) -> Result<TaskDetail, AwmError> {
        let mut input = raw;
        if let Some(p) = input.task.parent_id.clone() {
            input.task.parent_id = Some(self.resolve_ref(&p).await?);
        }
        let actor_id = actor.agent_id.clone().or_else(|| input.agent_id.clone());
        // STAND-IN (agents: `assert_agent_active_in`): checked before the transaction, after the project as in Node.
        self.projects.must_get(&input.project_id).await?;
        if let Some(a) = &input.agent_id {
            self.agents.assert_agent_active(a).await?;
        }
        let (this, actor_c) = (self.clone(), actor.clone());
        let id = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, input, &actor_c, opts).await }))
            .await?;
        if let Some(a) = &actor_id {
            self.agents.touch(a).await?;
        }
        self.must_get(&id, Default::default()).await
    }

    /// Creates `input.tasks` in ONE transaction (all or nothing; CONTRACT "Bulk create") at consecutive positions, in
    /// input order, each like `create`. `blockedBy` / `parentId` entries are batch `key`s (earlier or later items),
    /// task ids or task keys, set once every task exists. Records the same activity rows as `create` but emits one
    /// `task.changed {projectId}` + one `activity.added {projectId}`. `internal` (the importer): `skip_review_gate`,
    /// `extras` and a cap of IMPORT_MAX_TASKS instead of MAX_BULK_TASKS.
    pub async fn create_many(
        &self,
        input: CreateTasksInput,
        actor: &Actor,
        internal: Option<CreateManyInternal>,
    ) -> Result<CreateTasksResult, AwmError> {
        let actor_id = actor.agent_id.clone().or_else(|| input.agent_id.clone());
        let cap = if internal.is_some() {
            IMPORT_MAX_TASKS
        } else {
            MAX_BULK_TASKS
        };
        if input.tasks.len() > cap {
            return Err(AwmError::InvalidInput(format!(
                "Too many tasks (max {cap})"
            )));
        }
        let mut seen = HashSet::new();
        if !input
            .tasks
            .iter()
            .filter_map(|t| t.key.as_ref())
            .all(|k| seen.insert(k))
        {
            return Err(AwmError::Conflict(
                "Task keys must be unique within the batch".into(),
            ));
        }
        // STAND-IN (agents: `assert_agent_active_in`): checked before the transaction, after the project.
        self.projects.must_get(&input.project_id).await?;
        if let Some(a) = &input.agent_id {
            self.agents.assert_agent_active(a).await?;
        }
        let (this, actor_c) = (self.clone(), actor.clone());
        let created = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.create_many_in(tx, input, &actor_c, internal).await })
            })
            .await?;
        if let Some(a) = &actor_id {
            self.agents.touch(a).await?;
        }
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut tasks = Vec::new();
        for (key, task, subtask_ids) in created {
            let fresh = match repo::get(&mut conn, &task.id).await? {
                Some(r) => Some(si::task_with_counts(&mut conn, &r).await?),
                None => None,
            };
            tasks.push(CreatedTaskRef {
                key,
                id: task.id.clone(),
                task_key: Some(fresh.as_ref().and_then(|t| t.key.clone())),
                title: task.title.clone(),
                status: match &fresh {
                    Some(t) => t.status,
                    None => parse_enum!(&task.status)?,
                },
                position: fresh.as_ref().map_or(task.position, |t| t.position),
                blocked_by: fresh
                    .as_ref()
                    .map(|t| t.blocked_by.clone())
                    .unwrap_or_default(),
                is_ready: fresh.as_ref().is_none_or(|t| t.is_ready),
                subtask_ids,
            });
        }
        Ok(CreateTasksResult {
            tasks,
            model_warning: None,
        })
    }

    /// The body of `create_many` inside the caller's transaction (the importer's write phase runs it next to its
    /// own writes). The cap / key checks, the project check and the agent heartbeat stay with `create_many`.
    pub async fn create_many_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: CreateTasksInput,
        actor: &Actor,
        internal: Option<CreateManyInternal>,
    ) -> Result<Vec<(Option<String>, TasksRow, Vec<String>)>, AwmError> {
        let this = self;
        let actor = actor.clone();
        let actor_id = actor.agent_id.clone().or_else(|| input.agent_id.clone());
        let project = si::project_in(tx.conn(), &input.project_id).await?;
        if !internal.as_ref().is_some_and(|i| i.skip_review_gate) {
            for item in &input.tasks {
                assert_review_gate_in(
                    tx.conn(),
                    project.review_required,
                    item.task.status,
                    &actor,
                    None,
                )
                .await?;
            }
        }
        let mut position = Self::max_position(tx.conn(), &project.id).await?;
        let mut key_to_id: HashMap<String, String> = HashMap::new();
        let mut rows: Vec<(Option<String>, TasksRow, Vec<String>)> = Vec::new();
        for (i, item) in input.tasks.iter().enumerate() {
            let mut fields = item.task.clone();
            fields.blocked_by = None;
            fields.parent_id = None;
            position += 1;
            let prefix = format!("tasks[{i}] \"{}\": ", item.task.title);
            let opts = match &internal {
                Some(int) => InsertOpts {
                    emit: false,
                    extras: int.extras.get(i).and_then(Option::as_ref),
                    criteria_gate: (!int.skip_review_gate).then_some(&actor),
                    ..InsertOpts::default()
                },
                None => InsertOpts {
                    emit: false,
                    require_fields: true,
                    required_prefix: &prefix,
                    criteria_gate: Some(&actor),
                    ..InsertOpts::default()
                },
            };
            let (task, subtask_ids) = this
                .insert_task(
                    tx,
                    &project,
                    &fields,
                    input.agent_id.as_deref(),
                    &actor,
                    actor_id.as_deref(),
                    position,
                    opts,
                )
                .await?;
            if let Some(k) = &item.key {
                key_to_id.insert(k.clone(), task.id.clone());
            }
            rows.push((item.key.clone(), task, subtask_ids));
        }
        let creator = Actor {
            agent_id: actor_id.clone(),
            ..Actor::default()
        };
        let mut edges = if input
            .tasks
            .iter()
            .any(|t| t.task.blocked_by.as_ref().is_some_and(|b| !b.is_empty()))
        {
            Some(Self::project_edges(tx.conn(), &project.id).await?)
        } else {
            None
        };
        for (i, (_, task, _)) in rows.iter().enumerate() {
            let Some(refs) = input.tasks[i]
                .task
                .blocked_by
                .as_ref()
                .filter(|r| !r.is_empty())
            else {
                continue;
            };
            let ids: Vec<String> = refs
                .iter()
                .map(|r| key_to_id.get(r).cloned().unwrap_or_else(|| r.clone()))
                .collect();
            this.set_dependencies(tx, task, &ids, &creator, false, edges.as_mut())
                .await?;
        }
        for (i, (_, task, _)) in rows.iter_mut().enumerate() {
            let Some(r) = &input.tasks[i].task.parent_id else {
                continue;
            };
            let parent = match key_to_id.get(r) {
                Some(id) => id.clone(),
                None => Self::resolve_ref_on(tx.conn(), r).await?,
            };
            Self::assert_parent(tx.conn(), Some(&task.id), &project.id, &parent).await?;
            repo::set_parent(tx.conn(), &task.id, &parent).await?;
            task.parent_id = Some(parent);
        }
        for (_, task, _) in &rows {
            if task.status == "in_progress" {
                si::assert_ready(
                    tx.conn(),
                    &task.id,
                    actor_id.as_deref(),
                    Some(CREATE_NOT_READY_HINT),
                )
                .await?;
            }
        }
        if let Some(a) = &input.agent_id {
            this.agents.restore_if_working(tx, a).await?; // CONTRACT "Agent cleanup"
        }
        tx.emit(ServerEvent::new(
            ServerEventType::TaskChanged,
            project.id.clone(),
        ));
        tx.emit(ServerEvent::new(
            ServerEventType::ActivityAdded,
            project.id.clone(),
        ));
        Ok(rows)
    }
}
