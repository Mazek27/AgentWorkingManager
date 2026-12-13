//! REST routes of `/api/schedules/{id}` (`http/routes/schedules.ts`); list/create live under `/api/projects/{id}/schedules`.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::schedules::SchedulesService;
use awm_shared::model_b::{
    Schedule, ScheduleRunResult, UpdateScheduleInput, validate_update_schedule_input,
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
) -> Result<Json<Schedule>, ApiError> {
    let input: UpdateScheduleInput = parse_body(req, |v: &UpdateScheduleInput| {
        validate_update_schedule_input(v)?;
        crate::routes::project_config::check_cron_tz(v.cron.as_deref(), v.timezone.as_deref())
    })
    .await?;
    Ok(Json(
        app.services
            .get::<SchedulesService>()
            .update(&id, input, &actor)
            .await?,
    ))
}

/// "Run now": creates the task at once; `nextRunAt` is unchanged.
async fn run(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ScheduleRunResult>), ApiError> {
    let out = app
        .services
        .get::<SchedulesService>()
        .run_now(&id, &actor)
        .await?;
    Ok((StatusCode::CREATED, Json(out)))
}

async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<SchedulesService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/schedules/{id}", patch(update).delete(remove))
        .route("/api/schedules/{id}/run", post(run))
}
