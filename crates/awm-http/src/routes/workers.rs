//! REST routes of `workers` (`http/routes/workers.ts`, CONTRACT "Workers"): `awm worker` slots register, open runs and
//! report their exit; `/api/worker-runs/:id` updates a run. Worker routes act as the worker itself.

use super::projects::{no_check, query};
use crate::AppState;
use crate::actor::{AGENT_HEADER, header_agent_id, verify_acting_agent};
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessService, VisibleProjects};
use awm_core::services::workers::WorkersService;
use awm_shared::model_c::{
    RegisterWorkerInput, RegisterWorkerResult, StartWorkerRunInput, UpdateWorkerRunInput, Worker,
    WorkerRun, WorkerStoppedInput, WorkersQuery, validate_register_worker_input,
    validate_start_worker_run_input, validate_update_worker_run_input,
    validate_worker_stopped_input,
};
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// The header must name `agent_id` (409 otherwise) and the agent is verified (CONTRACT "Agent credentials").
async fn assert_self(app: &AppState, parts: &Parts, agent_id: &str) -> Result<(), ApiError> {
    if header_agent_id(&parts.headers).as_deref() != Some(agent_id) {
        return Err(AwmError::Conflict(format!(
            "Worker routes require {AGENT_HEADER} to be the worker agent ({agent_id})"
        ))
        .into());
    }
    verify_acting_agent(app, parts, agent_id).await
}

/// `GET /api/workers`: workers of the projects the caller sees (`?projectId=` narrows; `includeStopped=true`).
async fn list(State(app): App, RawQuery(q): RawQuery) -> Result<Json<Vec<Worker>>, ApiError> {
    let q: WorkersQuery = query(q.as_deref(), &[], &["includeStopped"], no_check)?;
    let access = app.services.get::<AccessService>();
    let pool = app.services.ctx().db.pool().clone();
    if let Some(p) = &q.project_id {
        let mut c = pool.acquire().await.map_err(AwmError::from)?;
        access.assert_project(&mut c, p, None).await?;
    }
    let rows = app.services.get::<WorkersService>().list(&q).await?;
    let mut c = pool.acquire().await.map_err(AwmError::from)?;
    let visible = access.visible_project_ids(&mut c, None).await?;
    let rows = match visible {
        VisibleProjects::All => rows,
        v => rows
            .into_iter()
            .filter(|w| v.is_visible(&w.project_id))
            .collect(),
    };
    Ok(Json(rows))
}

/// `POST /api/workers/register`: 404 unknown label, 403 hidden project.
async fn register(State(app): App, req: Request) -> Result<Json<RegisterWorkerResult>, ApiError> {
    let input: RegisterWorkerInput = parse_body(req, validate_register_worker_input).await?;
    Ok(Json(
        app.services.get::<WorkersService>().register(input).await?,
    ))
}

/// `POST /api/workers/:agentId/stopped` (204).
async fn stopped(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<StatusCode, ApiError> {
    assert_self(&app, &parts, &id).await?;
    let input: WorkerStoppedInput = parse_body(req, validate_worker_stopped_input).await?;
    app.services
        .get::<WorkersService>()
        .stopped(&id, &input.reason)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/workers/:agentId/runs` (201): opens a run on a task the worker holds.
async fn start_run(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<(StatusCode, Json<WorkerRun>), ApiError> {
    assert_self(&app, &parts, &id).await?;
    let input: StartWorkerRunInput = parse_body(req, validate_start_worker_run_input).await?;
    let run = app
        .services
        .get::<WorkersService>()
        .start_run(&id, input)
        .await?;
    Ok((StatusCode::CREATED, Json(run)))
}

/// `PATCH /api/worker-runs/:id`: 400 invalid / empty body, 404 unknown run, 409 finished run or not the run's agent.
async fn update_run(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<WorkerRun>, ApiError> {
    let input: UpdateWorkerRunInput = parse_body(req, validate_update_worker_run_input).await?;
    let agent_id = header_agent_id(&parts.headers);
    if let Some(a) = &agent_id {
        verify_acting_agent(&app, &parts, a).await?;
    }
    Ok(Json(
        app.services
            .get::<WorkersService>()
            .update_run(&id, input, agent_id.as_deref())
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/workers", get(list))
        .route("/api/workers/register", post(register))
        .route("/api/workers/{agent_id}/stopped", post(stopped))
        .route("/api/workers/{agent_id}/runs", post(start_run))
        .route("/api/worker-runs/{id}", patch(update_run))
}
