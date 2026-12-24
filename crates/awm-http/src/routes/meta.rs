//! REST routes of `meta` (`http/routes/meta.ts`): `GET /api/meta` (server identity, protocol version, features and the
//! embeddings state) and `GET /api/health/details` (admin only, CONTRACT "Health details"). `GET /api/health` is in
//! `health.rs`. The Rust server has no embeddings (ADR-8): the embeddings part is what a Node server with
//! `AWM_EMBED=off` reports. `latestPluginVersion` is the plugin released with this build.

use crate::AppState;
use crate::auth::can_manage_users;
use crate::errors::json_error;
use crate::health::{health_body, pool_stats};
use awm_core::services::mail::MailService;
use awm_core::services::webhooks::WebhooksService;
use awm_core::{PROTOCOL_VERSION, util::SERVER_VERSION};
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// `embeddingsHealth()` of a server with `AWM_EMBED=off` (default model name, nothing embedded).
fn embeddings() -> Value {
    json!({ "enabled": false, "model": "bge-m3", "ready": false, "pending": 0, "embedded": 0 })
}

/// `version` of the plugin manifest in the tree this server was built from.
fn latest_plugin_version() -> Option<String> {
    let manifest = include_str!("../../../../plugin/.claude-plugin/plugin.json");
    let v: Value = serde_json::from_str(manifest).ok()?;
    v["version"].as_str().map(str::to_owned)
}

async fn meta(State(app): State<Arc<AppState>>) -> Json<Value> {
    let mut body = health_body(&app, "ok");
    if let Some(o) = body.as_object_mut() {
        o.remove("status");
        o.insert("embeddings".into(), embeddings());
        if let Some(v) = latest_plugin_version() {
            o.insert("latestPluginVersion".into(), v.into());
        }
    }
    Json(body)
}

fn file_bytes(p: &Path) -> i64 {
    if p.as_os_str() == ":memory:" {
        return 0;
    }
    std::fs::metadata(p).map_or(0, |m| m.len() as i64)
}

async fn details(State(app): State<Arc<AppState>>) -> Response {
    let no_store = [(header::CACHE_CONTROL, "no-store")];
    if !can_manage_users() {
        let mut res = json_error(
            StatusCode::FORBIDDEN,
            "Forbidden: only an admin can read the health details",
        );
        res.headers_mut()
            .insert(header::CACHE_CONTROL, "no-store".parse().expect("static"));
        return res;
    }
    let rt = &app.runtimes;
    let ids: Vec<String> = awm_db::query_scalar("SELECT id FROM _migrations ORDER BY id")
        .fetch_all(app.services.ctx().db.pool())
        .await
        .unwrap_or_default();
    let unknown = app
        .services
        .ctx()
        .db
        .unknown_migrations()
        .await
        .unwrap_or_default();
    let counts = |p: i64, f: i64| json!({ "pending": p, "failed": f });
    let mail = app
        .services
        .get::<MailService>()
        .queue_counts()
        .await
        .map_or(counts(0, 0), |c| counts(c.pending, c.failed));
    let hooks = app
        .services
        .get::<WebhooksService>()
        .queue_counts()
        .await
        .map_or(counts(0, 0), |c| counts(c.pending, c.failed));
    let e = app.errors.snapshot();
    let wal = {
        let mut s = rt.db_path.clone().into_os_string();
        s.push("-wal");
        std::path::PathBuf::from(s)
    };
    let uptime = (chrono::Utc::now() - rt.started_at)
        .num_milliseconds()
        .max(0) as f64
        / 1000.0;
    let db = &app.services.ctx().db;
    // PostgreSQL has no file to measure: the size comes from the server, and there is no WAL of our own.
    let size_bytes = if db.is_pg() {
        awm_db::query_scalar::<_, i64>("SELECT pg_database_size(current_database())")
            .fetch_one(db.pool())
            .await
            .unwrap_or(0)
    } else {
        file_bytes(&rt.db_path)
    };
    let mut body = json!({
        "status": if app.draining.load(Ordering::Relaxed) { "draining" } else { "ok" },
        "serverVersion": SERVER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "startedAt": rt.started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "uptimeSec": uptime.round() as i64,
        "leader": app.metrics.leader(),
        "db": {
            "sizeBytes": size_bytes,
            "walBytes": if db.is_pg() { 0 } else { file_bytes(&wal) },
            "migrations": { "applied": ids.len(), "latest": ids.last(), "unknown": unknown },
        },
        "outbox": { "mail": mail, "webhooks": hooks },
        "embeddings": embeddings(),
        "email": { "enabled": app.email_enabled },
        "errors": {
            "total": e.total,
            "bySource": {
                "http": e.http,
                "unhandledRejection": e.unhandled_rejection,
                "uncaughtException": e.uncaught_exception,
            },
            "recent": e.recent,
        },
    });
    if let Some(pool) = pool_stats(db) {
        body["db"]["pool"] = json!(pool);
    }
    if let (Some(b), Some(o)) = (rt.backup_status(), body.as_object_mut()) {
        o.insert("backup".into(), json!(b));
    }
    (no_store, Json(body)).into_response()
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/meta", get(meta))
        .route("/api/health/details", get(details))
}
