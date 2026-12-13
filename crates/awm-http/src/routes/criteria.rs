//! REST routes of `/api/criteria/{id}` (`http/routes/criteria.ts`); adding lives under `/api/tasks/{id}/criteria`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::criteria::CriteriaService;
use awm_shared::model_a::{
    Criterion, MoveCriterionInput, UpdateCriterionInput, validate_update_criterion_input,
};
use awm_shared::model_c::validate_move_criterion_input;
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{patch, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// Ticks / unticks or edits a criterion; 404 when unknown or its task is deleted.
async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Criterion>, ApiError> {
    let input: UpdateCriterionInput = parse_body(req, validate_update_criterion_input).await?;
    Ok(Json(
        app.services
            .get::<CriteriaService>()
            .update(&id, input, &actor)
            .await?,
    ))
}

/// Moves a criterion in front of a sibling (`beforeId`, null / stale = end).
async fn move_to(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Criterion>, ApiError> {
    let input: MoveCriterionInput = parse_body(req, validate_move_criterion_input).await?;
    Ok(Json(
        app.services
            .get::<CriteriaService>()
            .move_to(&id, input, &actor)
            .await?,
    ))
}

/// Removes a criterion for good (no trash).
async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    app.services
        .get::<CriteriaService>()
        .remove(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/criteria/{id}", patch(update).delete(remove))
        .route("/api/criteria/{id}/move", post(move_to))
}
