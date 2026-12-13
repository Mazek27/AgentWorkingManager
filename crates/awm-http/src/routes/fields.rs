//! REST routes of `/api/fields/{id}` (`http/routes/fields.ts`); list/create live under `/api/projects/{id}/fields`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::fields::FieldsService;
use awm_shared::model_a::{CustomField, UpdateFieldInput, validate_update_field_input};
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
) -> Result<Json<CustomField>, ApiError> {
    let input: UpdateFieldInput = parse_body(req, validate_update_field_input).await?;
    Ok(Json(
        app.services
            .get::<FieldsService>()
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
        .get::<FieldsService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/fields/{id}", patch(update).delete(remove))
}
