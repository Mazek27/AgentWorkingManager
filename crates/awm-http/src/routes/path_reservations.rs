//! REST routes of `path-reservations` (`http/routes/path-reservations.ts`, CONTRACT "Path reservations"): the project
//! list. The per-task routes (`/api/tasks/:id/paths`) belong to the tasks group.

use crate::AppState;
use crate::errors::ApiError;
use awm_core::services::path_reservations::PathReservationsService;
use awm_core::services::projects::ProjectsService;
use awm_shared::model_d::PathReservation;
use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use std::sync::Arc;

/// `GET /api/projects/:id/paths`: the reservations of the project's open tasks.
async fn list(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<Vec<PathReservation>>, ApiError> {
    app.services.get::<ProjectsService>().must_get(&id).await?;
    Ok(Json(
        app.services
            .get::<PathReservationsService>()
            .list_for_project(&id, None)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/projects/{id}/paths", get(list))
}
