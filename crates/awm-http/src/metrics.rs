//! `GET /metrics` (Prometheus text, guarded by `auth::metrics_guard`), the request timing layer behind
//! `awm_http_request_duration_seconds`, and the capture of handler failures (a panic or an internal error answers 500
//! `{error: "Internal server error"}` and is recorded as an `http` error, like `createOnError` in Node).
//!
//! The timing layer sits right after the access log (outside every guard, as in `app.ts`), skips `/api/ws` and
//! `/metrics`, and takes the route pattern from [`record_route`], a layer inside the router that sees axum's
//! `MatchedPath`.

use crate::AppState;
use crate::request_id::RequestId;
use awm_core::error_capture::{ErrorContext, handled_scope, payload_text};
use awm_core::metrics::METRICS_CONTENT_TYPE;
use awm_shared::model_a::UnhandledErrorSource;
use axum::Router;
use axum::extract::{MatchedPath, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::json;
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Instant;

/// The detail of an internal error, attached to its 500 response for the capture (the client never sees it).
#[derive(Clone)]
pub struct UnhandledDetail(pub String);

/// Where [`record_route`] leaves the matched pattern and the status the route itself answered.
#[derive(Clone, Default)]
struct RouteSlot(Arc<Mutex<Option<(String, u16)>>>);

/// Router layer: remembers `MatchedPath` for the timing layer.
pub async fn record_route(req: Request, next: Next) -> Response {
    let matched = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_string());
    let slot = req.extensions().get::<RouteSlot>().cloned();
    // Left before the handler runs (status 0), so a panicking handler still has its route.
    let set = |status| {
        if let (Some(slot), Some(m)) = (&slot, &matched) {
            *slot.0.lock().unwrap_or_else(|p| p.into_inner()) = Some((m.clone(), status));
        }
    };
    set(0);
    let res = next.run(req).await;
    set(res.status().as_u16());
    res
}

/// `/api/tasks/{id}` -> `/api/tasks/:id` (the Hono spelling dashboards know); a wildcard `{*rest}` is `*`.
fn with_colons(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c != '{' {
            out.push(c);
            continue;
        }
        let name: String = chars.by_ref().take_while(|c| *c != '}').collect();
        match name.strip_prefix('*') {
            Some(_) => out.push('*'),
            None => {
                out.push(':');
                out.push_str(&name);
            }
        }
    }
    out
}

/// Low-cardinality route label of a finished request (`routeLabel` in `metrics/index.ts`): the matched pattern, `static`
/// for UI files / SPA fallback (a 2xx/3xx answer outside the reserved prefixes), else `unmatched`.
fn route_label(matched: Option<(String, u16)>, path: &str, status: u16) -> String {
    // The wrong-method layer turns axum's 405 into a 404, which Node never matched a route for.
    if let Some((pattern, route_status)) = matched
        && route_status != 405
    {
        return with_colons(&pattern);
    }
    let reserved = path == "/api"
        || path.starts_with("/api/")
        || path == "/mcp"
        || path.starts_with("/mcp/")
        || path.starts_with("/.well-known");
    if !reserved && status < 400 {
        "static".into()
    } else {
        "unmatched".into()
    }
}

/// A future whose panic is returned as an `Err` (the text of the payload) instead of unwinding into the server.
struct CatchUnwind<F>(Pin<Box<F>>);

impl<F: Future> Future for CatchUnwind<F> {
    type Output = Result<F::Output, String>;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let fut = self.0.as_mut();
        match handled_scope(|| catch_unwind(AssertUnwindSafe(|| fut.poll(cx)))) {
            Ok(Poll::Ready(v)) => Poll::Ready(Ok(v)),
            Ok(Poll::Pending) => Poll::Pending,
            Err(p) => Poll::Ready(Err(payload_text(&*p))),
        }
    }
}

/// Times the request, records the unhandled errors of the handlers and turns a handler panic into the 500 answer.
pub async fn observe(State(app): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    let start = Instant::now();
    let (method, path) = (req.method().to_string(), req.uri().path().to_string());
    let ctx = ErrorContext {
        request_id: req.extensions().get::<RequestId>().map(|r| r.0.clone()),
        method: Some(method.clone()),
        path: Some(path.clone()),
    };
    let slot = RouteSlot::default();
    req.extensions_mut().insert(slot.clone());
    let mut res = match CatchUnwind(Box::pin(next.run(req))).await {
        Ok(res) => res,
        Err(message) => {
            awm_core::log::logger("http").error(
                "unhandled error",
                json!({"err": {"name": "panic", "message": message}, "method": method, "path": path, "requestId": ctx.request_id}),
            );
            app.errors.record(
                UnhandledErrorSource::Http,
                "panic",
                &message,
                None,
                ctx.clone(),
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({"error": "Internal server error"})),
            )
                .into_response()
        }
    };
    if let Some(UnhandledDetail(detail)) = res.extensions_mut().remove::<UnhandledDetail>() {
        app.errors
            .record(UnhandledErrorSource::Http, "Error", &detail, None, ctx);
    }
    if path != "/api/ws" && path != "/metrics" {
        let matched = slot.0.lock().unwrap_or_else(|p| p.into_inner()).take();
        let status = res.status().as_u16();
        let label = route_label(matched, &path, status);
        app.metrics
            .observe_http(&method, &label, status, start.elapsed().as_secs_f64());
    }
    res
}

async fn scrape(State(app): State<Arc<AppState>>) -> Response {
    let (mail, hooks) = awm_core::metrics::outbox_counts(app.services.ctx().db.pool()).await;
    app.metrics.set_outbox(mail, hooks);
    if let Some(p) = crate::health::pool_stats(&app.services.ctx().db) {
        app.metrics
            .set_db_pool(p.size as u64, p.idle as u64, p.max as u64);
    }
    if let Some(r) = app
        .runtimes
        .backup_status()
        .and_then(|b| b.last)
        .filter(|r| r.ok)
        && let Ok(t) = chrono::DateTime::parse_from_rfc3339(&r.last_run_at)
    {
        app.metrics.note_backup_success(t.timestamp() as f64);
    }
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static(METRICS_CONTENT_TYPE),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        app.metrics.render(),
    )
        .into_response()
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/metrics", get(scrape))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(
            with_colons("/api/tasks/{id}/notes/{n}"),
            "/api/tasks/:id/notes/:n"
        );
        assert_eq!(with_colons("/api/x/{*rest}"), "/api/x/*");
        let m = |p: &str, s| Some((p.to_string(), s));
        assert_eq!(
            route_label(m("/api/tasks/{id}", 200), "/api/tasks/abc", 200),
            "/api/tasks/:id"
        );
        assert_eq!(
            route_label(m("/api/health", 405), "/api/health", 404),
            "unmatched"
        );
        assert_eq!(route_label(None, "/tasks/1", 200), "static");
        assert_eq!(route_label(None, "/tasks/1", 404), "unmatched");
        assert_eq!(route_label(None, "/api/nope", 200), "unmatched");
    }
}
