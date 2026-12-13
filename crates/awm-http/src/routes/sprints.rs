//! REST routes of `/api/sprints/{id}` (`http/routes/sprints.ts`); list/create live under `/api/projects/{id}/sprints`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::sprints::SprintsService;
use awm_shared::model_b::{
    CompleteSprintInput, CompleteSprintResult, Sprint, UpdateSprintInput,
    validate_complete_sprint_input, validate_update_sprint_input,
};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::routing::{patch, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Sprint>, ApiError> {
    let input: UpdateSprintInput = parse_body(req, validate_update_sprint_input).await?;
    Ok(Json(
        app.services
            .get::<SprintsService>()
            .update(&id, input, &actor)
            .await?,
    ))
}

async fn start(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Sprint>, ApiError> {
    Ok(Json(
        app.services
            .get::<SprintsService>()
            .start(&id, &actor)
            .await?,
    ))
}

async fn complete(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<CompleteSprintResult>, ApiError> {
    let input: CompleteSprintInput = parse_body(req, validate_complete_sprint_input).await?;
    Ok(Json(
        app.services
            .get::<SprintsService>()
            .complete(&id, input, &actor)
            .await?,
    ))
}

async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<SprintsService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/sprints/{id}", patch(update).delete(remove))
        .route("/api/sprints/{id}/start", post(start))
        .route("/api/sprints/{id}/complete", post(complete))
}
