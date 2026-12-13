//! REST routes of `/api/app-types/{id}` (`http/routes/app-types.ts`); list/create live under `/api/projects/{id}/app-types`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::app_types::AppTypesService;
use awm_shared::model_a::{AppType, UpdateAppTypeInput, validate_update_app_type_input};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::routing::patch;
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<AppType>, ApiError> {
    let input: UpdateAppTypeInput = parse_body(req, validate_update_app_type_input).await?;
    Ok(Json(
        app.services
            .get::<AppTypesService>()
            .update(&id, input, &actor)
            .await?,
    ))
}

async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<AppTypesService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/app-types/{id}", patch(update).delete(remove))
}
