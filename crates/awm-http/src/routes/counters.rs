//! REST routes of `counters` (`http/routes/counters.ts`, CONTRACT "Number reservations"): `/api/projects/:id/counters...`
//! and `/reservations/:rid/release`. Reserve / release act as the agent named by `x-awm-agent-id` when valid, else as the
//! UI user; viewers are refused for writes by the auth guard.

use super::projects::no_check;
use crate::AppState;
use crate::actor::{AGENT_HEADER, ActingAgent};
use crate::auth::can_manage_users;
use crate::errors::ApiError;
use crate::validate::{parse_body, percent_decode};
use awm_core::errors::AwmError;
use awm_core::services::counters::CountersService;
use awm_core::services::projects::ProjectsService;
use awm_core::services::tasks::TasksService;
use awm_shared::model_d::{
    CounterBump, CounterState, ListReservationsResult, ReleaseReservationResult,
    ReserveNumberInput, ReserveNumberResult, validate_counter_name,
};
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::HeaderMap;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use std::sync::Arc;

type App = State<Arc<AppState>>;

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ReserveBody {
    task_id: String,
    #[serde(default)]
    floor: Option<String>,
    #[serde(default)]
    bump: Option<CounterBump>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    count: Option<u32>,
}

fn invalid(msg: String) -> ApiError {
    AwmError::InvalidInput(msg).into()
}

/// `c.req.query(key)`: the first value of the key (an empty value stays a value).
fn raw_param(query: Option<&str>, key: &str) -> Option<String> {
    query?
        .split('&')
        .map(|p| p.split_once('=').unwrap_or((p, "")))
        .find(|(k, _)| percent_decode(k, true) == key)
        .map(|(_, v)| percent_decode(v, true))
}

/// `GET /api/projects/:id/counters?counter=&includeReleased=`.
async fn list(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<ListReservationsResult>, ApiError> {
    app.services.get::<ProjectsService>().must_get(&id).await?;
    let counter = raw_param(q.as_deref(), "counter");
    if let Some(c) = &counter {
        validate_counter_name(c).map_err(|_| invalid(format!("Invalid counter name \"{c}\"")))?;
    }
    let released =
        raw_param(q.as_deref(), "includeReleased").is_some_and(|v| v == "1" || v == "true");
    Ok(Json(
        app.services
            .get::<CountersService>()
            .list(&id, counter.as_deref(), released)
            .await?,
    ))
}

/// `POST /api/projects/:id/counters/:name/reserve`.
async fn reserve(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, name)): Path<(String, String)>,
    req: Request,
) -> Result<Json<ReserveNumberResult>, ApiError> {
    app.services.get::<ProjectsService>().must_get(&id).await?;
    validate_counter_name(&name)
        .map_err(|_| invalid(format!("Invalid counter name \"{name}\"")))?;
    let b: ReserveBody = parse_body(req, no_check).await?;
    let task = app
        .services
        .get::<TasksService>()
        .find_ref(&b.task_id)
        .await?
        .ok_or_else(|| AwmError::not_found("Task", &b.task_id, None))?;
    if task.project_id != id {
        return Err(invalid("The task belongs to another project".into()));
    }
    let input = ReserveNumberInput {
        counter: name,
        task_id: b.task_id,
        floor: b.floor,
        bump: b.bump,
        note: b.note,
        count: b.count,
    };
    Ok(Json(
        app.services
            .get::<CountersService>()
            .reserve(&actor, input)
            .await?,
    ))
}

/// `POST /api/projects/:id/reservations/:rid/release`.
async fn release(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, rid)): Path<(String, String)>,
) -> Result<Json<ReleaseReservationResult>, ApiError> {
    app.services.get::<ProjectsService>().must_get(&id).await?;
    let svc = app.services.get::<CountersService>();
    if svc.get(&rid).await?.is_none_or(|r| r.project_id != id) {
        return Err(AwmError::not_found("Reservation", &rid, None).into());
    }
    Ok(Json(svc.release(&actor, &rid).await?))
}

#[derive(Deserialize, schemars::JsonSchema)]
struct FloorBody {
    floor: String,
}

/// `PATCH /api/projects/:id/counters/:name` `{floor}`: sets the floor exactly (may lower it). UI admins only, never
/// with an agent header.
async fn set_floor(
    State(app): App,
    headers: HeaderMap,
    Path((id, name)): Path<(String, String)>,
    req: Request,
) -> Result<Json<CounterState>, ApiError> {
    app.services.get::<ProjectsService>().must_get(&id).await?;
    if headers.contains_key(AGENT_HEADER) || !can_manage_users() {
        return Err(AwmError::Forbidden("Only an admin can set a counter floor".into()).into());
    }
    validate_counter_name(&name)
        .map_err(|_| invalid(format!("Invalid counter name \"{name}\"")))?;
    let b: FloorBody = parse_body(req, no_check).await?;
    Ok(Json(
        app.services
            .get::<CountersService>()
            .set_floor(&id, &name, &b.floor)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects/{id}/counters", get(list))
        .route("/api/projects/{id}/counters/{name}", patch(set_floor))
        .route("/api/projects/{id}/counters/{name}/reserve", post(reserve))
        .route(
            "/api/projects/{id}/reservations/{rid}/release",
            post(release),
        )
}
