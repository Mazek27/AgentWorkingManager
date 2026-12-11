//! Port of `packages/server/src/services/project-import.ts`: task import (CONTRACT "Export and import", plan 3.2 /
//! 3.3) of AWM JSON, CSV and Trello files into an existing project.
//!
//! Phase 1 (pure): the source parser (`awm_json`, `csv_import`, `trello`) turns the file into an
//! [`draft::ImportDraft`], then `plan::prepare` applies the rules every source shares (caps, truncation, duplicate
//! titles, refs, labels / milestones to create) and collects row errors. Phase 2 (only without errors): ONE
//! `ctx.mutate` (`write`) creates the missing labels, milestones, ... and the tasks (internal `extras`, review gate
//! skipped) and records `project.imported`. A dry run runs the same phase 2 and rolls it back (an error thrown out
//! of `ctx.mutate`, which also drops the queued events), so the preview equals the result, service rules included.
//!
//! SQL lives in `awm_db::repo::project_import`; the importer's STAND-INs for service methods that are private or
//! not ported (and what to delete when they are) are listed in `write.rs`.

pub mod awm_json;
pub mod csv_import;
pub mod draft;
mod plan;
pub mod presets;
pub mod remote;
pub mod trello;
pub mod value_maps;
mod write;

#[cfg(test)]
mod tests;

pub use plan::{IMPORT_LIMITS, ImportLimits, imported_comment_body};
pub use remote::{
    REMOTE_IMPORT_TIMEOUT_MS, RemoteFetch, RemoteImportConfig, RemoteResponse, Resolve,
};

use super::activity::ActivityService;
use super::agents::AgentsService;
use super::comments::CommentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::fields::FieldsService;
use super::projects::ProjectsService;
use super::tasks::TasksService;
use crate::errors::AwmError;
use awm_shared::model_a::{LabelColor, Status};
use awm_shared::model_d::{
    ImportColumn, ImportCounts, ImportDetected, ImportIssue, ImportNewLabel, ImportOptions,
    ImportRequest, ImportResult, ImportSample, ImportSource, ImportStatusValue, RemoteImportInfo,
    RemoteImportRequest, RemoteImportResult,
};
use draft::ImportDraft;
use plan::{Plan, prepare};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use write::Writer;

/// Max warnings / errors listed in a result (`warningCount` / `errorCount` are the totals).
pub const IMPORT_ISSUES_LISTED: usize = 100;
/// Tasks listed in `sample`.
pub const IMPORT_SAMPLE_SIZE: usize = 20;
/// Task ids listed in `created.taskIds`.
pub const IMPORT_CREATED_IDS: usize = 200;

/// The preview extras a parser adds to the result (CSV columns, status values, the detected preset).
#[derive(Debug, Clone, Default)]
struct Extras {
    detected: Option<ImportDetected>,
    columns: Option<Vec<ImportColumn>>,
    status_values: Option<Vec<ImportStatusValue>>,
}

#[derive(Clone)]
pub struct ProjectImportService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    comments: Arc<CommentsService>,
    fields: Arc<FieldsService>,
    projects: Arc<ProjectsService>,
    tasks: Arc<TasksService>,
    remote: Arc<RemoteImportConfig>,
}

impl Service for ProjectImportService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            comments: svc.get::<CommentsService>(),
            fields: svc.get::<FieldsService>(),
            projects: svc.get::<ProjectsService>(),
            tasks: svc.get::<TasksService>(),
            remote: svc.config::<RemoteImportConfig>(),
        }
    }
}

fn plural(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// An `ImportOptions` with nothing set.
pub fn no_options() -> ImportOptions {
    serde_json::from_value(serde_json::json!({})).expect("empty options")
}

/// Phase 1a: the source's parser. Preview extras (CSV columns, status values) go into the result as they are.
fn parse(req: &ImportRequest) -> Result<(ImportDraft, Extras), AwmError> {
    let options = req.options.clone().unwrap_or_else(no_options);
    match req.source {
        ImportSource::AwmJson => Ok((
            awm_json::parse_awm_json(&req.content, &options)?,
            Extras::default(),
        )),
        ImportSource::Csv => {
            let c = csv_import::parse_csv_import(&req.content, &options)?;
            Ok((
                c.draft,
                Extras {
                    detected: Some(c.detected),
                    columns: Some(c.columns),
                    status_values: Some(c.status_values),
                },
            ))
        }
        ImportSource::Trello => {
            let t = trello::parse_trello(&req.content, &options)?;
            Ok((
                t.draft,
                Extras {
                    status_values: Some(t.status_values),
                    ..Extras::default()
                },
            ))
        }
    }
}

fn result_of(
    req: &ImportRequest,
    draft: &ImportDraft,
    plan: &Plan,
    extras: &Extras,
    errors: &[ImportIssue],
    labels_new: Vec<ImportNewLabel>,
) -> ImportResult {
    let mut by_status: BTreeMap<String, i64> = BTreeMap::new();
    for p in &plan.tasks {
        let name = serde_json::to_value(p.task.status)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        *by_status.entry(name).or_insert(0) += 1;
    }
    ImportResult {
        source: req.source,
        dry_run: req.dry_run,
        ok: errors.is_empty(),
        detected: extras.detected.clone(),
        columns: extras.columns.clone(),
        status_values: extras.status_values.clone(),
        counts: ImportCounts {
            rows: draft.rows as i64,
            tasks: plan.tasks.len() as i64,
            subtasks: plan
                .tasks
                .iter()
                .map(|p| p.task.subtasks.len() as i64)
                .sum(),
            by_status,
            labels_new,
            labels_existing: plan.labels_existing as i64,
            milestones_new: plan.milestones_new.iter().map(|m| m.name.clone()).collect(),
            milestones_existing: plan.milestones_existing as i64,
            blocked_by_edges: plan
                .tasks
                .iter()
                .map(|p| p.blocked_by_keys.len() as i64)
                .sum(),
            parent_links: Some(plan.tasks.iter().filter(|p| p.parent_key.is_some()).count() as i64),
            relation_edges: Some(plan.relations.len() as i64),
            fields_new: (!plan.fields_new.is_empty()).then(|| {
                plan.fields_new
                    .iter()
                    .map(|f| f.input.name.clone())
                    .collect()
            }),
            sprints_new: (!plan.sprints_new.is_empty())
                .then(|| plan.sprints_new.iter().map(|s| s.name.clone()).collect()),
            duplicate_titles: plan.duplicate_titles as i64,
            skipped: plan.skipped as i64,
            assignees_mapped: (plan.assignees_mapped > 0).then_some(plan.assignees_mapped as i64),
        },
        sample: plan
            .tasks
            .iter()
            .take(IMPORT_SAMPLE_SIZE)
            .map(|p| ImportSample {
                title: p.task.title.clone(),
                status: p.task.status,
                priority: p.task.priority,
                labels: p.task.labels.clone(),
                milestone: p.task.milestone.clone(),
                subtasks: p.task.subtasks.len() as i64,
            })
            .collect(),
        warnings: plan
            .warnings
            .iter()
            .take(IMPORT_ISSUES_LISTED)
            .cloned()
            .collect(),
        warning_count: plan.warnings.len() as i64,
        errors: errors.iter().take(IMPORT_ISSUES_LISTED).cloned().collect(),
        error_count: errors.len() as i64,
        created: None,
    }
}

impl ProjectImportService {
    /// Imports `req.content` into the project (CONTRACT "Export and import"). NotFound for an unknown project;
    /// InvalidInput for an unreadable file, more than `IMPORT_MAX_TASKS` tasks, or (`dry_run: false`) row errors
    /// (`Import has N errors (first: ...)`, nothing written). A service rule broken while writing (label cap, cycle,
    /// readiness) is a Conflict on a real run and an error of the result (`ok: false`) on a dry run. A dry run
    /// writes nothing and emits nothing; its result equals the real run's except `dry_run` and `created`.
    pub async fn run(
        &self,
        project_id: &str,
        req: &ImportRequest,
        actor: &Actor,
    ) -> Result<ImportResult, AwmError> {
        let project = self.projects.must_get(project_id).await?;
        let (draft, extras) = parse(req)?;
        let plan = prepare(
            &self.ctx,
            &self.agents,
            &project.id,
            project.review_required,
            &draft,
            req,
        )
        .await?;
        let predicted: Vec<ImportNewLabel> = plan
            .labels_new
            .iter()
            .map(|l| ImportNewLabel {
                name: l.name.clone(),
                color: l.color,
            })
            .collect();
        if !plan.errors.is_empty() {
            if !req.dry_run {
                let first = &plan.errors[0];
                return Err(AwmError::InvalidInput(format!(
                    "Import has {} (first: {}{})",
                    plural(plan.errors.len(), "error"),
                    first.row.map(|r| format!("row {r}: ")).unwrap_or_default(),
                    first.message
                )));
            }
            return Ok(result_of(
                req,
                &draft,
                &plan,
                &extras,
                &plan.errors,
                predicted,
            ));
        }

        // A dry run rolls the transaction back by failing it; the result travels in this slot.
        let slot: Arc<Mutex<Option<ImportResult>>> = Arc::default();
        let (this, pid, actor_c, req_c) =
            (self.clone(), project.id.clone(), actor.clone(), req.clone());
        let (draft_c, plan_c, extras_c, slot_c) =
            (draft.clone(), plan.clone(), extras.clone(), slot.clone());
        let out = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let w = Writer {
                        activity: &this.activity,
                        agents: &this.agents,
                        comments: &this.comments,
                        fields: &this.fields,
                        tasks: &this.tasks,
                    };
                    let written = w.write(tx, &pid, &req_c, &plan_c, &actor_c).await?;
                    let labels = written
                        .labels_new
                        .iter()
                        .map(|(name, color): &(String, LabelColor)| ImportNewLabel {
                            name: name.clone(),
                            color: *color,
                        })
                        .collect();
                    let result = result_of(&req_c, &draft_c, &plan_c, &extras_c, &[], labels);
                    if req_c.dry_run {
                        *slot_c.lock().unwrap_or_else(|p| p.into_inner()) = Some(result);
                        return Err(AwmError::Internal("dry run".into()));
                    }
                    Ok(ImportResult {
                        created: Some(written.created),
                        ..result
                    })
                })
            })
            .await;
        match out {
            Ok(r) => Ok(r),
            Err(e) => {
                if let Some(r) = slot.lock().unwrap_or_else(|p| p.into_inner()).take() {
                    return Ok(r);
                }
                if req.dry_run
                    && matches!(
                        e,
                        AwmError::Conflict(_) | AwmError::NotFound(_) | AwmError::InvalidInput(_)
                    )
                {
                    let issue = ImportIssue {
                        row: None,
                        message: e.to_string(),
                    };
                    return Ok(result_of(req, &draft, &plan, &extras, &[issue], predicted));
                }
                Err(e)
            }
        }
    }

    /// Remote import (CONTRACT "Export and import" -> "Remote import"): resolves the remote project by id or name
    /// (`GET <url>/api/projects`), pulls its export (`GET .../export/tasks?format=json`) and runs `run` with it as
    /// `awm-json`. Errors: 404 unknown local project; 400 a bad / blocked URL, an unknown or ambiguous remote
    /// project, an export over the cap; 502 the remote is unreachable, rejects the token, redirects or does not
    /// answer like an AWM. The token is only ever sent to the remote (never stored, logged or returned).
    pub async fn run_remote(
        &self,
        project_id: &str,
        req: &RemoteImportRequest,
        actor: &Actor,
    ) -> Result<RemoteImportResult, AwmError> {
        use remote::{
            encode_uri_component, exported_at_of, parse_remote_projects, pick_remote_project,
            remote_base, remote_file_name, remote_get,
        };
        self.projects.must_get(project_id).await?;
        let base = remote_base(&req.url, self.remote.resolve.as_ref()).await?;
        let token = req.token.as_deref();
        let list = remote_get(&self.remote, &base, token, "/api/projects").await?;
        let project = pick_remote_project(&parse_remote_projects(&list, &base)?, &req.project)?;
        let scope = match req.scope.unwrap_or_default() {
            awm_shared::model_d::ExportScope::All => "all",
            awm_shared::model_d::ExportScope::Open => "open",
            awm_shared::model_d::ExportScope::Done => "done",
        };
        let path = format!(
            "/api/projects/{}/export/tasks?format=json&scope={scope}&includeArchived={}&documents={}",
            encode_uri_component(&project.id),
            req.include_archived.unwrap_or(true),
            req.documents.unwrap_or(true)
        );
        let content = remote_get(&self.remote, &base, token, &path).await?;
        let mut options = req.options.clone().unwrap_or_else(no_options);
        options.file_name = Some(remote_file_name(&project, &base));
        let exported_at = exported_at_of(&content);
        let result = self
            .run(
                project_id,
                &ImportRequest {
                    source: ImportSource::AwmJson,
                    content,
                    dry_run: req.dry_run,
                    options: Some(options),
                },
                actor,
            )
            .await?;
        Ok(RemoteImportResult {
            result,
            remote: RemoteImportInfo {
                url: base,
                project,
                exported_at,
            },
        })
    }
}

/// A task status as the wire name (`in_progress`).
pub fn status_name(s: Status) -> String {
    serde_json::to_value(s)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}
