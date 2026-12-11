//! REST routes of `/api/subtasks/{id}` (`http/routes/subtasks.ts`); adding lives under `/api/tasks/{id}/subtasks`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::original_time::original_timestamp;
use crate::validate::parse_body;
use awm_core::services::subtasks::{SubtaskOpts, SubtasksService};
use awm_shared::model_a::Subtask;
use awm_shared::model_c::validate_move_subtask_input;
use awm_shared::model_c::{MoveSubtaskInput, UpdateSubtaskInput, validate_update_subtask_input};
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{patch, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// A replayed hook write (`x-awm-original-timestamp`) never rolls a newer status back.
async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    req: Request,
) -> Result<Json<Subtask>, ApiError> {
    let input: UpdateSubtaskInput = parse_body(req, validate_update_subtask_input).await?;
    let at = original_timestamp(&headers, chrono::Utc::now().timestamp_millis());
    Ok(Json(
        app.services
            .get::<SubtasksService>()
            .update(&id, input, &actor, SubtaskOpts { at })
            .await?,
    ))
}

/// Moves the subtask in front of a sibling; CONTRACT "Reordering".
async fn move_to(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Subtask>, ApiError> {
    let input: MoveSubtaskInput = parse_body(req, validate_move_subtask_input).await?;
    Ok(Json(
        app.services
            .get::<SubtasksService>()
            .move_to(&id, input, &actor)
            .await?,
    ))
}

/// Moves the subtask to the trash (CONTRACT "Soft delete").
async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    app.services
        .get::<SubtasksService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn restore(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Subtask>, ApiError> {
    Ok(Json(
        app.services
            .get::<SubtasksService>()
            .restore(&id, &actor)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/subtasks/{id}", patch(update).delete(remove))
        .route("/api/subtasks/{id}/move", post(move_to))
        .route("/api/subtasks/{id}/restore", post(restore))
}
