//! REST routes of `push` (`http/routes/push.ts`, CONTRACT "Web Push"). Viewers may use them: a subscription is a
//! setting of their own browser. The sender (VAPID, web-push transport) is boot's: `AppState.runtimes.set_push`;
//! without it Web Push is off (503).

use crate::AppState;
use crate::errors::ApiError;
use crate::runtimes::PushRuntime;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::push::PushService;
use awm_core::webhooks::ssrf::{WebhookPolicy, static_url_problem};
use awm_shared::helpers::notify::{
    PushConfig, PushEndpointInput, PushSubscribeInput, PushSubscriptionInfo,
    validate_push_endpoint_input, validate_push_subscribe_input,
};
use axum::Json;
use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use std::sync::Arc;

/// Push services are public hosts: loopback / private targets are always refused (`PUSH_POLICY`).
const PUSH_POLICY: WebhookPolicy = WebhookPolicy {
    allow_private: false,
    self_port: None,
};

fn require_on(app: &AppState) -> Result<&PushRuntime, ApiError> {
    app.runtimes
        .push()
        .ok_or_else(|| AwmError::unavailable("Web Push is off on this server").into())
}

async fn config(State(app): State<Arc<AppState>>) -> Json<PushConfig> {
    let rt = app.runtimes.push();
    Json(PushConfig {
        enabled: rt.is_some(),
        public_key: rt.map(|r| r.public_key.clone()),
    })
}

async fn subscribe(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<PushSubscriptionInfo>, ApiError> {
    require_on(&app)?;
    let input: PushSubscribeInput = parse_body(req, validate_push_subscribe_input).await?;
    if let Some(problem) = static_url_problem(&input.endpoint, &PUSH_POLICY) {
        return Err(AwmError::InvalidInput(format!("Push endpoint not allowed: {problem}")).into());
    }
    Ok(Json(
        app.services.get::<PushService>().subscribe(&input).await?,
    ))
}

async fn unsubscribe(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<StatusCode, ApiError> {
    let PushEndpointInput { endpoint } = parse_body(req, validate_push_endpoint_input).await?;
    app.services
        .get::<PushService>()
        .unsubscribe(&endpoint)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn test(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<Option<PushSubscriptionInfo>>, ApiError> {
    let rt = require_on(&app)?;
    let PushEndpointInput { endpoint } = parse_body(req, validate_push_endpoint_input).await?;
    let push = app.services.get::<PushService>();
    let target = push.target(&endpoint).await?;
    if let Err(why) = rt.sender.send_test(target).await {
        return Err(AwmError::upstream(format!(
            "The push service rejected the test message: {why}"
        ))
        .into());
    }
    Ok(Json(push.get(&endpoint).await?))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/push", get(config))
        .route("/api/push/subscriptions", post(subscribe))
        .route("/api/push/unsubscribe", post(unsubscribe))
        .route("/api/push/test", post(test))
}
