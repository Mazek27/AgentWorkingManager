//! REST routes of `mail` (`http/routes/mail.ts`, CONTRACT "Email"), admin only (an admin or the anonymous local owner,
//! like `/api/users` writes): `GET /api/mail` status, `GET /api/mail/deliveries` the mail log,
//! `POST /api/mail/deliveries/:id/retry` a failed row; plus `POST /api/me/email/test` of the signed-in user. They work
//! with mail off too (status `enabled: false`; a retried row waits until SMTP is configured). The dispatcher is boot's:
//! `AppState.runtimes.set_mail`.

use crate::AppState;
use crate::auth::can_manage_users;
use crate::errors::{ApiError, json_error};
use crate::runtimes::parse_query_nums;
use awm_core::errors::AwmError;
use awm_core::services::mail::MailService;
use awm_core::services::request_user::current_user;
use awm_shared::model_d::{MailDeliveriesQuery, validate_mail_deliveries_query};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use std::sync::Arc;

pub const MAIL_OFF_ERROR: &str = "Email is not configured (set AWM_SMTP_URL)";

fn forbidden() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "Forbidden: only an admin can manage email",
    )
}

async fn status(State(app): State<Arc<AppState>>) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    let cfg = app.runtimes.mail().map(|m| &m.config);
    Ok(Json(app.services.get::<MailService>().status(cfg).await?).into_response())
}

async fn deliveries(State(app): State<Arc<AppState>>, req: Request) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    let q: MailDeliveriesQuery = parse_query_nums(
        req.uri().query(),
        &["limit"],
        awm_shared::model_d::validate_mail_deliveries_query,
    )?;
    validate_mail_deliveries_query(&q).map_err(|m| {
        ApiError::Validation(vec![awm_shared::errors::Issue::custom(Vec::new(), m)])
    })?;
    Ok(Json(app.services.get::<MailService>().list(&q).await?).into_response())
}

async fn retry(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    Ok(Json(app.services.get::<MailService>().retry(&id).await?).into_response())
}

/// Queues a test mail to the user's address and sends it now: 202 + the row after the first attempt. 503 when mail is
/// off, 409 for an anonymous request or without an address, 429 within the cooldown.
async fn test_mail(State(app): State<Arc<AppState>>) -> Result<Response, ApiError> {
    let Some(rt) = app.runtimes.mail() else {
        return Err(AwmError::unavailable(MAIL_OFF_ERROR).into());
    };
    let Some(user) = current_user() else {
        return Err(AwmError::Conflict("A test mail needs a signed-in user".into()).into());
    };
    let queued = app
        .services
        .get::<MailService>()
        .enqueue_test(&user.id)
        .await?;
    let row = rt.dispatcher.deliver_now(&queued.id).await?;
    Ok((StatusCode::ACCEPTED, Json(row)).into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/mail", get(status))
        .route("/api/mail/deliveries", get(deliveries))
        .route("/api/mail/deliveries/{id}/retry", post(retry))
        .route("/api/me/email/test", post(test_mail))
}
