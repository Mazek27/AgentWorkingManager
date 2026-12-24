//! `GET /api/health` (`healthRoutes` + `metaBody` of `routes/meta.ts`): unauthenticated, rate-limit-exempt liveness /
//! readiness probe, never cached. `?ready=1` answers 503 `draining` while the server drains before shutting down (CONTRACT
//! "Graceful shutdown") and 503 `database` when `SELECT 1` fails. `embeddings` is the public part (`enabled`, `ready`); the Rust server has no embeddings (ADR-8),
//! so it is the shape a Node server with `AWM_EMBED=off` answers.
//!
//! Not here yet: `/api/health/details` and `/api/meta` (authenticated, the meta route ticket).

use crate::AppState;
use awm_core::{PROTOCOL_VERSION, util::SERVER_VERSION};
use awm_shared::model_a::DbPool;
use awm_shared::model_d::ServerEvent;
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// The PostgreSQL pool of this instance; `None` on SQLite.
pub fn pool_stats(db: &awm_db::Db<ServerEvent>) -> Option<DbPool> {
    db.pool().pg().map(|p| DbPool {
        size: p.size().into(),
        idle: p.num_idle() as i64,
        max: p.options().get_max_connections().into(),
    })
}

/// `{status, name, serverVersion, protocolVersion, features, embeddings}`.
pub fn health_body(state: &AppState, status: &str) -> Value {
    json!({
        "status": status,
        "name": "awm",
        "serverVersion": SERVER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "features": {
            "ws": state.ws_enabled,
            "wsReads": state.ws_enabled,
            "email": state.email_enabled,
            "agentAuth": state.agent_auth.as_str(),
        },
        "embeddings": { "enabled": false, "ready": false },
    })
}

async fn health(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let ready = req
        .uri()
        .query()
        .is_some_and(|q| q.split('&').any(|p| p == "ready=1"));
    let (code, status) = if ready && state.draining.load(Ordering::Relaxed) {
        (StatusCode::SERVICE_UNAVAILABLE, "draining")
    } else if ready
        && awm_db::query("SELECT 1")
            .execute(state.services.ctx().db.pool())
            .await
            .is_err()
    {
        (StatusCode::SERVICE_UNAVAILABLE, "database")
    } else {
        (StatusCode::OK, "ok")
    };
    let mut body = health_body(&state, status);
    if let Some(pool) = pool_stats(&state.services.ctx().db) {
        body["pool"] = json!(pool);
    }
    (code, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/health", get(health))
}
