//! HTTP layer of the Rust server (replaces `packages/server/src/{app.ts,http/}`): the middleware stack, auth, CSRF /
//! origin guards, limits, error mapping and the static web UI. Route groups live in `routes/` (one file each).
//!
//! # Middleware order (security relevant: it is part of the behaviour; `app.ts` is the specification)
//!
//! Outermost first. Every layer that is path-scoped in Node (`/api/*`, `/mcp`, `/metrics`) checks the path itself.
//!
//! 1. `request_id`: first of all, so every answer (Host guard 403, 401, 429) carries `x-request-id`.
//! 2. `access_log`, then `metrics::observe` (timing for `awm_http_request_duration_seconds`, handler panics -> 500).
//! 3. `client_middleware`: client IP and `X-Forwarded-Proto` through the trusted proxies (Node: `protoMiddleware`, and the
//!    one client resolution shared by the auth guard, the limiters and the cookie `Secure` flag).
//! 4. `host_guard`: allowed `Host` only (403 `Forbidden host`).
//! 5. `secure_headers`: CSP, frame-ancestors, nosniff, ... on everything past the Host guard.
//! 6. `cors` on `/api/*` (answers a preflight).
//! 7. `origin_guard` on `/api/*` and `/mcp`: unsafe methods and WebSocket upgrades with a foreign `Origin` are 403.
//! 8. `rate_limit`: after the Host / Origin guards (a forbidden request costs no budget), before auth (401s, i.e. token
//!    guessing, and `POST /api/auth` count against the window). Groups invite, device, api, mcp.
//! 9. `body_limit` on `/api/*` and `/mcp`.
//! 10. `auth_guard` on `/api/*` and `/mcp` (after the origin guard, so a cross-site `POST /api/auth` is still refused)
//!     and `metrics_guard` on `/metrics`.
//! 11. `agent_credentials_middleware` (after the auth guard, which splits a Bearer agent credential).
//! 12. `project_access_guard` on `/api/*` (after the auth guard, which sets the user).
//! 13. Routes: `/api/health`, `/api/auth`, devices / forward-auth, the groups of `routes/`, the portal routes at the root,
//!     then the fallback: static web UI / SPA, JSON 404.
//!
//! Not in this crate yet (other tickets): `/api/health/details`, `/api/meta`. `/mcp` lives in `mcp/`.

pub mod actor;
pub mod agent_credentials;
pub mod auth;
pub mod client_ip;
pub mod cookies;
pub mod csrf;
pub mod devices;
pub mod errors;
pub mod health;
pub mod limits;
pub mod mcp;
pub mod metrics;
pub mod original_time;
pub mod project_access;
pub mod request_id;
pub mod routes;
pub mod runtimes;
pub mod static_files;
pub mod validate;

pub use errors::ApiError;
pub use request_id::{REQUEST_ID_HEADER, RequestId};

use auth::{Digest32, digest};
use awm_core::auth::config::AuthConfig;
use awm_core::auth::devices_config::DeviceConfig;
use awm_core::config::{AgentAuthMode, Config, Limits};
use awm_core::error_capture::ErrorCapture;
use awm_core::metrics::AppMetrics;
use awm_core::net::IfaceAddr;
use awm_core::services::Services;
use axum::Router;
use axum::middleware::{self, from_fn, from_fn_with_state};
use client_ip::ProxyConfig;
use csrf::OriginAllowlist;
use limits::RateLimiters;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use tower::ServiceBuilder;

/// `/api` and everything under it (Hono `/api/*` also matches `/api`).
pub fn is_api_path(p: &str) -> bool {
    p == "/api" || p.starts_with("/api/")
}

/// What `createApp` takes besides the services (`CreateAppOptions`).
pub struct AppOptions {
    /// Token authentication for `/api` and `/mcp` (`AuthConfig::off()` = none).
    pub auth: AuthConfig,
    /// `AWM_TRUST_PROXY` / `AWM_LOCAL_PEERS`.
    pub proxy: ProxyConfig,
    /// `AWM_DEVICE_PORTAL` / `AWM_DEVICE_DOMAINS` / `AWM_DEVICE_ADMIN_IPS`.
    pub devices: DeviceConfig,
    /// Directory with the built web UI (`None` = the "UI not built" page).
    pub static_dir: Option<PathBuf>,
    /// Interface addresses for a wildcard bind (their IP literals join the Host allowlist). The Rust server cannot list
    /// them without `libc`: the boot ticket fills it, or `AWM_ALLOWED_HOSTS` covers the names.
    pub interfaces: Vec<IfaceAddr>,
    /// Clock of the rate limiter in ms (`None` = the system clock); injectable for tests.
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

impl Default for AppOptions {
    fn default() -> Self {
        Self {
            auth: AuthConfig::off(),
            proxy: ProxyConfig::default(),
            devices: DeviceConfig::default(),
            static_dir: None,
            interfaces: Vec::new(),
            now: None,
        }
    }
}

/// Shared state of the handlers and guards.
pub struct AppState {
    pub services: Arc<Services>,
    pub auth: AuthConfig,
    /// SHA-256 of the server token (`None` = no token required).
    pub auth_digest: Option<Digest32>,
    /// SHA-256 of `AWM_METRICS_TOKEN`.
    pub metrics_digest: Option<Digest32>,
    pub proxy: ProxyConfig,
    /// The listener speaks HTTPS itself (`--tls-cert` / `--tls-key`).
    pub tls: bool,
    pub limits: Limits,
    pub rate: Option<RateLimiters>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub origins: OriginAllowlist,
    pub devices_cfg: DeviceConfig,
    pub static_dir: Option<PathBuf>,
    pub ws_enabled: bool,
    /// The `/api/ws` hub (sockets, resume buffer); `router` gives it the finished app for `req` reads.
    pub ws: Arc<routes::ws::WsHub>,
    pub email_enabled: bool,
    pub agent_auth: AgentAuthMode,
    /// Set after SIGTERM: `GET /api/health?ready=1` answers 503 `draining` (CONTRACT "Graceful shutdown").
    pub draining: AtomicBool,
    /// Prometheus state (`GET /metrics`) and the capture of unhandled errors (`/api/health/details`).
    pub metrics: Arc<AppMetrics>,
    pub errors: Arc<ErrorCapture>,
    /// Dispatcher / mail / push / GitHub client that boot wires after the app is built (`runtimes.rs`).
    pub runtimes: runtimes::Runtimes,
}

impl AppState {
    pub fn new(services: Arc<Services>, cfg: &Config, o: AppOptions) -> Self {
        let metrics = Arc::new(AppMetrics::new());
        metrics.set_db_path(Some(cfg.db_path.clone()));
        // `awm_agent_auth_total`: every agent-auth outcome (app.ts `services.agentAuth.onOutcome`). The unsubscribe
        // function is dropped on purpose: the listener lives as long as the services.
        let m = metrics.clone();
        let _ = services
            .get::<awm_core::services::agent_auth::AgentAuthService>()
            .on_outcome(move |o| {
                if let Ok(serde_json::Value::String(s)) = serde_json::to_value(o) {
                    m.record_agent_auth(&s);
                }
            });
        let ws = routes::ws::WsHub::new(services.clone());
        let hub = ws.clone();
        metrics.set_ws_clients(move || hub.size() as i64);
        let extra = csrf::extra_hosts(Some(&cfg.host), &o.interfaces, &cfg.allowed_hosts);
        Self {
            services,
            auth_digest: o.auth.token.as_deref().map(digest),
            auth: o.auth,
            metrics_digest: cfg.metrics_token.as_deref().map(digest),
            proxy: o.proxy,
            tls: cfg.tls.is_some(),
            rate: (cfg.limits.rate_limit > 0).then(|| RateLimiters::new(&cfg.limits)),
            limits: cfg.limits.clone(),
            now: o.now.unwrap_or_else(|| {
                Arc::new(|| {
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_millis() as i64)
                })
            }),
            origins: OriginAllowlist::new(cfg.port, &extra),
            devices_cfg: o.devices,
            static_dir: o.static_dir,
            ws_enabled: cfg.ws_enabled,
            ws,
            email_enabled: cfg.email_enabled,
            agent_auth: cfg.agent_auth,
            draining: AtomicBool::new(false),
            errors: Arc::new(ErrorCapture::with_metrics(metrics.clone())),
            runtimes: runtimes::Runtimes::new(cfg.db_path.clone()),
            metrics,
        }
    }
}

/// Hono answers 404 for a path with no route for the method; axum answers 405 + `Allow`.
async fn wrong_method_is_404(
    req: axum::extract::Request,
    next: middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    // `/mcp` answers its own 405 (JSON-RPC error body, `Allow: POST`) like the Node server.
    let own_405 = req.uri().path() == "/mcp";
    let res = next.run(req).await;
    if !own_405 && res.status() == axum::http::StatusCode::METHOD_NOT_ALLOWED {
        errors::not_found().into_response()
    } else {
        res
    }
}

/// The whole app: the routes, wrapped (as a service, so that no layer runs inside axum's own method routing) by the
/// middleware stack of the module doc, outermost first.
pub fn router(state: Arc<AppState>) -> Router {
    let s = || state.clone();
    let routes = Router::new()
        .merge(health::routes())
        .merge(auth::routes())
        .merge(devices::routes())
        .merge(metrics::routes())
        .merge(routes::routes())
        .merge(devices::portal_routes())
        .fallback(static_files::fallback)
        .layer(from_fn(metrics::record_route))
        .with_state(state.clone());
    let stack = ServiceBuilder::new()
        .layer(from_fn(request_id::request_id))
        .layer(from_fn(request_id::access_log))
        .layer(from_fn_with_state(s(), metrics::observe))
        .layer(from_fn_with_state(s(), client_ip::client_middleware))
        .layer(from_fn_with_state(s(), csrf::host_guard))
        .layer(from_fn(csrf::secure_headers))
        .layer(from_fn(csrf::cors))
        .layer(from_fn_with_state(s(), csrf::origin_guard))
        .layer(from_fn_with_state(s(), limits::rate_limit))
        .layer(from_fn_with_state(s(), limits::body_limit))
        .layer(from_fn_with_state(s(), auth::auth_guard))
        .layer(from_fn_with_state(s(), auth::metrics_guard))
        .layer(from_fn(agent_credentials::agent_credentials_middleware))
        .layer(from_fn_with_state(
            s(),
            project_access::project_access_guard,
        ))
        .layer(from_fn(wrong_method_is_404))
        .service(routes);
    let app = Router::new().fallback_service(stack);
    state.ws.set_app(app.clone());
    app
}

#[cfg(test)]
mod tests;
