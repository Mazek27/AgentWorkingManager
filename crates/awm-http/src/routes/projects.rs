//! REST routes of `projects` (`http/routes/projects.ts`), the worked example of a route group.
//!
//! This file holds the project routes whose service belongs to the projects / access / agents / decisions / questions /
//! messages / activity group (AWM-743). The project-scoped routes of other groups (`/:id/tasks...`, milestones, sprints,
//! labels, fields, templates, schedules, app types, views, webhooks, metrics, timeline, time travel, export / import,
//! digest, review, tips, mentionables, flaky tests, relations, trash, counts) belong to those groups' files.
//! See docs/plans/rust-http-routes.md for the recipe.

use crate::AppState;
use crate::actor::{AGENT_HEADER, ActingAgent};
use crate::client_ip::ClientInfo;
use crate::errors::ApiError;
use crate::validate::{parse_body, percent_decode};
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::activity::ActivityService;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::decisions::DecisionsService;
use awm_core::services::messages::MessagesService;
use awm_core::services::projects::{ProjectsService, UpdateOpts};
use awm_core::services::questions::QuestionsService;
use awm_core::services::tasks::TasksService;
use awm_shared::errors::Issue;
use awm_shared::model_a::{
    Activity, Agent, Message, Project, ProjectNotes, Question, SetProjectNotesInput,
    validate_set_project_notes_input,
};
use awm_shared::model_b::{
    CreateDecisionInput, CreateProjectInput, Decision, HandoffBrief, ListDecisionsQuery,
    ListHandoffsQuery, ProjectWithCounts, UpdateProjectInput, validate_create_decision_input,
    validate_create_project_input, validate_list_handoffs_query, validate_update_project_input,
};
use awm_shared::model_c::{
    ListAgentsQuery, ListMessagesQuery, ListQuestionsQuery, ProjectActivityQuery,
    validate_list_messages_query, validate_project_activity_query,
};
use awm_shared::model_d::{ProjectAccess, SetProjectMemberInput, SetProjectVisibilityInput};
use axum::extract::{Extension, Path, RawQuery, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use std::sync::Arc;

/// Validator for an input without constraints beyond its shape.
pub(crate) fn no_check<T>(_: &T) -> Result<(), String> {
    Ok(())
}

pub(crate) fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::Validation(vec![Issue::custom(Vec::new(), msg.into())])
}

/// `?a=1&b=2` as a `T` the way zod does it over `c.req.query()`: the first value of a key wins, an empty value is
/// absent, `ints` are coerced to numbers and `bools` through `z.stringbool()`.
///
/// shortcut: a failure is one `custom` issue with serde's message, not zod's issue list; the status matches Node.
pub(crate) fn query<T: DeserializeOwned>(
    raw: Option<&str>,
    ints: &[&str],
    bools: &[&str],
    check: impl FnOnce(&T) -> Result<(), String>,
) -> Result<T, ApiError> {
    let mut map = Map::new();
    for pair in raw.unwrap_or("").split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let (k, v) = (percent_decode(k, true), percent_decode(v, true));
        if v.trim().is_empty() || map.contains_key(&k) {
            continue;
        }
        let value = if ints.contains(&k.as_str()) {
            v.trim()
                .parse::<i64>()
                .map_or(Value::String(v), Value::from)
        } else if bools.contains(&k.as_str()) {
            match v.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" | "on" | "y" | "enabled" => Value::Bool(true),
                "false" | "0" | "no" | "off" | "n" | "disabled" => Value::Bool(false),
                _ => Value::String(v),
            }
        } else {
            Value::String(v)
        };
        map.insert(k, value);
    }
    let value: T = serde_json::from_value(Value::Object(map)).map_err(|e| bad(e.to_string()))?;
    check(&value).map_err(bad)?;
    Ok(value)
}

/// A pooled connection for the services that read on the caller's connection.
async fn conn(
    app: &AppState,
) -> Result<awm_db::sqlx::pool::PoolConnection<awm_db::sqlx::Sqlite>, ApiError> {
    Ok(app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?)
}

/// The projects service has no agents dependency, so the acting agent's lastSeenAt is refreshed by the route.
async fn touch(app: &AppState, actor: &Actor) -> Result<(), ApiError> {
    if let Some(id) = &actor.agent_id {
        app.services.get::<AgentsService>().touch(id).await?;
    }
    Ok(())
}

/// `GET /api/projects`: only the projects the caller sees (CONTRACT "Project access").
async fn list(State(app): State<Arc<AppState>>) -> Result<Json<Vec<ProjectWithCounts>>, ApiError> {
    let rows = app.services.get::<ProjectsService>().list().await?;
    let mut c = conn(&app).await?;
    let visible = app
        .services
        .get::<AccessService>()
        .filter_visible(&mut c, rows, |p| p.project.id.as_str(), None)
        .await?;
    Ok(Json(visible))
}

/// `POST /api/projects`: the acting agent (header) is the creator; an agent's liveness is refreshed (the projects
/// service has no agents dependency, so the route does it, as in Node).
async fn create(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    req: Request,
) -> Result<(StatusCode, Json<Project>), ApiError> {
    let input: CreateProjectInput = parse_body(req, validate_create_project_input).await?;
    let project = app
        .services
        .get::<ProjectsService>()
        .create(input, &actor)
        .await?;
    touch(&app, &actor).await?;
    Ok((StatusCode::CREATED, Json(project)))
}

/// `GET /api/projects/:id` (the project access guard already answered 404 for a hidden one).
async fn get_one(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<Project>, ApiError> {
    Ok(Json(
        app.services.get::<ProjectsService>().must_get(&id).await?,
    ))
}

/// `PATCH /api/projects/:id`. Any agent header (even an unknown id) counts as an agent for the admin-only gate commands.
async fn update(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    req: Request,
) -> Result<Json<Project>, ApiError> {
    let input: UpdateProjectInput = parse_body(req, validate_update_project_input).await?;
    let opts = UpdateOpts {
        agent_request: headers
            .get(AGENT_HEADER)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| !v.trim().is_empty()),
        local: Some(client.local),
    };
    let project = app
        .services
        .get::<ProjectsService>()
        .update(&id, input, &actor, opts)
        .await?;
    touch(&app, &actor).await?;
    Ok(Json(project))
}

/// `GET /api/projects/:id/notes`: version 0 / notes null when never written.
async fn notes(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ProjectNotes>, ApiError> {
    Ok(Json(
        app.services.get::<ProjectsService>().get_notes(&id).await?,
    ))
}

/// `PUT /api/projects/:id/notes`: replace (default) or append; a stale baseVersion or an append past the cap is a 409.
async fn set_notes(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<ProjectNotes>, ApiError> {
    let input: SetProjectNotesInput = parse_body(req, validate_set_project_notes_input).await?;
    let notes = app
        .services
        .get::<ProjectsService>()
        .set_notes(&id, input, &actor)
        .await?;
    touch(&app, &actor).await?;
    Ok(Json(notes))
}

/// `GET /api/projects/:id/access`: visibility, members and what the caller may do.
async fn access(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ProjectAccess>, ApiError> {
    let mut c = conn(&app).await?;
    Ok(Json(
        app.services
            .get::<AccessService>()
            .get(&mut c, &id, None)
            .await?,
    ))
}

/// `PATCH /api/projects/:id/access`: open / restricted; 403 for a non-owner, 409 restricted without an active owner.
async fn set_visibility(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<ProjectAccess>, ApiError> {
    let input: SetProjectVisibilityInput = parse_body(req, no_check).await?;
    Ok(Json(
        app.services
            .get::<AccessService>()
            .set_visibility(&id, input.visibility, &actor)
            .await?,
    ))
}

/// `PUT /api/projects/:id/members/:userId`: grant or change a role (idempotent).
async fn set_member(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path((id, user_id)): Path<(String, String)>,
    req: Request,
) -> Result<Json<ProjectAccess>, ApiError> {
    let input: SetProjectMemberInput = parse_body(req, no_check).await?;
    Ok(Json(
        app.services
            .get::<AccessService>()
            .set_member(&id, &user_id, input.role, &actor)
            .await?,
    ))
}

/// `DELETE /api/projects/:id/members/:userId`: 404 when not a member, 409 for the last active owner.
async fn remove_member(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path((id, user_id)): Path<(String, String)>,
) -> Result<Json<ProjectAccess>, ApiError> {
    Ok(Json(
        app.services
            .get::<AccessService>()
            .remove_member(&id, &user_id, &actor)
            .await?,
    ))
}

/// `GET /api/projects/:id/decisions?status=&taskId=`.
async fn decisions(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Decision>>, ApiError> {
    let q: ListDecisionsQuery = query(q.as_deref(), &[], &[], no_check)?;
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .list(&id, &q, &actor)
            .await?,
    ))
}

/// `POST /api/projects/:id/decisions`.
async fn create_decision(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Decision>), ApiError> {
    let input: CreateDecisionInput = parse_body(req, validate_create_decision_input).await?;
    let d = app
        .services
        .get::<DecisionsService>()
        .create(&id, input, &actor)
        .await?;
    Ok((StatusCode::CREATED, Json(d)))
}

/// `GET /api/projects/:id/questions?status=`.
async fn questions(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Question>>, ApiError> {
    let q: ListQuestionsQuery = query(q.as_deref(), &[], &[], no_check)?;
    Ok(Json(
        app.services
            .get::<QuestionsService>()
            .list_for_project(&id, q.status)
            .await?,
    ))
}

/// `GET /api/projects/:id/messages?limit=`: all messages of the project (direct ones included), newest first.
async fn messages(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Message>>, ApiError> {
    let q: ListMessagesQuery = query(q.as_deref(), &["limit"], &[], validate_list_messages_query)?;
    Ok(Json(
        app.services
            .get::<MessagesService>()
            .list_for_project(&id, q.limit)
            .await?,
    ))
}

/// `GET /api/projects/:id/handoffs?limit=`: latest task handoffs (the plugin's SessionStart hook).
async fn handoffs(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<HandoffBrief>>, ApiError> {
    let q: ListHandoffsQuery = query(q.as_deref(), &["limit"], &[], validate_list_handoffs_query)?;
    Ok(Json(
        app.services
            .get::<TasksService>()
            .recent_handoffs(&id, q.limit)
            .await?,
    ))
}

/// `GET /api/projects/:id/agents?includeRemoved=`.
async fn agents(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Agent>>, ApiError> {
    let q: ListAgentsQuery = query(q.as_deref(), &[], &["includeRemoved"], no_check)?;
    app.services.get::<ProjectsService>().must_get(&id).await?;
    Ok(Json(
        app.services
            .get::<AgentsService>()
            .list(Some(&id), q.include_removed.unwrap_or(false))
            .await?,
    ))
}

/// `GET /api/projects/:id/activity?limit=&before=`: newest first; `before` is an activity id of the project.
async fn activity(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Activity>>, ApiError> {
    let q: ProjectActivityQuery = query(
        q.as_deref(),
        &["limit"],
        &[],
        validate_project_activity_query,
    )?;
    app.services.get::<ProjectsService>().must_get(&id).await?;
    Ok(Json(
        app.services
            .get::<ActivityService>()
            .list_for_project(&id, q.limit, q.before.as_deref())
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects", get(list).post(create))
        .route("/api/projects/{id}", get(get_one).patch(update))
        .route("/api/projects/{id}/notes", get(notes).put(set_notes))
        .route(
            "/api/projects/{id}/access",
            get(access).patch(set_visibility),
        )
        .route(
            "/api/projects/{id}/members/{user_id}",
            put(set_member).delete(remove_member),
        )
        .route(
            "/api/projects/{id}/decisions",
            get(decisions).post(create_decision),
        )
        .route("/api/projects/{id}/questions", get(questions))
        .route("/api/projects/{id}/messages", get(messages))
        .route("/api/projects/{id}/handoffs", get(handoffs))
        .route("/api/projects/{id}/agents", get(agents))
        .route("/api/projects/{id}/activity", get(activity))
}

#[cfg(test)]
mod tests;
