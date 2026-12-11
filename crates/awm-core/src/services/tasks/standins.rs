//! STAND-INs of the tasks service for services that are not ported yet. Each one does what the Node service does,
//! with direct SQL from `awm_db::repo::tasks::standins`, and names the service whose port replaces it. Keep them
//! here, in one place, so swapping one for the real service call is a local change.

use crate::errors::AwmError;
use crate::services::request_user::human_user_columns;
use awm_db::repo::tasks as repo;
use awm_db::repo::tasks::standins as sql;
use awm_db::rows::{AgentsRow, SubtasksRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    Agent, ChildCounts, CriteriaCounts, DodItem, Estimate, LabelColor, Priority, Status, Subtask,
    SubtaskCounts, SubtaskModelCounts, TaskAppTypeRef, TaskLabelRef, TaskRef, TaskWithCounts,
};
use awm_shared::model_b::{TemplateParam, TemplateStep};
use awm_shared::model_d::NOT_ORPHANABLE_STATUSES;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

// --- projects (`projects.mustGet` inside the transaction; ProjectsService::must_get_in is private)

/// The project columns `create` needs.
#[derive(Debug, Clone)]
pub(crate) struct ProjectGate {
    pub id: String,
    pub key: Option<String>,
    pub definition_of_done: Vec<DodItem>,
    pub review_required: bool,
    pub require_criteria: bool,
}

/// STAND-IN (projects: expose `must_get_in`): the project row read in the caller's transaction; NotFound when missing.
pub(crate) async fn project_in(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<ProjectGate, AwmError> {
    let r = awm_db::repo::projects::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Project", id, None))?;
    Ok(ProjectGate {
        id: r.id,
        key: r.key,
        definition_of_done: parse_json!(&r.definition_of_done)?,
        review_required: r.review_required,
        require_criteria: r.require_criteria,
    })
}

/// STAND-IN (agents: `to_agent` is private): an `Agent` from its row.
pub(crate) fn agent_of(r: AgentsRow) -> Agent {
    Agent {
        id: r.id,
        name: r.name,
        project_id: r.project_id,
        session_label: r.session_label,
        role: r
            .role
            .and_then(|s| serde_json::from_value(Value::String(s)).ok()),
        description: r.description,
        registered_at: r.registered_at,
        last_seen_at: r.last_seen_at,
        stale_at: r.stale_at,
        removed_at: r.removed_at,
        paused_at: r.paused_at,
        pause_reason: r.pause_reason,
        paused_by: r.paused_by,
        stop_requested_at: r.stop_requested_at,
        stop_reason: r.stop_reason,
        parent_agent_id: r.parent_agent_id,
    }
}

fn not_found_listing(entity: &str, name: &str, names: &[String]) -> AwmError {
    let avail = if names.is_empty() {
        "none defined".to_string()
    } else {
        format!("available: {}", names.join(", "))
    };
    AwmError::NotFound(format!("{entity} not found: {name} ({avail})"))
}

// --- milestones (STAND-IN, milestones service: mustGetByName / mustGet)

/// `resolveMilestoneId`: `milestone` (a name) wins over `milestone_id`; `Some(None)` clears; `None` = not mentioned.
pub(crate) async fn resolve_milestone_id(
    conn: &mut SqliteConnection,
    project_id: &str,
    milestone: Option<Option<&str>>,
    milestone_id: Option<Option<&str>>,
) -> Result<Option<Option<String>>, AwmError> {
    if let Some(name) = milestone {
        let Some(name) = name else {
            return Ok(Some(None));
        };
        return match sql::milestone_by_name(conn, project_id, name).await? {
            Some(m) => Ok(Some(Some(m.id))),
            None => Err(not_found_listing(
                "Milestone",
                name,
                &sql::milestone_names(conn, project_id).await?,
            )),
        };
    }
    let Some(Some(id)) = milestone_id else {
        return Ok(milestone_id.map(|_| None));
    };
    let m = sql::milestone_by_id(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Milestone", id, None))?;
    if m.project_id != project_id {
        return Err(AwmError::Conflict(format!(
            "Milestone {} belongs to another project",
            m.name
        )));
    }
    Ok(Some(Some(m.id)))
}

pub(crate) async fn milestone_name(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<String, AwmError> {
    Ok(sql::milestone_by_id(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Milestone", id, None))?
        .name)
}

// --- sprints (read directly by tasks.ts `resolveSprintId`; a sprints-service port may move it there)

/// `resolveSprintId` (CONTRACT "Sprints"): `sprint` (a name, any case, or `active`) wins over `sprint_id`;
/// `Some(None)` = backlog; `None` = not mentioned. A completed target sprint is read-only unless it is `current`.
pub(crate) async fn resolve_sprint_id(
    conn: &mut SqliteConnection,
    project_id: &str,
    sprint: Option<Option<&str>>,
    sprint_id: Option<Option<&str>>,
    current: Option<&str>,
) -> Result<Option<Option<String>>, AwmError> {
    let row = if let Some(reference) = sprint {
        let Some(reference) = reference else {
            return Ok(Some(None));
        };
        let r = reference.trim();
        if r.to_lowercase() == "active" {
            sql::active_sprint(conn, project_id)
                .await?
                .ok_or_else(|| AwmError::NotFound("No active sprint in this project".into()))?
        } else {
            match sql::sprint_by_name(conn, project_id, r).await? {
                Some(s) => s,
                None => {
                    let open = sql::open_sprint_names(conn, project_id).await?;
                    let avail = if open.is_empty() {
                        "no planned or active sprint".to_string()
                    } else {
                        format!("available: {}", open.join(", "))
                    };
                    return Err(AwmError::NotFound(format!(
                        "Sprint not found: {r} ({avail})"
                    )));
                }
            }
        }
    } else {
        let Some(Some(id)) = sprint_id else {
            return Ok(sprint_id.map(|_| None));
        };
        let s = sql::sprint_by_id(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Sprint", id, None))?;
        if s.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Sprint {} belongs to another project",
                s.name
            )));
        }
        s
    };
    if row.state == "completed" && Some(row.id.as_str()) != current {
        return Err(AwmError::Conflict(super::sprint_read_only_message(
            &row.name,
        )));
    }
    Ok(Some(Some(row.id)))
}

pub(crate) async fn sprint_name(conn: &mut SqliteConnection, id: &str) -> Result<String, AwmError> {
    Ok(sql::sprint_by_id(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Sprint", id, None))?
        .name)
}

// --- labels (STAND-IN, labels service: resolveNames / resolveIds)

/// `resolveLabels`: `labels` (names) win over `label_ids`; deduplicated `(id, name)`; `None` = not mentioned.
pub(crate) async fn resolve_labels(
    conn: &mut SqliteConnection,
    project_id: &str,
    labels: Option<&[String]>,
    label_ids: Option<&[String]>,
) -> Result<Option<Vec<(String, String)>>, AwmError> {
    if let Some(names) = labels {
        let mut out: Vec<(String, String)> = Vec::new();
        for name in names {
            let Some(l) = sql::label_by_name(conn, project_id, name).await? else {
                return Err(not_found_listing(
                    "Label",
                    name,
                    &sql::label_names(conn, project_id).await?,
                ));
            };
            // JS Map.set keeps the first insertion position.
            if let Some(e) = out.iter_mut().find(|(id, _)| *id == l.id) {
                e.1 = l.name;
            } else {
                out.push((l.id, l.name));
            }
        }
        return Ok(Some(out));
    }
    match label_ids {
        Some(ids) => Ok(Some(resolve_label_ids(conn, project_id, ids).await?)),
        None => Ok(None),
    }
}

/// `labels.resolveIds`: unknown id -> NotFound, another project's label -> Conflict.
pub(crate) async fn resolve_label_ids(
    conn: &mut SqliteConnection,
    project_id: &str,
    ids: &[String],
) -> Result<Vec<(String, String)>, AwmError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        let l = sql::label_by_id(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Label", id, None))?;
        if l.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Label {} belongs to another project",
                l.name
            )));
        }
        out.push((l.id, l.name));
    }
    Ok(out)
}

// --- app types (STAND-IN, app types service: resolveRef / mustGet)

/// `appTypes.resolveRef`: `app_type` (name) wins over `app_type_id`; `Some(None)` clears; `None` = not mentioned.
pub(crate) async fn resolve_app_type(
    conn: &mut SqliteConnection,
    project_id: &str,
    app_type: Option<Option<&str>>,
    app_type_id: Option<Option<&str>>,
) -> Result<Option<Option<String>>, AwmError> {
    if let Some(name) = app_type {
        let Some(name) = name else {
            return Ok(Some(None));
        };
        return match sql::app_type_by_name(conn, project_id, name).await? {
            Some(t) => Ok(Some(Some(t.id))),
            None => Err(not_found_listing(
                "App type",
                name,
                &sql::app_type_names(conn, project_id).await?,
            )),
        };
    }
    let Some(Some(id)) = app_type_id else {
        return Ok(app_type_id.map(|_| None));
    };
    let t = sql::app_type_by_id(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("App type", id, None))?;
    if t.project_id != project_id {
        return Err(AwmError::Conflict(format!(
            "App type {} belongs to another project",
            t.name
        )));
    }
    Ok(Some(Some(t.id)))
}

pub(crate) async fn app_type_name(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<String, AwmError> {
    Ok(sql::app_type_by_id(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("App type", id, None))?
        .name)
}

// --- templates (STAND-IN, templates service: forTask + applyTemplateParams)

/// The template fields create-from-template uses.
#[derive(Debug, Clone)]
pub(crate) struct TemplateData {
    pub name: String,
    pub steps: Vec<TemplateStep>,
    pub task_description: Option<String>,
    pub criteria: Vec<String>,
    pub params: Vec<TemplateParam>,
    pub verification: Vec<String>,
    pub priority: Option<Priority>,
    pub estimate: Option<Estimate>,
}

/// `templates.forTask`: the template, its label ids that still exist and its app type id.
pub(crate) struct TemplateForTask {
    pub template: TemplateData,
    pub label_ids: Vec<String>,
    pub app_type_id: Option<String>,
}

pub(crate) async fn template_for_task(
    conn: &mut SqliteConnection,
    project_id: &str,
    name: &str,
) -> Result<TemplateForTask, AwmError> {
    let Some(row) = sql::template_by_name(conn, project_id, name).await? else {
        return Err(not_found_listing(
            "Template",
            name,
            &sql::template_names(conn, project_id).await?,
        ));
    };
    let steps: Vec<Value> = parse_json!(&row.steps).unwrap_or_default();
    let steps = steps
        .into_iter()
        .filter_map(|v| match v {
            Value::String(title) => Some(TemplateStep {
                title,
                estimate: None,
                model: None,
            }),
            v => serde_json::from_value(v).ok(),
        })
        .collect();
    let live = sql::label_ids(conn, project_id).await?;
    let ids: Vec<String> = parse_json!(&row.label_ids).unwrap_or_default();
    Ok(TemplateForTask {
        template: TemplateData {
            name: row.name,
            steps,
            task_description: row.task_description,
            criteria: parse_json!(&row.criteria).unwrap_or_default(),
            params: parse_json!(&row.params).unwrap_or_default(),
            verification: parse_json!(&row.verification).unwrap_or_default(),
            priority: row.priority.as_deref().and_then(|p| parse_enum!(p).ok()),
            estimate: match row.estimate.as_deref() {
                Some(e) => parse_json!(e).ok(),
                None => None,
            },
        },
        label_ids: ids.into_iter().filter(|id| live.contains(id)).collect(),
        app_type_id: row.app_type_id,
    })
}

/// What `apply_template_params` produces.
pub(crate) struct AppliedTemplate {
    pub steps: Vec<TemplateStep>,
    pub task_description: Option<String>,
    pub criteria: Vec<String>,
    pub verify_steps: Vec<String>,
}

const SUBTASK_TITLE_MAX: usize = 300;
const VERIFY_PREFIX: &str = "Verify: ";

/// Replaces `{{name}}` / `{{ name }}` (name = `[A-Za-z_][A-Za-z0-9_-]*`) with its value; unknown names stay.
fn substitute(text: &str, values: &BTreeMap<String, String>) -> String {
    if values.is_empty() {
        return text.to_string();
    }
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("{{") {
        out.push_str(&rest[..at]);
        let after = &rest[at + 2..];
        let inner = after.trim_start_matches([' ', '\t', '\n', '\r']);
        let name_len = inner
            .char_indices()
            .take_while(|(i, c)| {
                c.is_ascii_alphabetic()
                    || *c == '_'
                    || (*i > 0 && (c.is_ascii_digit() || *c == '-'))
            })
            .count();
        let tail = inner[name_len..].trim_start_matches([' ', '\t', '\n', '\r']);
        match (name_len > 0, tail.strip_prefix("}}")) {
            (true, Some(after_close)) => {
                let name = &inner[..name_len];
                match values.get(name) {
                    Some(v) => out.push_str(v),
                    None => out.push_str(&rest[at..rest.len() - after_close.len()]),
                }
                rest = after_close;
            }
            _ => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `applyTemplateParams` (templates.ts): resolves the parameter values and substitutes them; a required parameter
/// without value -> InvalidInput listing the parameters; a too long result -> InvalidInput.
pub(crate) fn apply_template_params(
    t: &TemplateData,
    values: Option<&BTreeMap<String, Value>>,
) -> Result<AppliedTemplate, AwmError> {
    let mut resolved = BTreeMap::new();
    let mut missing = Vec::new();
    for p in &t.params {
        let given = values
            .and_then(|v| v.get(&p.name))
            .and_then(Value::as_str)
            .filter(|g| !g.trim().is_empty());
        match given.map(str::to_string).or_else(|| p.default.clone()) {
            Some(v) => {
                resolved.insert(p.name.clone(), v);
            }
            None if p.required => missing.push(p.name.clone()),
            None => {}
        }
    }
    if !missing.is_empty() {
        let describe = if t.params.is_empty() {
            "none".to_string()
        } else {
            t.params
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
        };
        return Err(AwmError::InvalidInput(format!(
            "Template \"{}\" is missing required parameter(s): {}. Parameters: {describe}",
            t.name,
            missing.join(", ")
        )));
    }
    let too_long = |what: &str, text: &str, max: usize| {
        let head: String =
            String::from_utf16_lossy(&text.encode_utf16().take(80).collect::<Vec<_>>());
        AwmError::InvalidInput(format!(
            "Template \"{}\": {what} is {} chars after parameter substitution (max {max}): {head}...",
            t.name,
            utf16_len(text)
        ))
    };
    let mut steps = Vec::new();
    for s in &t.steps {
        let title = substitute(&s.title, &resolved);
        if utf16_len(&title) > SUBTASK_TITLE_MAX {
            return Err(too_long("a step title", &title, SUBTASK_TITLE_MAX));
        }
        steps.push(TemplateStep { title, ..s.clone() });
    }
    let mut criteria = Vec::new();
    for c in &t.criteria {
        let text = substitute(c, &resolved);
        let max = awm_shared::model_a::CRITERION_TEXT_MAX;
        if utf16_len(&text) > max {
            return Err(too_long("an acceptance criterion", &text, max));
        }
        criteria.push(text);
    }
    let mut verify_steps = Vec::new();
    for v in &t.verification {
        let title = format!("{VERIFY_PREFIX}{}", substitute(v, &resolved));
        if utf16_len(&title) > SUBTASK_TITLE_MAX {
            return Err(too_long("a verification step", &title, SUBTASK_TITLE_MAX));
        }
        verify_steps.push(title);
    }
    Ok(AppliedTemplate {
        steps,
        task_description: t
            .task_description
            .as_deref()
            .map(|d| substitute(d, &resolved)),
        criteria,
        verify_steps,
    })
}

// --- custom fields (STAND-IN, task_fields: resolveFieldInput / assertRequiredFields / applyFieldChanges)

/// `resolveFieldInput` + `assertRequiredFields` on create. STAND-IN: field values are not supported until the
/// task_fields port lands (InvalidInput instead of silently dropping them); the required check names the fields.
pub(crate) async fn check_create_fields(
    conn: &mut SqliteConnection,
    project_id: &str,
    field_values: Option<&BTreeMap<String, Value>>,
    fields: Option<&BTreeMap<String, Value>>,
    require: bool,
    prefix: &str,
) -> Result<(), AwmError> {
    if field_values.is_some_and(|m| !m.is_empty()) || fields.is_some_and(|m| !m.is_empty()) {
        return Err(AwmError::InvalidInput(
            "Custom field values on create are not supported by this server yet".into(),
        ));
    }
    if require {
        let missing = sql::required_field_names(conn, project_id).await?;
        if !missing.is_empty() {
            return Err(AwmError::Conflict(format!(
                "{prefix}Required fields missing: {}",
                missing.join(", ")
            )));
        }
    }
    Ok(())
}

// --- links (STAND-IN, links service: mergeFiles / mergeCommits / mergePrs / rootPathOf)

fn slashes(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if !(c == '/' && out.ends_with('/')) {
            out.push(c);
        }
    }
    out
}

fn strip_trailing(p: &str) -> String {
    if p.len() > 1 {
        p.trim_end_matches('/').to_string()
    } else {
        p.to_string()
    }
}

fn is_windows_root(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Strips `.claude/worktrees/<name>/` (followed by something) from the start of `s`.
fn strip_worktree(s: &str, ci: bool) -> String {
    let lower = s.to_lowercase();
    let probe = if ci { lower.as_str() } else { s };
    if let Some(rest) = probe.strip_prefix(".claude/worktrees/")
        && let Some(slash) = rest.find('/')
        && slash > 0
        && rest.len() > slash + 1
    {
        let cut = ".claude/worktrees/".len() + slash + 1;
        return s[cut..].to_string();
    }
    s.to_string()
}

/// `normalizeFile` (links.ts).
fn normalize_file(p: &str, roots: &[String]) -> String {
    let mut s = slashes(p);
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    if s == "." {
        s.clear();
    }
    let mut best: Option<(String, bool)> = None;
    for root_path in roots.iter().filter(|r| !r.is_empty()) {
        let root = strip_trailing(&slashes(root_path));
        let ci = is_windows_root(&root);
        let prefix = format!("{root}/");
        let head: String = s.chars().take(root.chars().count() + 1).collect();
        let hit = if ci {
            head.to_lowercase() == prefix.to_lowercase()
        } else {
            head == prefix
        };
        if root.len() > 1 && hit && best.as_ref().is_none_or(|(b, _)| prefix.len() > b.len()) {
            best = Some((prefix, ci));
        }
    }
    if let Some((prefix, ci)) = best {
        let rest: String = s.chars().skip(prefix.chars().count()).collect();
        s = strip_worktree(&rest, ci);
    }
    strip_trailing(&s)
}

pub(crate) fn merge_files(
    existing: &[String],
    incoming: &[String],
    roots: &[String],
) -> Vec<String> {
    let mut next = existing.to_vec();
    for raw in incoming {
        let f = normalize_file(raw, roots);
        if !f.is_empty() && !next.contains(&f) {
            next.push(f);
        }
    }
    next
}

pub(crate) fn merge_commits(existing: &[String], incoming: &[String]) -> Vec<String> {
    let mut next = existing.to_vec();
    for raw in incoming {
        let c = raw.trim().to_lowercase();
        if c.is_empty() || next.iter().any(|e| e.starts_with(&c)) {
            continue;
        }
        match next.iter().position(|e| c.starts_with(e.as_str())) {
            Some(i) => next[i] = c,
            None => next.push(c),
        }
    }
    next
}

pub(crate) fn merge_prs(existing: &[String], incoming: &[String]) -> Vec<String> {
    let mut next = existing.to_vec();
    for raw in incoming {
        let mut u = raw.trim();
        if let Some(i) = u.find('#') {
            u = &u[..i];
        }
        if let Some(i) = u.find('?') {
            u = &u[..i];
        }
        let u = u.trim_end_matches('/').to_string();
        if !u.is_empty() && !next.contains(&u) {
            next.push(u);
        }
    }
    next
}

/// `rootPathOf`: `rootPath` first, then `rootPaths`, trimmed, unique.
pub(crate) async fn root_paths_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    let Some((root, roots)) = repo::project_roots(conn, project_id).await? else {
        return Ok(Vec::new());
    };
    let roots: Vec<String> = parse_json!(&roots).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for r in root.into_iter().chain(roots) {
        let t = r.trim().to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    Ok(out)
}

/// `authorOf` (task_queries): author columns `(agent_id, agent_name, user_id, user_name)` of a row by `agent_id`.
pub(crate) async fn author_of(
    conn: &mut SqliteConnection,
    agent_id: Option<&str>,
) -> Result<
    (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ),
    AwmError,
> {
    let name = match agent_id {
        Some(id) => awm_db::repo::activity::agent_name(conn, id).await?,
        None => None,
    };
    let (user_id, user_name) = human_user_columns(agent_id);
    Ok((agent_id.map(str::to_string), name, user_id, user_name))
}

// --- task queries (STAND-IN, task_queries: assertReady / queryTasks / subtasksOf / ancestorsOf)

pub(crate) fn task_ref((id, key, title, status): repo::RefRow) -> Result<TaskRef, AwmError> {
    Ok(TaskRef {
        id,
        key,
        title,
        status: parse_enum!(&status)?,
    })
}

/// `assertReady`: an agent actor may not start a task whose live prerequisites are not all done.
pub(crate) async fn assert_ready(
    conn: &mut SqliteConnection,
    task_id: &str,
    agent_id: Option<&str>,
    hint: Option<&str>,
) -> Result<(), AwmError> {
    if agent_id.is_none() {
        return Ok(());
    }
    let unmet = repo::prerequisites(conn, task_id, true).await?;
    if unmet.is_empty() {
        return Ok(());
    }
    let list: Vec<String> = unmet
        .iter()
        .map(|(id, _, title, status)| format!("#{id} '{title}' ({status})"))
        .collect();
    Err(AwmError::Conflict(format!(
        "Task #{task_id} is waiting on: {}; {}",
        list.join(", "),
        hint.unwrap_or("finish those first or pick a task with isReady: true")
    )))
}

pub(crate) fn to_subtask(r: SubtasksRow) -> Result<Subtask, AwmError> {
    Ok(Subtask {
        status: parse_enum!(&r.status)?,
        files: parse_json!(&r.files)?,
        commits: parse_json!(&r.commits)?,
        effort: match r.effort.as_deref() {
            Some(e) => parse_json!(e)?,
            None => None,
        },
        estimate: match r.estimate.as_deref() {
            Some(e) => parse_json!(e)?,
            None => None,
        },
        model: match r.model.as_deref() {
            Some(m) => Some(parse_enum!(m)?),
            None => None,
        },
        id: r.id,
        task_id: r.task_id,
        title: r.title,
        notes: r.notes,
        position: r.position,
        created_at: r.created_at,
        updated_at: r.updated_at,
        deleted_at: r.deleted_at,
    })
}

/// The ancestor chain, root first (`ancestorsOf`): stops at a trashed / missing ancestor and after MAX_TASK_DEPTH.
pub(crate) async fn ancestors_of(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Vec<TaskRef>, AwmError> {
    let mut chain = Vec::new();
    let mut seen = HashSet::from([task_id.to_string()]);
    let mut parent = repo::raw_parent_of(conn, task_id).await?.flatten();
    while let Some(p) = parent {
        if !seen.insert(p.clone()) || chain.len() as i64 >= awm_shared::model_a::MAX_TASK_DEPTH {
            break;
        }
        let Some((id, title, status, next, deleted)) = repo::ancestor_row(conn, &p).await? else {
            break;
        };
        if deleted.is_some() {
            break;
        }
        chain.push(TaskRef {
            id,
            key: None,
            title,
            status: parse_enum!(&status)?,
        });
        parent = next;
    }
    chain.reverse();
    Ok(chain)
}

/// One `TaskWithCounts` (`queryTasks` for one row). STAND-IN parts until task_queries lands: `actualMinutes` null,
/// no `prState` / `prChecks` / `overlaps`, `fields` empty, `appType` only the task's own type (no epic / milestone
/// inheritance).
pub(crate) async fn task_with_counts(
    conn: &mut SqliteConnection,
    t: &TasksRow,
) -> Result<TaskWithCounts, AwmError> {
    let mut counts = SubtaskCounts {
        total: 0,
        todo: 0,
        in_progress: 0,
        done: 0,
        blocked: 0,
    };
    let mut models = SubtaskModelCounts {
        opus: 0,
        sonnet: 0,
        haiku: 0,
        none: 0,
    };
    for (status, model, n) in sql::subtask_counts(conn, &t.id).await? {
        counts.total += n;
        match status.as_str() {
            "todo" => counts.todo += n,
            "in_progress" => counts.in_progress += n,
            "done" => counts.done += n,
            "blocked" => counts.blocked += n,
            _ => {}
        }
        match model.as_deref() {
            Some("opus") => models.opus += n,
            Some("sonnet") => models.sonnet += n,
            Some("haiku") => models.haiku += n,
            _ => models.none += n,
        }
    }
    let deps = repo::prerequisites(conn, &t.id, false).await?;
    let is_ready = deps.iter().all(|(_, _, _, s)| s == "done");
    let agent = match &t.assigned_agent_id {
        Some(id) => awm_db::repo::agents::get(conn, id).await?.map(agent_of),
        None => None,
    };
    let orphaned = !NOT_ORPHANABLE_STATUSES.contains(&t.status.as_str())
        && agent.as_ref().is_some_and(|a| a.stale_at.is_some());
    let labels = sql::labels_of_task(conn, &t.id)
        .await?
        .into_iter()
        .map(|(id, name, color)| {
            Ok(TaskLabelRef {
                id,
                name,
                color: parse_enum!(&color)?,
            })
        })
        .collect::<Result<Vec<_>, AwmError>>()?;
    let app_type = match &t.app_type_id {
        Some(id) => sql::app_type_by_id(conn, id)
            .await?
            .map(|a| -> Result<TaskAppTypeRef, AwmError> {
                let color: LabelColor = parse_enum!(&a.color)?;
                Ok(TaskAppTypeRef {
                    id: a.id,
                    name: a.name,
                    color,
                    inherited_from: None,
                })
            })
            .transpose()?,
        None => None,
    };
    let (c_total, c_done) = sql::criteria_counts(conn, &t.id).await?;
    let (ch_total, ch_done) = sql::child_counts(conn, &t.id).await?;
    let status: Status = parse_enum!(&t.status)?;
    Ok(TaskWithCounts {
        id: t.id.clone(),
        project_id: t.project_id.clone(),
        number: t.number,
        title: t.title.clone(),
        status,
        assigned_agent_id: t.assigned_agent_id.clone(),
        position: t.position,
        created_at: t.created_at.clone(),
        updated_at: t.updated_at.clone(),
        dod_check: match t.dod_check.as_deref() {
            Some(d) => parse_json!(d)?,
            None => None,
        },
        archived_at: t.archived_at.clone(),
        external_ref: t.external_ref.clone(),
        deleted_at: t.deleted_at.clone(),
        milestone_id: t.milestone_id.clone(),
        priority: parse_enum!(&t.priority)?,
        estimate: match t.estimate.as_deref() {
            Some(e) => parse_json!(e)?,
            None => None,
        },
        gate_check: match t.gate_check.as_deref() {
            Some(g) => parse_json!(g)?,
            None => None,
        },
        parent_id: sql::live_parent_of(conn, &t.id).await?,
        due_date: t.due_date.clone(),
        budget_usd: t.budget_usd,
        sprint_id: t.sprint_id.clone(),
        app_type_id: t.app_type_id.clone(),
        key: sql::key_of(conn, &t.id).await?,
        has_notes: t.notes.as_deref().is_some_and(|n| !n.trim().is_empty()),
        has_handoff: t.summary.is_some(),
        subtask_counts: counts,
        subtask_models: models,
        blocked_by: deps.into_iter().map(|(id, _, _, _)| id).collect(),
        is_ready,
        orphaned,
        open_questions: sql::open_question_count(conn, &t.id).await?,
        pr_count: sql::pr_count(conn, &t.id).await?,
        pr_state: None,
        pr_checks: None,
        labels,
        app_type,
        fields: Some(BTreeMap::new()),
        actual_minutes: None,
        criteria_counts: CriteriaCounts {
            total: c_total,
            done: c_done,
        },
        child_counts: ChildCounts {
            total: ch_total,
            done: ch_done,
        },
        overlaps: None,
        description: t.description.clone(),
        assigned_agent: agent,
    })
}
