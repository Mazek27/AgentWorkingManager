//! DNS-rebinding / CSRF guards, security headers and CORS (`http/csrf.ts` plus the `secureHeaders` / `cors` calls of
//! `app.ts`), all on a static allowlist (never derived from the request itself).

use crate::AppState;
use crate::errors::json_error;
use crate::is_api_path;
use awm_core::net::{IfaceAddr, interface_hosts, is_loopback_host, is_wildcard_host};
use axum::extract::{Request, State};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use std::collections::HashSet;
use std::sync::Arc;

/// The Vite dev server is trusted outside production (the Node Docker image sets `NODE_ENV=production`). The Rust
/// server is always "production": no dev origins.
pub const DEV_ORIGINS: [&str; 0] = [];

/// The allowed `Host` values and `Origin`s.
#[derive(Debug, Clone, Default)]
pub struct OriginAllowlist {
    pub hosts: HashSet<String>,
    pub origins: HashSet<String>,
}

impl OriginAllowlist {
    /// `localhost`, `127.0.0.1`, `[::1]` plus `extra_hosts`, each bare and with `:port`.
    pub fn new(port: u16, extra_hosts: &[String]) -> Self {
        let mut hosts = HashSet::new();
        for h in ["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .map(|h| h.to_string())
            .chain(extra_hosts.iter().map(|h| h.to_lowercase()))
        {
            hosts.insert(format!("{h}:{port}"));
            hosts.insert(h);
        }
        let origins = hosts
            .iter()
            .flat_map(|h| [format!("http://{h}"), format!("https://{h}")])
            .collect();
        Self { hosts, origins }
    }
}

/// Extra allowed hosts of a bind address (`app.ts`): a wildcard bind adds the machine's interface address literals, a
/// specific non-loopback bind itself; then `AWM_ALLOWED_HOSTS`.
pub fn extra_hosts(
    bind_host: Option<&str>,
    interfaces: &[IfaceAddr],
    allowed_hosts: &[String],
) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(b) = bind_host.map(str::to_lowercase) {
        if is_wildcard_host(&b) {
            out.extend(interface_hosts(interfaces));
        } else if !is_loopback_host(&b) {
            out.push(if b.contains(':') && !b.starts_with('[') {
                format!("[{b}]")
            } else {
                b
            });
        }
    }
    out.extend(allowed_hosts.iter().cloned());
    out
}

/// Every request must carry an allowed `Host` header.
pub async fn host_guard(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_lowercase);
    match host {
        Some(h) if app.origins.hosts.contains(&h) => next.run(req).await,
        _ => json_error(StatusCode::FORBIDDEN, "Forbidden host"),
    }
}

/// True for the `Upgrade` header of a WebSocket handshake.
pub fn is_websocket_upgrade(req: &Request) -> bool {
    req.headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

/// State-changing requests and WebSocket upgrades with an `Origin` header must come from an allowed host. Requests
/// without `Origin` (curl, MCP clients) pass. Mounted on `/api/*` and `/mcp`.
pub async fn origin_guard(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if !(is_api_path(req.uri().path()) || req.uri().path() == "/mcp") {
        return next.run(req).await;
    }
    let unsafe_method = matches!(
        *req.method(),
        Method::POST | Method::PATCH | Method::PUT | Method::DELETE
    );
    if !unsafe_method && !is_websocket_upgrade(&req) {
        return next.run(req).await;
    }
    match req
        .headers()
        .get(header::ORIGIN)
        .map(|v| v.to_str().map(str::to_lowercase))
    {
        None => next.run(req).await,
        Some(Ok(o)) if app.origins.origins.contains(&o) => next.run(req).await,
        Some(_) => json_error(StatusCode::FORBIDDEN, "Forbidden origin"),
    }
}

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; \
connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const SECURE_HEADERS: [(&str, &str); 11] = [
    ("content-security-policy", CSP),
    ("cross-origin-opener-policy", "same-origin"),
    ("cross-origin-resource-policy", "same-origin"),
    ("origin-agent-cluster", "?1"),
    ("referrer-policy", "no-referrer"),
    ("x-content-type-options", "nosniff"),
    ("x-dns-prefetch-control", "off"),
    ("x-download-options", "noopen"),
    ("x-frame-options", "SAMEORIGIN"),
    ("x-permitted-cross-domain-policies", "none"),
    ("x-xss-protection", "0"),
];

/// Security headers on every answer past the Host guard. HSTS stays off: the board is often served over plain http on a
/// LAN. `style-src` needs `'unsafe-inline'` for style attributes.
pub async fn secure_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    for (k, v) in SECURE_HEADERS {
        res.headers_mut()
            .insert(HeaderName::from_static(k), HeaderValue::from_static(v));
    }
    res
}

/// `cors({ origin: DEV_ORIGINS, allowMethods, exposeHeaders: ['x-request-id'] })` on `/api/*`: with no dev origin no
/// `Access-Control-Allow-Origin` is ever sent, a preflight is answered 204.
pub async fn cors(req: Request, next: Next) -> Response {
    if !is_api_path(req.uri().path()) {
        return next.run(req).await;
    }
    let preflight = req.method() == Method::OPTIONS;
    let mut res = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    h.append(header::VARY, HeaderValue::from_static("Origin"));
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("x-request-id"),
    );
    if preflight {
        h.insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET,POST,PUT,PATCH,DELETE,OPTIONS"),
        );
    }
    res
}
