//! HTTP layer of the Rust server (replaces `packages/server/src/{app.ts,http/}`). Skeleton: `GET /api/health`, the request
//! id middleware (`http/request-id.ts`) and the domain error to response mapping (`http/errors.ts`).

use awm_core::config::{AgentAuthMode, Config};
use awm_core::errors::AwmError;
use awm_core::{PROTOCOL_VERSION, util::SERVER_VERSION};
use axum::extract::{Request, State};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

pub const REQUEST_ID_HEADER: &str = "x-request-id";

/// Shared state of the handlers.
pub struct AppState {
    pub ws_enabled: bool,
    pub email_enabled: bool,
    pub agent_auth: AgentAuthMode,
    /// Set after SIGTERM: `GET /api/health?ready=1` answers 503 `draining` (CONTRACT "Graceful shutdown").
    pub draining: AtomicBool,
}

impl AppState {
    pub fn from_config(c: &Config) -> Self {
        Self {
            ws_enabled: c.ws_enabled,
            email_enabled: c.email_enabled,
            agent_auth: c.agent_auth,
            draining: AtomicBool::new(false),
        }
    }
}

/// A domain error as an HTTP response: `{ "error": message }` with the status of the error (+ `Retry-After` for 429).
pub struct ApiError(pub AwmError);

impl From<AwmError> for ApiError {
    fn from(e: AwmError) -> Self {
        Self(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut res = (status, Json(self.0.body())).into_response();
        if let AwmError::RateLimited {
            retry_after_sec, ..
        } = &self.0
        {
            res.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(*retry_after_sec));
        }
        res
    }
}

/// `{status, name, serverVersion, protocolVersion, features}` (`metaBody` + `healthRoutes`).
fn health_body(state: &AppState, status: &str) -> Value {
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
    })
}

async fn health(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let ready = req
        .uri()
        .query()
        .is_some_and(|q| q.split('&').any(|p| p == "ready=1"));
    let (code, status) = if ready && state.draining.load(Ordering::Relaxed) {
        (StatusCode::SERVICE_UNAVAILABLE, "draining")
    } else {
        (StatusCode::OK, "ok")
    };
    (
        code,
        [(header::CACHE_CONTROL, "no-store")],
        Json(health_body(&state, status)),
    )
        .into_response()
}

/// A sane incoming `x-request-id` (1..128 of `[A-Za-z0-9._-]`) is kept, anything else replaced by a fresh 16-char nanoid;
/// the id goes on the request extensions and on the response header.
fn sane_request_id(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Clone, Debug)]
pub struct RequestId(pub String);

async fn request_id(mut req: Request, next: Next) -> Response {
    let id = req
        .headers()
        .get(REQUEST_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|v| sane_request_id(v))
        .map_or_else(|| nanoid::nanoid!(16), str::to_string);
    req.extensions_mut().insert(RequestId(id.clone()));
    let mut res = next.run(req).await;
    if let Ok(v) = HeaderValue::from_str(&id) {
        res.headers_mut()
            .insert(HeaderName::from_static(REQUEST_ID_HEADER), v);
    }
    res
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .fallback(|| async { ApiError(AwmError::NotFound("Not found".into())) })
        .layer(middleware::from_fn(request_id))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use tower::ServiceExt;

    fn state() -> Arc<AppState> {
        Arc::new(AppState {
            ws_enabled: true,
            email_enabled: false,
            agent_auth: AgentAuthMode::Warn,
            draining: AtomicBool::new(false),
        })
    }

    async fn get_json(
        app: Router,
        uri: &str,
        rid: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut b = Request::builder().uri(uri);
        if let Some(r) = rid {
            b = b.header(REQUEST_ID_HEADER, r);
        }
        let res = app.oneshot(b.body(Body::empty()).unwrap()).await.unwrap();
        let (parts, body) = res.into_parts();
        let bytes = to_bytes(body, 1 << 20).await.unwrap();
        (
            parts.status,
            parts.headers,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn health_matches_the_node_body() {
        let (code, h, body) = get_json(router(state()), "/api/health", None).await;
        assert_eq!(code, 200);
        assert_eq!(h["cache-control"], "no-store");
        assert_eq!(
            body,
            json!({"status": "ok", "name": "awm", "serverVersion": "0.1.0", "protocolVersion": 52,
                   "features": {"ws": true, "wsReads": true, "email": false, "agentAuth": "warn"}})
        );
    }

    #[tokio::test]
    async fn draining_only_for_ready_probe() {
        let s = state();
        s.draining.store(true, Ordering::Relaxed);
        assert_eq!(
            get_json(router(s.clone()), "/api/health", None).await.0,
            200
        );
        let (code, _, body) = get_json(router(s), "/api/health?ready=1", None).await;
        assert_eq!(
            (code.as_u16(), body["status"].as_str()),
            (503, Some("draining"))
        );
    }

    #[tokio::test]
    async fn request_id_kept_or_replaced() {
        let (_, h, _) = get_json(router(state()), "/api/health", Some("abc.1_-")).await;
        assert_eq!(h[REQUEST_ID_HEADER], "abc.1_-");
        let (_, h, _) = get_json(router(state()), "/api/health", Some("bad id!")).await;
        assert_eq!(h[REQUEST_ID_HEADER].to_str().unwrap().len(), 16);
    }

    #[tokio::test]
    async fn unknown_route_and_error_mapping() {
        let (code, _, body) = get_json(router(state()), "/api/nope", None).await;
        assert_eq!((code.as_u16(), body), (404, json!({"error": "Not found"})));
        let res = ApiError(AwmError::RateLimited {
            message: "slow".into(),
            retry_after_sec: 7,
        })
        .into_response();
        assert_eq!(
            (
                res.status().as_u16(),
                res.headers()["retry-after"].to_str().unwrap()
            ),
            (429, "7")
        );
        assert_eq!(
            ApiError(AwmError::upstream("x"))
                .into_response()
                .status()
                .as_u16(),
            502
        );
    }
}
