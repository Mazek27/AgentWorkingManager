//! REST routes of `projects` (`http/routes/projects.ts`), the WORKED EXAMPLE of a route group: four routes end to end,
//! the rest of the Node file (`/:id/access`, members, templates, tasks, exports, ...) is the projects route ticket's, and
//! it only edits this file. See docs/plans/rust-http-routes.md for the recipe.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::agents::AgentsService;
use awm_core::services::projects::ProjectsService;
use awm_shared::model_a::{Project, ProjectNotes};
use awm_shared::model_b::{CreateProjectInput, ProjectWithCounts, validate_create_project_input};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use std::sync::Arc;

/// `GET /api/projects`: only the projects the caller sees (CONTRACT "Project access").
async fn list(State(app): State<Arc<AppState>>) -> Result<Json<Vec<ProjectWithCounts>>, ApiError> {
    let rows = app.services.get::<ProjectsService>().list().await?;
    let mut conn = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    let visible = app
        .services
        .get::<AccessService>()
        .filter_visible(&mut conn, rows, |p| p.project.id.as_str(), None)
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
    if let Some(id) = &actor.agent_id {
        app.services.get::<AgentsService>().touch(id).await?;
    }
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

/// `GET /api/projects/:id/notes`: version 0 / notes null when never written.
async fn notes(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ProjectNotes>, ApiError> {
    Ok(Json(
        app.services.get::<ProjectsService>().get_notes(&id).await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects", get(list).post(create))
        .route("/api/projects/{id}", get(get_one))
        .route("/api/projects/{id}/notes", get(notes))
}
