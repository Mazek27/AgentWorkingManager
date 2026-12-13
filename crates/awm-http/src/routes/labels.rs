//! REST routes of `/api/labels/{id}` (`http/routes/labels.ts`); list/create live under `/api/projects/{id}/labels`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::labels::LabelsService;
use awm_shared::model_a::{Label, UpdateLabelInput, validate_update_label_input};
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
) -> Result<Json<Label>, ApiError> {
    let input: UpdateLabelInput = parse_body(req, validate_update_label_input).await?;
    Ok(Json(
        app.services
            .get::<LabelsService>()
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
        .get::<LabelsService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/labels/{id}", patch(update).delete(remove))
}
