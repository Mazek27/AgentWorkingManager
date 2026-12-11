//! Rate limiter groups and the body size cap (`http/limits.ts`, CONTRACT "Limits"); `0` turns a limit off.

use crate::client_ip::ClientInfo;
use crate::{AppState, is_api_path};
use awm_core::config::Limits;
use awm_shared::model_d::{DEVICE_RATE_LIMIT, DEVICE_RATE_WINDOW_MS};
use axum::Json;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Sweep expired entries every this many requests.
const SWEEP_EVERY: u32 = 1000;
/// Hard cap on tracked clients per limiter.
pub const MAX_RATE_KEYS: usize = 10_000;
/// Public invite routes: requests per IP per window (10 minutes).
pub const INVITE_RATE_LIMIT: u64 = 20;
pub const INVITE_RATE_WINDOW_MS: u64 = 10 * 60_000;

/// `Limits` of a server without any limit (tests, embedding).
pub fn no_limits() -> Limits {
    Limits {
        max_body_bytes: 0,
        import_max_bytes: 0,
        rate_limit: 0,
        rate_window_ms: 60_000,
        rate_limit_loopback: false,
    }
}

/// Effective body cap of `POST /api/projects/:id/import`: `max(max_body, import_max)`, `0` (either) = unlimited.
pub fn import_body_max(l: &Limits) -> u64 {
    if l.max_body_bytes == 0 || l.import_max_bytes == 0 {
        0
    } else {
        l.max_body_bytes.max(l.import_max_bytes)
    }
}

/// One startup line describing the limits (`limitsLogLine`).
pub fn limits_log_line(l: &Limits) -> String {
    let import = import_body_max(l);
    let body = if l.max_body_bytes > 0 {
        format!("body <= {} bytes", l.max_body_bytes)
    } else {
        "body unlimited".into()
    } + &if import != l.max_body_bytes {
        format!(
            " (import {})",
            if import > 0 {
                format!("<= {import} bytes")
            } else {
                "unlimited".into()
            }
        )
    } else {
        String::new()
    };
    let rate = if l.rate_limit > 0 {
        format!(
            "{} requests / {} s per IP for /api and /mcp each{}",
            l.rate_limit,
            l.rate_window_ms / 1000,
            if l.rate_limit_loopback {
                ""
            } else {
                " (loopback exempt)"
            }
        )
    } else {
        "rate unlimited".into()
    };
    format!("limits: {body}, {rate}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Api,
    Mcp,
    Invite,
    Device,
}

/// Fixed-window per-IP limiter; one instance per group so the groups count separately.
pub struct RateLimiter {
    pub group: Group,
    limit: u64,
    window_ms: i64,
    #[allow(clippy::type_complexity)]
    windows: Mutex<(u32, HashMap<String, (i64, u64)>)>,
}

/// Outcome of counting one request.
struct Counted {
    limit: u64,
    remaining: u64,
    reset_sec: u64,
    over: bool,
}

impl RateLimiter {
    pub fn new(group: Group, limit: u64, window_ms: u64) -> Self {
        Self {
            group,
            limit,
            window_ms: window_ms as i64,
            windows: Mutex::new((0, HashMap::new())),
        }
    }

    /// Number of tracked clients (for tests).
    pub fn size(&self) -> usize {
        self.windows
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .len()
    }

    fn count(&self, ip: &str, t: i64) -> Counted {
        let mut g = self.windows.lock().unwrap_or_else(|p| p.into_inner());
        let window_ms = self.window_ms;
        let sweep =
            |m: &mut HashMap<String, (i64, u64)>| m.retain(|_, (start, _)| t < *start + window_ms);
        g.0 += 1;
        if g.0 >= SWEEP_EVERY {
            g.0 = 0;
            sweep(&mut g.1);
        }
        if g.1.get(ip).is_some_and(|(start, _)| t >= start + window_ms) {
            g.1.remove(ip);
        }
        if !g.1.contains_key(ip) && g.1.len() >= MAX_RATE_KEYS {
            sweep(&mut g.1);
            // still full: drop the oldest windows
            while g.1.len() >= MAX_RATE_KEYS {
                let Some(oldest) =
                    g.1.iter()
                        .min_by_key(|(_, (s, _))| *s)
                        .map(|(k, _)| k.clone())
                else {
                    break;
                };
                g.1.remove(&oldest);
            }
        }
        let w = g.1.entry(ip.to_string()).or_insert((t, 0));
        w.1 += 1;
        let reset_sec = (((w.0 + window_ms - t) as f64 / 1000.0).ceil() as i64).max(1) as u64;
        Counted {
            limit: self.limit,
            remaining: self.limit.saturating_sub(w.1),
            reset_sec,
            over: w.1 > self.limit,
        }
    }
}

/// The four limiters (`None` in `AppState` when `AWM_RATE_LIMIT=0`).
pub struct RateLimiters {
    pub invite: RateLimiter,
    pub device: RateLimiter,
    pub api: RateLimiter,
    pub mcp: RateLimiter,
}

impl RateLimiters {
    pub fn new(l: &Limits) -> Self {
        Self {
            invite: RateLimiter::new(Group::Invite, INVITE_RATE_LIMIT, INVITE_RATE_WINDOW_MS),
            device: RateLimiter::new(
                Group::Device,
                DEVICE_RATE_LIMIT as u64,
                DEVICE_RATE_WINDOW_MS,
            ),
            api: RateLimiter::new(Group::Api, l.rate_limit, l.rate_window_ms),
            mcp: RateLimiter::new(Group::Mcp, l.rate_limit, l.rate_window_ms),
        }
    }
}

/// `GET /api/invites/:token` (preview) and `POST /api/invites/:token/accept`; list / create are not public.
pub fn is_public_invite_request(method: &Method, path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/invites/") else {
        return false;
    };
    let seg: Vec<&str> = rest.split('/').collect();
    match (method, seg.as_slice()) {
        (&Method::GET, [t]) => !t.is_empty(),
        (&Method::POST, [t, "accept"]) => !t.is_empty(),
        _ => false,
    }
}

/// `GET /api/health`: the public probe, exempt from the token check and the rate limit.
pub fn is_health_request(method: &Method, path: &str) -> bool {
    method == Method::GET && path == "/api/health"
}

fn jsonrpc_error(message: String, status: StatusCode, extra: &[(&str, String)]) -> Response {
    let mut res = (status, Json(json!({ "jsonrpc": "2.0", "error": { "code": -32000, "message": message }, "id": null }))).into_response();
    for (k, v) in extra {
        if let (Ok(k), Ok(v)) = (HeaderName::try_from(*k), HeaderValue::from_str(v)) {
            res.headers_mut().insert(k, v);
        }
    }
    res
}

/// Groups that apply to a request, in the order Node mounts them (invite, device, api, mcp). The long-lived WebSocket
/// upgrade, `GET /api/health` and forward-auth (it runs for every request of every service behind the proxy) are
/// exempt from the `api` group; `OPTIONS` from all.
fn groups_for<'a>(
    rl: &'a RateLimiters,
    method: &Method,
    path: &str,
) -> Vec<(Group, &'a RateLimiter)> {
    let mut out = Vec::new();
    if method == Method::OPTIONS {
        return out;
    }
    if is_public_invite_request(method, path) {
        out.push((Group::Invite, &rl.invite));
    }
    if path == crate::devices::DEVICE_REQUEST_PATH {
        out.push((Group::Device, &rl.device));
    }
    if is_api_path(path)
        && !(method == Method::GET && matches!(path, "/api/ws" | "/api/ws/"))
        && !is_health_request(method, path)
        && path != crate::devices::FORWARD_AUTH_PATH
    {
        out.push((Group::Api, &rl.api));
    }
    if path == "/mcp" {
        out.push((Group::Mcp, &rl.mcp));
    }
    out
}

/// Counts a request per client IP in each group before `next()`; over the limit: 429 + `Retry-After` (REST
/// `{error, details}`, `/mcp` JSON-RPC shaped). Every counted response carries `RateLimit-Limit/-Remaining/-Reset`
/// of the first group that counted it (the binding budget of the more specific group).
pub async fn rate_limit(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let Some(rl) = app.rate.as_ref() else {
        return next.run(req).await;
    };
    let groups = groups_for(rl, req.method(), req.uri().path());
    if groups.is_empty() {
        return next.run(req).await;
    }
    let client = req.extensions().get::<ClientInfo>().cloned();
    let ip = client
        .as_ref()
        .map_or("unknown".to_string(), |c| c.ip.clone());
    if !app.limits.rate_limit_loopback && client.is_some_and(|c| c.local) {
        return next.run(req).await;
    }
    let t = (app.now)();
    let mut counted = Vec::new();
    for (group, limiter) in groups {
        let c = limiter.count(&ip, t);
        let hdrs = [
            ("ratelimit-limit", c.limit.to_string()),
            ("ratelimit-remaining", c.remaining.to_string()),
            ("ratelimit-reset", c.reset_sec.to_string()),
        ];
        if c.over {
            let mut extra: Vec<(&str, String)> = hdrs.to_vec();
            extra.push(("retry-after", c.reset_sec.to_string()));
            if group == Group::Mcp {
                return jsonrpc_error(
                    format!("Rate limit exceeded; retry in {}s.", c.reset_sec),
                    StatusCode::TOO_MANY_REQUESTS,
                    &extra,
                );
            }
            let mut res = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "Too many requests", "details": { "retryAfterSec": c.reset_sec } })),
            )
                .into_response();
            for (k, v) in extra {
                if let Ok(v) = HeaderValue::from_str(&v) {
                    res.headers_mut().insert(HeaderName::from_static(k), v);
                }
            }
            return res;
        }
        counted.push(hdrs);
    }
    let mut res = next.run(req).await;
    // The first group that counted wrote last in Node, so its headers win.
    for hdrs in counted.into_iter().rev() {
        for (k, v) in hdrs {
            if let Ok(v) = HeaderValue::from_str(&v) {
                res.headers_mut().insert(HeaderName::from_static(k), v);
            }
        }
    }
    res
}

/// `POST /api/projects/:id/import`: the one path with its own body cap.
pub fn is_import_request(method: &Method, path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/projects/") else {
        return false;
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    method == Method::POST
        && rest
            .strip_suffix("/import")
            .is_some_and(|id| !id.is_empty() && !id.contains('/'))
}

/// Body size cap for `POST` / `PUT` / `PATCH` / `DELETE` on `/api/*` and `/mcp`: an oversized `Content-Length` is
/// rejected unread; a body without one is read up to the cap and rejected as soon as it is crossed, so no handler ever
/// sees a truncated body. 413: REST `{error, details: {maxBytes}}`, `/mcp` JSON-RPC shaped.
pub async fn body_limit(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let mcp = path == "/mcp";
    if !(mcp || is_api_path(path))
        || matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
    {
        return next.run(req).await;
    }
    let max = if !mcp && is_import_request(req.method(), path) {
        import_body_max(&app.limits)
    } else {
        app.limits.max_body_bytes
    };
    if max == 0 {
        return next.run(req).await;
    }
    let too_large = || {
        if mcp {
            jsonrpc_error(
                format!("Payload too large (max {max} bytes)."),
                StatusCode::PAYLOAD_TOO_LARGE,
                &[],
            )
        } else {
            (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({ "error": "Payload too large", "details": { "maxBytes": max } })),
            )
                .into_response()
        }
    };
    let declared = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > max) {
        return too_large();
    }
    let (parts, body) = req.into_parts();
    match to_bytes(body, max as usize).await {
        Ok(bytes) => {
            next.run(Request::from_parts(parts, Body::from(bytes)))
                .await
        }
        Err(_) => too_large(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ported from limits.test.ts "rate limiter" (window arithmetic).
    #[test]
    fn counts_per_ip_and_resets_after_the_window() {
        let rl = RateLimiter::new(Group::Api, 2, 1000);
        assert!(!rl.count("a", 0).over);
        assert!(!rl.count("a", 100).over);
        let c = rl.count("a", 200);
        assert!(c.over);
        assert_eq!((c.remaining, c.reset_sec), (0, 1));
        assert!(!rl.count("b", 200).over);
        assert!(!rl.count("a", 1000).over, "a new window starts");
        assert_eq!(rl.size(), 2);
    }

    #[test]
    fn key_table_is_capped() {
        let rl = RateLimiter::new(Group::Api, 5, 60_000);
        for i in 0..(MAX_RATE_KEYS + 50) {
            rl.count(&format!("ip{i}"), i as i64);
        }
        assert!(rl.size() <= MAX_RATE_KEYS);
    }

    #[test]
    fn public_invite_and_import_paths() {
        assert!(is_public_invite_request(&Method::GET, "/api/invites/tok"));
        assert!(is_public_invite_request(
            &Method::POST,
            "/api/invites/tok/accept"
        ));
        assert!(!is_public_invite_request(&Method::GET, "/api/invites"));
        assert!(!is_public_invite_request(&Method::POST, "/api/invites"));
        assert!(!is_public_invite_request(
            &Method::GET,
            "/api/invites/tok/accept"
        ));
        assert!(is_import_request(&Method::POST, "/api/projects/p1/import"));
        assert!(is_import_request(&Method::POST, "/api/projects/p1/import/"));
        assert!(!is_import_request(
            &Method::POST,
            "/api/projects/p1/x/import"
        ));
        let l = Limits {
            max_body_bytes: 10,
            import_max_bytes: 100,
            ..no_limits()
        };
        assert_eq!(import_body_max(&l), 100);
        assert_eq!(import_body_max(&no_limits()), 0);
    }

    #[test]
    fn log_line_matches_node() {
        let l = Limits {
            max_body_bytes: 1_048_576,
            import_max_bytes: 10_485_760,
            rate_limit: 600,
            rate_window_ms: 60_000,
            rate_limit_loopback: false,
        };
        assert_eq!(
            limits_log_line(&l),
            "limits: body <= 1048576 bytes (import <= 10485760 bytes), 600 requests / 60 s per IP for /api and /mcp each (loopback exempt)"
        );
    }
}
