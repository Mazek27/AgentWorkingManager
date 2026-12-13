//! REST routes of `/api/milestones/{id}` (`http/routes/milestones.ts`); list/create live under `/api/projects/{id}/milestones`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::milestones::MilestonesService;
use awm_shared::model_b::{
    MilestoneForecast, UpdateMilestoneInput, validate_update_milestone_input,
};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::routing::{get, patch};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<serde_json::Value>, ApiError> {
    let input: UpdateMilestoneInput = parse_body(req, validate_update_milestone_input).await?;
    let m = app
        .services
        .get::<MilestonesService>()
        .update(&id, input, &actor)
        .await?;
    Ok(Json(crate::routes::project_config::milestone_json(&m)))
}

/// Burn-down + ETA + risk (CONTRACT "Milestone forecast"); read-only.
async fn forecast(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<MilestoneForecast>, ApiError> {
    Ok(Json(
        app.services
            .get::<MilestonesService>()
            .forecast(&id, None)
            .await?,
    ))
}

async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<MilestonesService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/milestones/{id}", patch(update).delete(remove))
        .route("/api/milestones/{id}/forecast", get(forecast))
}
