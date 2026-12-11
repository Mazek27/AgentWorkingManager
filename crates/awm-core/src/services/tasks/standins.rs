//! STAND-INs of the tasks service for services that are not ported yet. Each one does what the Node service does,
//! with direct SQL from `awm_db::repo::tasks::standins`, and names the service whose port replaces it. Keep them
//! here, in one place, so swapping one for the real service call is a local change.

use crate::errors::AwmError;
use crate::services::links;
use awm_db::repo::tasks::standins as sql;
use awm_db::rows::{AgentsRow, SubtasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{Agent, DodItem, Subtask};
use serde_json::Value;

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

// --- milestones (the real service: `milestones.mustGetByName` / `mustGet`)

pub(crate) use crate::services::milestones::{
    milestone_name_in as milestone_name, resolve_milestone_id_in as resolve_milestone_id,
};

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

// --- labels (delegates to the labels service)

/// `resolveLabels`: `labels` (names) win over `label_ids`; deduplicated `(id, name)`; `None` = not mentioned.
pub(crate) async fn resolve_labels(
    conn: &mut SqliteConnection,
    project_id: &str,
    labels: Option<&[String]>,
    label_ids: Option<&[String]>,
) -> Result<Option<Vec<(String, String)>>, AwmError> {
    if let Some(names) = labels {
        let found = crate::services::labels::resolve_names_in(conn, project_id, names).await?;
        return Ok(Some(found.into_iter().map(|l| (l.id, l.name)).collect()));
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
    let found = crate::services::labels::resolve_ids_in(conn, project_id, ids).await?;
    Ok(found.into_iter().map(|l| (l.id, l.name)).collect())
}

// --- app types (delegates to the app types service)

/// `appTypes.resolveRef`: `app_type` (name) wins over `app_type_id`; `Some(None)` clears; `None` = not mentioned.
pub(crate) async fn resolve_app_type(
    conn: &mut SqliteConnection,
    project_id: &str,
    app_type: Option<Option<&str>>,
    app_type_id: Option<Option<&str>>,
) -> Result<Option<Option<String>>, AwmError> {
    crate::services::app_types::resolve_ref_in(conn, project_id, app_type, app_type_id).await
}

pub(crate) async fn app_type_name(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<String, AwmError> {
    Ok(crate::services::app_types::must_get_in(conn, id)
        .await?
        .name)
}

// --- links (thin wrappers over `services::links`; the tasks code wants only the `next` list)

pub(crate) fn merge_files(
    existing: &[String],
    incoming: &[String],
    roots: &[String],
) -> Vec<String> {
    links::merge_files(existing, incoming, roots).next
}

pub(crate) fn merge_commits(existing: &[String], incoming: &[String]) -> Vec<String> {
    links::merge_commits(existing, incoming).next
}

pub(crate) fn merge_prs(existing: &[String], incoming: &[String]) -> Vec<String> {
    links::merge_prs(existing, incoming).next
}

/// `rootPathOf`: `rootPath` first, then `rootPaths`, trimmed, unique.
pub(crate) async fn root_paths_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    links::root_path_of(conn, project_id).await
}

pub(crate) use crate::services::task_queries::author_of;

// --- task queries (assertReady / queryTasks / ancestorsOf now live in `task_queries`; `subtasksOf` is a STAND-IN)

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

pub(crate) use crate::services::task_queries::{
    ancestors_of, assert_ready, task_ref, task_with_counts, task_with_counts_in,
};
