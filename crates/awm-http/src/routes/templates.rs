//! REST routes of `/api/templates/{id}` (`http/routes/templates.ts`); list/create live under `/api/projects/{id}/templates`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::templates::TemplatesService;
use awm_shared::model_b::{UpdateTemplateInput, validate_update_template_input};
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
) -> Result<Json<serde_json::Value>, ApiError> {
    let input: UpdateTemplateInput = parse_body(req, validate_update_template_input).await?;
    let t = app
        .services
        .get::<TemplatesService>()
        .update(&id, input, &actor)
        .await?;
    Ok(Json(crate::routes::project_config::template_json(&t)))
}

async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<TemplatesService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/templates/{id}", patch(update).delete(remove))
}
