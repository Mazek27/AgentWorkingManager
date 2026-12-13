//! REST routes of `webhooks` (`http/routes/webhooks.ts`, CONTRACT "Webhooks"): `/api/webhooks/:id` and
//! `/api/webhook-deliveries/:id`; list / create live under `/api/projects/:id/webhooks` (the projects group). The
//! dispatcher is boot's (`AppState.runtimes.set_webhook_dispatcher`); without it `/test` leaves the delivery pending.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::runtimes::parse_query_nums;
use crate::validate::parse_body;
use awm_core::services::webhooks::WebhooksService;
use awm_shared::model_d::{
    ListDeliveriesQuery, UpdateWebhookInput, validate_list_deliveries_query,
    validate_update_webhook,
};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use std::sync::Arc;

async fn get_one(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(Json(app.services.get::<WebhooksService>().must_get(&id).await?).into_response())
}

async fn update(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: UpdateWebhookInput = parse_body(req, validate_update_webhook).await?;
    let hook = app
        .services
        .get::<WebhooksService>()
        .update(&id, input, &actor)
        .await?;
    Ok(Json(hook).into_response())
}

async fn remove(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<WebhooksService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Queues a `ping` and waits for its first attempt (<= timeout + 1 s); `pending` when no dispatcher runs.
async fn test(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let delivery = app
        .services
        .get::<WebhooksService>()
        .enqueue_test(&id)
        .await?;
    let out = match app.runtimes.webhook_dispatcher() {
        Some(d) => d.deliver_now(&delivery.id).await?,
        None => delivery,
    };
    Ok(Json(out).into_response())
}

async fn deliveries(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let q: ListDeliveriesQuery = parse_query_nums(
        req.uri().query(),
        &["limit"],
        awm_shared::model_d::validate_list_deliveries_query,
    )?;
    validate_list_deliveries_query(&q).map_err(|m| {
        ApiError::Validation(vec![awm_shared::errors::Issue::custom(Vec::new(), m)])
    })?;
    Ok(Json(
        app.services
            .get::<WebhooksService>()
            .list_deliveries(&id, &q)
            .await?,
    )
    .into_response())
}

async fn get_delivery(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(Json(
        app.services
            .get::<WebhooksService>()
            .get_delivery(&id)
            .await?,
    )
    .into_response())
}

async fn retry_delivery(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(Json(
        app.services
            .get::<WebhooksService>()
            .retry_delivery(&id)
            .await?,
    )
    .into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/webhooks/{id}",
            get(get_one).patch(update).delete(remove),
        )
        .route("/api/webhooks/{id}/test", post(test))
        .route("/api/webhooks/{id}/deliveries", get(deliveries))
        .route("/api/webhook-deliveries/{id}", get(get_delivery))
        .route("/api/webhook-deliveries/{id}/retry", post(retry_delivery))
}
