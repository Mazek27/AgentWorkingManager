//! Named per-project subtask templates (`services/templates.ts`, CONTRACT "Task templates"). Names are unique per
//! project, case-insensitively (stored as first written). Every mutation records `template.*` activity (taskId null)
//! and emits `template.changed` after commit; tasks created from a template are never touched (snapshot). Template
//! labels are stored as label ids (a rename never breaks a template) and exposed as names; ids of labels deleted
//! since are left out. SQL lives in `awm_db::repo::templates`.
//!
//! Reads come in two forms: the pool form (`get`, `list`, ..) and the `*_in` form taking the caller's connection
//! (`tx.conn()`), for another service's transaction (schedules, tasks). Writes have `*_in(tx, ..)` forms too (no touch).
//!
//! STAND-INs: `labels.resolveNames` and `appTypes.mustGetByName` read through `awm_db::repo::templates` until those
//! services are ported.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::labels::assert_no_marker_label;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Conn;
use awm_db::repo::templates as repo;
use awm_db::rows::TaskTemplatesRow;
use awm_db::{Tx, repo::projects as projects_repo};
use awm_shared::model_a::{ActivityType, CRITERION_TEXT_MAX};
use awm_shared::model_b::{
    CreateTemplateInput, SetTemplateInput, TaskTemplate, TemplateParam, TemplateStep,
    UpdateTemplateInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// Max length of a subtask title (`SubtaskTitle`).
const SUBTASK_TITLE_MAX: usize = 300;
/// Prefix of the subtasks made from a template's verification checklist.
pub const VERIFY_PREFIX: &str = "Verify: ";

#[derive(Clone)]
pub struct TemplatesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for TemplatesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

/// `forTask`: the template, its label ids that still exist and its app type id (null = none).
#[derive(Debug, Clone)]
pub struct TemplateForTask {
    pub template: TaskTemplate,
    pub label_ids: Vec<String>,
    pub app_type_id: Option<String>,
}

/// What `apply_template_params` produces: the template's texts with every known `{{name}}` substituted.
#[derive(Debug, Clone, PartialEq)]
pub struct AppliedTemplate {
    pub steps: Vec<TemplateStep>,
    pub task_description: Option<String>,
    pub criteria: Vec<String>,
    /// Subtask titles `Verify: <text>` for the verification checklist, in order.
    pub verify_steps: Vec<String>,
}

// --- apply_template_params (pure)

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}

/// `\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}` at `i`: the name and the index after the closing braces.
fn placeholder_at(b: &[char], i: usize) -> Option<(String, usize)> {
    if b.get(i) != Some(&'{') || b.get(i + 1) != Some(&'{') {
        return None;
    }
    let mut j = i + 2;
    while b.get(j).is_some_and(|c| c.is_whitespace()) {
        j += 1;
    }
    let start = j;
    if !b
        .get(j)
        .is_some_and(|c| c.is_ascii_alphabetic() || *c == '_')
    {
        return None;
    }
    while b
        .get(j)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
    {
        j += 1;
    }
    let name: String = b[start..j].iter().collect();
    while b.get(j).is_some_and(|c| c.is_whitespace()) {
        j += 1;
    }
    (b.get(j) == Some(&'}') && b.get(j + 1) == Some(&'}')).then_some((name, j + 2))
}

/// Replaces `{{name}}` / `{{ name }}` with its value; placeholders naming no resolved parameter stay as written.
fn substitute(text: &str, values: &BTreeMap<String, String>) -> String {
    if values.is_empty() {
        return text.to_string();
    }
    let b: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        match placeholder_at(&b, i) {
            Some((name, end)) => {
                match values.get(&name) {
                    Some(v) => out.push_str(v),
                    None => out.extend(&b[i..end]),
                }
                i = end;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    out
}

/// One line per parameter: `version (required) - Release version`, `branch (default "main")`.
fn describe_params(params: &[TemplateParam]) -> String {
    if params.is_empty() {
        return "none".into();
    }
    params
        .iter()
        .map(|p| {
            let flag = if p.required {
                " (required)".to_string()
            } else {
                p.default.as_ref().map_or_else(String::new, |d| {
                    format!(" (default {})", Value::String(d.clone()))
                })
            };
            let desc = p
                .description
                .as_deref()
                .filter(|d| !d.is_empty())
                .map_or_else(String::new, |d| format!(" - {d}"));
            format!("{}{flag}{desc}", p.name)
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Resolves the template's parameter values (`values[name]`, else the param's default; a value that is empty after
/// trim counts as missing; non-string values count as missing) and substitutes `{{name}}` / `{{ name }}` in the step
/// titles, task description, criteria and verification texts. Placeholders naming no parameter stay as written; keys
/// of `values` that name no parameter are ignored. A required parameter without value or default -> InvalidInput
/// listing the template's parameters. A substituted step title (or `Verify: <text>`) over 300 chars or criterion over
/// 500 -> InvalidInput. Pure (no DB).
pub fn apply_template_params(
    template: &TaskTemplate,
    values: Option<&BTreeMap<String, Value>>,
) -> Result<AppliedTemplate, AwmError> {
    let mut resolved = BTreeMap::new();
    let mut missing = Vec::new();
    for p in &template.params {
        let given = values
            .and_then(|v| v.get(&p.name))
            .and_then(Value::as_str)
            .filter(|g| !js_trim(g).is_empty());
        match given.map(str::to_string).or_else(|| p.default.clone()) {
            Some(v) => {
                resolved.insert(p.name.clone(), v);
            }
            None if p.required => missing.push(p.name.clone()),
            None => {}
        }
    }
    if !missing.is_empty() {
        return Err(AwmError::InvalidInput(format!(
            "Template \"{}\" is missing required parameter(s): {}. Parameters: {}",
            template.name,
            missing.join(", "),
            describe_params(&template.params)
        )));
    }
    let too_long = |what: &str, text: &str, max: usize| {
        let head: Vec<u16> = text.encode_utf16().take(80).collect();
        AwmError::InvalidInput(format!(
            "Template \"{}\": {what} is {} chars after parameter substitution (max {max}): {}...",
            template.name,
            utf16_len(text),
            String::from_utf16_lossy(&head)
        ))
    };
    let mut steps = Vec::new();
    for s in &template.steps {
        let title = substitute(&s.title, &resolved);
        if utf16_len(&title) > SUBTASK_TITLE_MAX {
            return Err(too_long("a step title", &title, SUBTASK_TITLE_MAX));
        }
        steps.push(TemplateStep { title, ..s.clone() });
    }
    let mut criteria = Vec::new();
    for c in &template.criteria {
        let text = substitute(c, &resolved);
        if utf16_len(&text) > CRITERION_TEXT_MAX {
            return Err(too_long(
                "an acceptance criterion",
                &text,
                CRITERION_TEXT_MAX,
            ));
        }
        criteria.push(text);
    }
    let mut verify_steps = Vec::new();
    for v in &template.verification {
        let title = format!("{VERIFY_PREFIX}{}", substitute(v, &resolved));
        if utf16_len(&title) > SUBTASK_TITLE_MAX {
            return Err(too_long("a verification step", &title, SUBTASK_TITLE_MAX));
        }
        verify_steps.push(title);
    }
    Ok(AppliedTemplate {
        steps,
        task_description: template
            .task_description
            .as_deref()
            .map(|d| substitute(d, &resolved)),
        criteria,
        verify_steps,
    })
}

// --- helpers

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
        return AwmError::Conflict(format!("Template name already exists: {name}"));
    }
    e.into()
}

fn bad(what: &str, e: impl std::fmt::Display) -> AwmError {
    AwmError::Internal(format!("bad stored template {what}: {e}"))
}

macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_string($v).map_err(|e| AwmError::Internal(e.to_string()))
    };
}

/// Parses a JSON array column; anything else (defensive, as `Array.isArray`) is empty.
macro_rules! array_of {
    ($t:ty, $s:expr) => {
        serde_json::from_str::<Vec<$t>>(&$s).unwrap_or_default()
    };
}

/// The steps of a row: `steps` is the only step storage since migration 0070 (a bare string is a legacy title).
fn row_steps(row: &TaskTemplatesRow) -> Vec<TemplateStep> {
    array_of!(Value, row.steps)
        .into_iter()
        .filter_map(|v| match v {
            Value::String(title) => Some(TemplateStep {
                title,
                estimate: None,
                model: None,
            }),
            v => serde_json::from_value(v).ok(),
        })
        .collect()
}

/// `localeCompare(.., {sensitivity: 'base'}) || plain`, approximated by a case-insensitive comparison (no accent folding).
fn label_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| a.cmp(b))
}

/// The row's label ids that still exist.
fn live_label_ids(row: &TaskTemplatesRow, names: &HashMap<String, String>) -> Vec<String> {
    array_of!(String, row.label_ids)
        .into_iter()
        .filter(|id| names.contains_key(id))
        .collect()
}

fn same_set(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|x| b.contains(x))
}

async fn label_names_by_id(
    conn: &mut Conn,
    project_id: &str,
) -> Result<HashMap<String, String>, AwmError> {
    Ok(repo::label_names_by_id(conn, project_id)
        .await?
        .into_iter()
        .collect())
}

/// STAND-IN (labels, `resolveNames`): label ids for names, deduplicated, in input order; unknown name -> NotFound
/// listing the available ones.
async fn label_ids_for(
    conn: &mut Conn,
    project_id: &str,
    names: &[String],
) -> Result<Vec<String>, AwmError> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        let Some(l) = repo::label_by_name(conn, project_id, name).await? else {
            return Err(not_found_listing(
                "Label",
                name,
                &repo::label_names(conn, project_id).await?,
            ));
        };
        if !out.contains(&l.id) {
            out.push(l.id);
        }
    }
    Ok(out)
}

/// STAND-IN (app types, `mustGetByName`): the app type id for a name; NotFound listing the available names.
async fn app_type_id_for(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> Result<String, AwmError> {
    match repo::app_type_by_name(conn, project_id, name).await? {
        Some(t) => Ok(t.id),
        None => Err(not_found_listing(
            "App type",
            name,
            &repo::app_type_names(conn, project_id).await?,
        )),
    }
}

async fn to_template(
    conn: &mut Conn,
    row: &TaskTemplatesRow,
    names: &HashMap<String, String>,
) -> Result<TaskTemplate, AwmError> {
    let steps = row_steps(row);
    let mut labels: Vec<String> = live_label_ids(row, names)
        .iter()
        .map(|id| names[id].clone())
        .collect();
    labels.sort_by(|a, b| label_cmp(a, b));
    let app_type = match &row.app_type_id {
        Some(id) => repo::app_type_name(conn, id).await?,
        None => None,
    };
    Ok(TaskTemplate {
        id: row.id.clone(),
        project_id: row.project_id.clone(),
        name: row.name.clone(),
        description: row.description.clone(),
        subtasks: steps.iter().map(|s| s.title.clone()).collect(),
        steps,
        labels,
        task_description: row.task_description.clone(),
        criteria: array_of!(String, row.criteria),
        params: array_of!(TemplateParam, row.params),
        verification: array_of!(String, row.verification),
        priority: match row.priority.as_deref() {
            Some(p) => Some(
                serde_json::from_value(Value::String(p.to_string()))
                    .map_err(|e| bad("priority", e))?,
            ),
            None => None,
        },
        estimate: match row.estimate.as_deref() {
            Some(e) => Some(serde_json::from_str(e).map_err(|e| bad("estimate", e))?),
            None => None,
        },
        app_type,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
    })
}

async fn row_to_template(
    conn: &mut Conn,
    row: &TaskTemplatesRow,
) -> Result<TaskTemplate, AwmError> {
    let names = label_names_by_id(conn, &row.project_id).await?;
    to_template(conn, row, &names).await
}

fn priority_text(p: &awm_shared::model_a::Priority) -> Result<String, AwmError> {
    match serde_json::to_value(p).map_err(|e| AwmError::Internal(e.to_string()))? {
        Value::String(s) => Ok(s),
        _ => Err(AwmError::Internal("priority is not a string".into())),
    }
}

fn changed_event(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(
        ServerEventType::TemplateChanged,
        project_id,
    ));
}

async fn must_get_row(conn: &mut Conn, id: &str) -> Result<TaskTemplatesRow, AwmError> {
    repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Template", id, None))
}

/// The template row by name; NotFound whose message lists the available names, so an agent can self-correct.
async fn must_get_row_by_name(
    conn: &mut Conn,
    project_id: &str,
    name: &str,
) -> Result<TaskTemplatesRow, AwmError> {
    if let Some(t) = repo::get_by_name(conn, project_id, js_trim(name)).await? {
        return Ok(t);
    }
    let names: Vec<String> = repo::list(conn, project_id)
        .await?
        .into_iter()
        .map(|t| t.name)
        .collect();
    Err(not_found_listing("Template", name, &names))
}

async fn must_have_project(conn: &mut Conn, project_id: &str) -> Result<(), AwmError> {
    if projects_repo::get(conn, project_id).await?.is_none() {
        return Err(AwmError::not_found("Project", project_id, None));
    }
    Ok(())
}

impl TemplatesService {
    // --- reads (connection forms)

    /// Templates of the project ordered by name; NotFound for an unknown project.
    pub async fn list_in(conn: &mut Conn, project_id: &str) -> Result<Vec<TaskTemplate>, AwmError> {
        must_have_project(conn, project_id).await?;
        let names = label_names_by_id(conn, project_id).await?;
        let mut out = Vec::new();
        for row in repo::list(conn, project_id).await? {
            out.push(to_template(conn, &row, &names).await?);
        }
        Ok(out)
    }

    pub async fn get_in(conn: &mut Conn, id: &str) -> Result<Option<TaskTemplate>, AwmError> {
        match repo::get(conn, id).await? {
            Some(row) => Ok(Some(row_to_template(conn, &row).await?)),
            None => Ok(None),
        }
    }

    pub async fn must_get_in(conn: &mut Conn, id: &str) -> Result<TaskTemplate, AwmError> {
        let row = must_get_row(conn, id).await?;
        row_to_template(conn, &row).await
    }

    /// Case-insensitive.
    pub async fn get_by_name_in(
        conn: &mut Conn,
        project_id: &str,
        name: &str,
    ) -> Result<Option<TaskTemplate>, AwmError> {
        match repo::get_by_name(conn, project_id, js_trim(name)).await? {
            Some(row) => Ok(Some(row_to_template(conn, &row).await?)),
            None => Ok(None),
        }
    }

    /// NotFound whose message lists the available names (`Template not found: x (available: a, b)`).
    pub async fn must_get_by_name_in(
        conn: &mut Conn,
        project_id: &str,
        name: &str,
    ) -> Result<TaskTemplate, AwmError> {
        let row = must_get_row_by_name(conn, project_id, name).await?;
        row_to_template(conn, &row).await
    }

    /// For create-from-template: the template (NotFound listing the names), its label ids that still exist (labels
    /// deleted since are skipped) and its app type id (None = none).
    pub async fn for_task_in(
        conn: &mut Conn,
        project_id: &str,
        name: &str,
    ) -> Result<TemplateForTask, AwmError> {
        let row = must_get_row_by_name(conn, project_id, name).await?;
        let names = label_names_by_id(conn, project_id).await?;
        Ok(TemplateForTask {
            template: to_template(conn, &row, &names).await?,
            label_ids: live_label_ids(&row, &names),
            app_type_id: row.app_type_id.clone(),
        })
    }

    // --- reads (pool forms)

    pub async fn list(&self, project_id: &str) -> Result<Vec<TaskTemplate>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::list_in(&mut c, project_id).await
    }

    pub async fn get(&self, id: &str) -> Result<Option<TaskTemplate>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::get_in(&mut c, id).await
    }

    pub async fn must_get(&self, id: &str) -> Result<TaskTemplate, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::must_get_in(&mut c, id).await
    }

    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<TaskTemplate>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::get_by_name_in(&mut c, project_id, name).await
    }

    pub async fn must_get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<TaskTemplate, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::must_get_by_name_in(&mut c, project_id, name).await
    }

    pub async fn for_task(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<TemplateForTask, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::for_task_in(&mut c, project_id, name).await
    }

    // --- writes

    /// Runs after a mutation commits: marks the acting agent as seen.
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// Conflict when the name is taken (case-insensitively) in the project; unknown label name -> NotFound.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateTemplateInput,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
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
        input: &CreateTemplateInput,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
        must_have_project(tx.conn(), project_id).await?;
        if repo::get_by_name(tx.conn(), project_id, js_trim(&input.name))
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Template name already exists: {}",
                input.name
            )));
        }
        let label_ids = label_ids_for(
            tx.conn(),
            project_id,
            input.labels.as_deref().unwrap_or_default(),
        )
        .await?;
        let added: Vec<&str> = label_ids.iter().map(String::as_str).collect();
        assert_no_marker_label(tx.conn(), project_id, &added, actor).await?;
        let steps: Vec<TemplateStep> = input
            .subtasks
            .iter()
            .cloned()
            .map(|s| s.into_step())
            .collect();
        let ts = now();
        let row = TaskTemplatesRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            description: input.description.clone(),
            created_at: ts.clone(),
            updated_at: ts,
            label_ids: to_json!(&label_ids)?,
            task_description: input.task_description.clone(),
            criteria: to_json!(input.criteria.as_deref().unwrap_or_default())?,
            priority: input.priority.as_ref().map(priority_text).transpose()?,
            estimate: input.estimate.as_ref().map(|e| to_json!(e)).transpose()?,
            steps: to_json!(&steps)?,
            params: to_json!(input.params.as_deref().unwrap_or_default())?,
            verification: to_json!(input.verification.as_deref().unwrap_or_default())?,
            app_type_id: match input.app_type.as_deref().filter(|n| !n.is_empty()) {
                Some(n) => Some(app_type_id_for(tx.conn(), project_id, n).await?),
                None => None,
            },
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| map_unique(&input.name, e))?;
        let mut payload = Map::new();
        payload.insert("name".into(), row.name.clone().into());
        payload.insert("stepCount".into(), steps.len().into());
        let mut rec = RecordActivityInput::new(
            project_id.to_string(),
            ActivityType::TemplateCreated,
            payload,
        );
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, project_id);
        row_to_template(tx.conn(), &row).await
    }

    /// Diffs the fields (`labels` as a set; replaces, `[]` clears); a no-op writes no activity and emits nothing.
    /// Rename conflict: Conflict; unknown label name: NotFound.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateTemplateInput,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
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
        input: &UpdateTemplateInput,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        let mut next = cur.clone();
        let mut changed: Vec<&str> = Vec::new();
        if let Some(name) = &input.name
            && *name != cur.name
        {
            if let Some(other) =
                repo::get_by_name(tx.conn(), &cur.project_id, js_trim(name)).await?
                && other.id != cur.id
            {
                return Err(AwmError::Conflict(format!(
                    "Template name already exists: {name}"
                )));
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
        if let Some(specs) = &input.subtasks {
            // Compares title + estimate + model, so a model-only change counts.
            let steps: Vec<TemplateStep> = specs.iter().cloned().map(|s| s.into_step()).collect();
            if steps != row_steps(&cur) {
                next.steps = to_json!(&steps)?;
                changed.push("subtasks");
            }
        }
        let names = label_names_by_id(tx.conn(), &cur.project_id).await?;
        if let Some(labels) = &input.labels {
            let ids = label_ids_for(tx.conn(), &cur.project_id, labels).await?;
            let live = live_label_ids(&cur, &names);
            let added: Vec<&str> = ids
                .iter()
                .filter(|id| !live.contains(id))
                .map(String::as_str)
                .collect();
            assert_no_marker_label(tx.conn(), &cur.project_id, &added, actor).await?;
            if !same_set(&ids, &live) {
                next.label_ids = to_json!(&ids)?;
                changed.push("labels");
            }
        }
        if let Some(d) = &input.task_description
            && *d != cur.task_description
        {
            next.task_description = d.clone();
            changed.push("taskDescription");
        }
        if let Some(c) = &input.criteria
            && *c != array_of!(String, cur.criteria)
        {
            next.criteria = to_json!(c)?;
            changed.push("criteria");
        }
        if let Some(p) = &input.params
            && to_json!(p)? != to_json!(&array_of!(TemplateParam, cur.params))?
        {
            next.params = to_json!(p)?;
            changed.push("params");
        }
        if let Some(v) = &input.verification
            && *v != array_of!(String, cur.verification)
        {
            next.verification = to_json!(v)?;
            changed.push("verification");
        }
        if let Some(p) = &input.priority {
            let text = p.as_ref().map(priority_text).transpose()?;
            if text != cur.priority {
                next.priority = text;
                changed.push("priority");
            }
        }
        if let Some(e) = &input.estimate {
            let text = e.as_ref().map(|e| to_json!(e)).transpose()?;
            if text != cur.estimate {
                next.estimate = text;
                changed.push("estimate");
            }
        }
        if let Some(a) = &input.app_type {
            let id = match a.as_deref() {
                None => None,
                Some(n) => Some(app_type_id_for(tx.conn(), &cur.project_id, n).await?),
            };
            if id != cur.app_type_id {
                next.app_type_id = id;
                changed.push("appType");
            }
        }
        if changed.is_empty() {
            return to_template(tx.conn(), &cur, &names).await;
        }
        next.updated_at = now();
        repo::update(tx.conn(), &next)
            .await
            .map_err(|e| map_unique(&next.name, e))?;
        let mut payload = Map::new();
        payload.insert("name".into(), next.name.clone().into());
        payload.insert(
            "changed".into(),
            Value::Array(changed.iter().map(|c| (*c).into()).collect()),
        );
        let mut rec = RecordActivityInput::new(
            cur.project_id.clone(),
            ActivityType::TemplateUpdated,
            payload,
        );
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, &cur.project_id);
        row_to_template(tx.conn(), &next).await
    }

    /// MCP `set_template`: replaces the steps (and the description / labels unless omitted) of the template with this
    /// name, or creates it. The stored name keeps its original case. Last writer wins. Returns `(template, created)`.
    pub async fn upsert_by_name(
        &self,
        input: SetTemplateInput,
        actor: &Actor,
    ) -> Result<(TaskTemplate, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.upsert_by_name_in(tx, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    pub async fn upsert_by_name_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: &SetTemplateInput,
        actor: &Actor,
    ) -> Result<(TaskTemplate, bool), AwmError> {
        must_have_project(tx.conn(), &input.project_id).await?;
        let cur = repo::get_by_name(tx.conn(), &input.project_id, js_trim(&input.name)).await?;
        if let Some(cur) = cur {
            let upd = UpdateTemplateInput {
                name: None,
                description: input.description.clone(),
                subtasks: Some(input.subtasks.clone()),
                labels: input.labels.clone(),
                task_description: input.task_description.clone(),
                criteria: input.criteria.clone(),
                priority: input.priority,
                estimate: input.estimate,
                app_type: input.app_type.clone(),
                params: input.params.clone(),
                verification: input.verification.clone(),
            };
            let t = self.update_in(tx, &cur.id, &upd, actor).await?;
            return Ok((t, false));
        }
        // A new template treats `null` as unset.
        let create = CreateTemplateInput {
            name: input.name.clone(),
            description: input.description.clone().flatten(),
            subtasks: input.subtasks.clone(),
            labels: input.labels.clone(),
            task_description: input.task_description.clone().flatten(),
            criteria: input.criteria.clone(),
            priority: input.priority.flatten(),
            estimate: input.estimate.flatten(),
            app_type: input.app_type.clone().flatten(),
            params: input.params.clone(),
            verification: input.verification.clone(),
        };
        let t = self
            .create_in(tx, &input.project_id, &create, actor)
            .await?;
        Ok((t, true))
    }

    /// Hard delete; tasks created from it are unchanged.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<TaskTemplate, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_in(tx, &id, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    pub async fn delete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
        let cur = must_get_row(tx.conn(), id).await?;
        let out = row_to_template(tx.conn(), &cur).await?;
        repo::delete(tx.conn(), id).await?;
        let mut payload = Map::new();
        payload.insert("name".into(), cur.name.clone().into());
        let mut rec = RecordActivityInput::new(
            cur.project_id.clone(),
            ActivityType::TemplateDeleted,
            payload,
        );
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        changed_event(tx, &cur.project_id);
        Ok(out)
    }

    /// MCP `delete_template`: NotFound (listing the available names) for an unknown name.
    pub async fn delete_by_name(
        &self,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
        let (this, pid, name, a) = (
            self.clone(),
            project_id.to_string(),
            name.to_string(),
            actor.clone(),
        );
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_by_name_in(tx, &pid, &name, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    pub async fn delete_by_name_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        name: &str,
        actor: &Actor,
    ) -> Result<TaskTemplate, AwmError> {
        must_have_project(tx.conn(), project_id).await?;
        let row = must_get_row_by_name(tx.conn(), project_id, name).await?;
        self.delete_in(tx, &row.id, actor).await
    }
}

#[cfg(test)]
mod tests;
