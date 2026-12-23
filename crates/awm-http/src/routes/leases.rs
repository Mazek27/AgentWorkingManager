//! REST routes of `leases` (`http/routes/leases.ts`, CONTRACT "Project leases"): `/api/projects/:id/leases...`. Acquire /
//! renew / release act as the agent named by `x-awm-agent-id` (required, of this project); force release is for UI admins.

use crate::AppState;
use crate::actor::{AGENT_HEADER, ActingAgent};
use crate::auth::can_manage_users;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::leases::{AbortSignal, AcquireOptions, LeasesService};
use awm_core::services::projects::ProjectsService;
use awm_shared::model_d::{
    AcquireLeaseInput, AcquireLeaseResult, LeaseState, ListLeasesResult, ReleaseLeaseInput,
    ReleaseLeaseResult, RenewLeaseInput, RenewLeaseResult, validate_acquire_lease,
    validate_lease_name, validate_release_lease, validate_renew_lease,
};
use axum::body::to_bytes;
use axum::extract::{Path, Request, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

type App = State<Arc<AppState>>;

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct AcquireBody {
    #[serde(default)]
    ttl_seconds: Option<u32>,
    #[serde(default)]
    wait: bool,
    #[serde(default)]
    timeout_sec: u32,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct RenewBody {
    #[serde(default)]
    ttl_seconds: Option<u32>,
    #[serde(default)]
    process_bound: Option<bool>,
    #[serde(default)]
    acquired_at: Option<String>,
}

fn invalid(msg: impl Into<String>) -> ApiError {
    AwmError::InvalidInput(msg.into()).into()
}

/// The lease name of the path (400 when it is not one).
fn name_of(raw: &str) -> Result<String, ApiError> {
    validate_lease_name(raw).map_err(|_| invalid(format!("Invalid lease name \"{raw}\"")))?;
    Ok(raw.to_string())
}

/// The acting agent: 400 when the header is missing / unknown or the agent belongs to another project.
async fn agent_of(app: &AppState, actor: &Actor, project_id: &str) -> Result<String, ApiError> {
    let Some(id) = &actor.agent_id else {
        return Err(invalid(format!(
            "Header {AGENT_HEADER} must name a registered agent"
        )));
    };
    let agent = app.services.get::<AgentsService>().get(id).await?;
    if agent.is_none_or(|a| a.project_id != project_id) {
        return Err(invalid("The agent belongs to another project"));
    }
    Ok(id.clone())
}

async fn project(app: &AppState, id: &str) -> Result<(), ApiError> {
    app.services.get::<ProjectsService>().must_get(id).await?;
    Ok(())
}

/// `GET /api/projects/:id/leases`.
async fn list(State(app): App, Path(id): Path<String>) -> Result<Json<ListLeasesResult>, ApiError> {
    project(&app, &id).await?;
    Ok(Json(app.services.get::<LeasesService>().list(&id).await?))
}

/// Ends a long-poll with the normal not-acquired result once the server drains (`AppState::draining`, set on SIGTERM
/// before the listener closes); a client that disconnects drops the handler future instead.
fn drain_signal(app: Arc<AppState>) -> AbortSignal {
    Box::pin(async move {
        while !app.draining.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
}

/// `POST /api/projects/:id/leases/:name/acquire` (`wait: true` long-polls up to `timeoutSec`).
async fn acquire(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, name)): Path<(String, String)>,
    req: Request,
) -> Result<Json<AcquireLeaseResult>, ApiError> {
    project(&app, &id).await?;
    let name = name_of(&name)?;
    let agent_id = agent_of(&app, &actor, &id).await?;
    let b: AcquireBody = parse_body(req, |_| Ok(())).await?;
    let input = AcquireLeaseInput {
        name,
        ttl_seconds: b.ttl_seconds,
        wait: b.wait,
        timeout_sec: b.timeout_sec,
        task_id: b.task_id,
        note: b.note,
    };
    validate_acquire_lease(&input).map_err(|e| ApiError::Validation(e.issues))?;
    let opts = AcquireOptions {
        signal: Some(drain_signal(app.clone())),
    };
    Ok(Json(
        app.services
            .get::<LeasesService>()
            .acquire(&agent_id, input, opts)
            .await?,
    ))
}

/// `POST /api/projects/:id/leases/:name/renew`.
async fn renew(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, name)): Path<(String, String)>,
    req: Request,
) -> Result<Json<RenewLeaseResult>, ApiError> {
    project(&app, &id).await?;
    let name = name_of(&name)?;
    let agent_id = agent_of(&app, &actor, &id).await?;
    let b: RenewBody = parse_body(req, |_| Ok(())).await?;
    let input = RenewLeaseInput {
        name,
        ttl_seconds: b.ttl_seconds,
        process_bound: b.process_bound,
        acquired_at: b.acquired_at,
    };
    validate_renew_lease(&input).map_err(|e| ApiError::Validation(e.issues))?;
    Ok(Json(
        app.services
            .get::<LeasesService>()
            .renew(&agent_id, input)
            .await?,
    ))
}

/// `POST /api/projects/:id/leases/:name/release` (the body is optional: older callers send none, so
/// anything without `acquiredAt` is ignored).
async fn release(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, name)): Path<(String, String)>,
    req: Request,
) -> Result<Json<ReleaseLeaseResult>, ApiError> {
    project(&app, &id).await?;
    let name = name_of(&name)?;
    let agent_id = agent_of(&app, &actor, &id).await?;
    let bytes = to_bytes(req.into_body(), usize::MAX)
        .await
        .map_err(|_| invalid("Unreadable body"))?;
    let raw: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let acquired_at = raw
        .get("acquiredAt")
        .map(|v| {
            let s = v.as_str().map(str::to_string);
            s.ok_or_else(|| invalid("acquiredAt must be a string"))
        })
        .transpose()?;
    let input = ReleaseLeaseInput { name, acquired_at };
    validate_release_lease(&input).map_err(|e| ApiError::Validation(e.issues))?;
    Ok(Json(
        app.services
            .get::<LeasesService>()
            .release(&agent_id, input)
            .await?,
    ))
}

/// `DELETE /api/projects/:id/leases/:name`: force release, UI admins only (never with an agent header).
async fn force_release(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    headers: HeaderMap,
    Path((id, name)): Path<(String, String)>,
) -> Result<Json<LeaseState>, ApiError> {
    project(&app, &id).await?;
    if headers.contains_key(AGENT_HEADER) || !can_manage_users() {
        return Err(AwmError::Forbidden("Only an admin can force-release a lease".into()).into());
    }
    Ok(Json(
        app.services
            .get::<LeasesService>()
            .force_release(&id, &name_of(&name)?, &actor)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects/{id}/leases", get(list))
        .route("/api/projects/{id}/leases/{name}/acquire", post(acquire))
        .route("/api/projects/{id}/leases/{name}/renew", post(renew))
        .route("/api/projects/{id}/leases/{name}/release", post(release))
        .route("/api/projects/{id}/leases/{name}", delete(force_release))
}
