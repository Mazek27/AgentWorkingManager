//! Request id and access log (`http/request-id.ts`), mounted first so every answer (the Host guard's 403, 401, 429) carries
//! `x-request-id`.

use crate::actor::AGENT_HEADER;
use crate::auth::UserId;
use awm_core::log::logger;
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::{Map, Value, json};
use std::time::Instant;

pub const REQUEST_ID_HEADER: &str = "x-request-id";

/// The request id of a request (a request extension).
#[derive(Clone, Debug)]
pub struct RequestId(pub String);

/// A sane incoming `x-request-id` (1..128 of `[A-Za-z0-9._-]`) is kept, anything else replaced by a fresh 16-char nanoid.
fn sane_request_id(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub async fn request_id(mut req: Request, next: Next) -> Response {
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

/// One record per request after it was answered (`http` logger): `method`, `path` (no query string, which may carry
/// secrets), `status`, `ms`, `requestId`, `agentId` (the `x-awm-agent-id` header, as sent) and `userId`. Level `debug`,
/// `info` with `AWM_LOG=1`; `GET /api/health` always `debug`.
pub async fn access_log(req: Request, next: Next) -> Response {
    let start = Instant::now();
    let (method, path) = (req.method().to_string(), req.uri().path().to_string());
    let rid = req.extensions().get::<RequestId>().map(|r| r.0.clone());
    let agent = req
        .headers()
        .get(AGENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().chars().take(128).collect::<String>())
        .filter(|v| !v.is_empty());
    let res = next.run(req).await;
    let mut f = Map::new();
    f.insert("method".into(), json!(method));
    f.insert("path".into(), json!(path));
    f.insert("status".into(), json!(res.status().as_u16()));
    f.insert(
        "ms".into(),
        json!((start.elapsed().as_secs_f64() * 10_000.0).round() / 10.0),
    );
    f.insert("requestId".into(), rid.map_or(Value::Null, Value::from));
    if let Some(a) = agent {
        f.insert("agentId".into(), json!(a));
    }
    if let Some(u) = res.extensions().get::<UserId>() {
        f.insert("userId".into(), json!(u.0));
    }
    let log = logger("http");
    if path != "/api/health" && std::env::var("AWM_LOG").as_deref() == Ok("1") {
        log.info("request", Value::Object(f));
    } else {
        log.debug("request", Value::Object(f));
    }
    res
}
