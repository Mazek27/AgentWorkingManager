//! REST routes of `invites` (`http/routes/invites.ts`, CONTRACT "Invites"). Managing invites needs an admin / the
//! anonymous owner or a project owner (the service decides: 403 / 404); `GET /:token` and `POST /:token/accept` are
//! public (the auth guard lets them through anonymously) and rate-limited per IP. `/:id` routes take an invite id,
//! `/:token` routes the raw token from the link; they differ by method and suffix (one `{key}` segment in axum).

use crate::AppState;
use crate::actor::ActingAgent;
use crate::client_ip::ClientInfo;
use crate::cookies::{CookieOpts, set_cookie};
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::invites::{InvitesService, IssuedInvite};
use awm_shared::model_d::{
    AUTH_COOKIE, AUTH_COOKIE_MAX_AGE_S, AcceptInviteInput, CreateInviteInput, InviteResult,
    validate_accept_invite, validate_create_invite,
};
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use std::sync::Arc;

/// `new URL(c.req.url).origin`: the scheme the client used and the `Host` header.
fn origin_of(headers: &HeaderMap, secure: bool) -> Option<String> {
    let host = headers.get(header::HOST)?.to_str().ok()?;
    Some(format!(
        "{}://{host}",
        if secure { "https" } else { "http" }
    ))
}

/// E-mails the link when the invite has an address and SMTP is on (else the inviter copies it); see `deliver`.
async fn with_delivery(
    app: &AppState,
    origin: Option<String>,
    issued: IssuedInvite,
) -> InviteResult {
    let d = app
        .services
        .get::<InvitesService>()
        .deliver(&issued, origin.as_deref())
        .await;
    InviteResult {
        invite: issued.invite,
        token: issued.token,
        link_path: issued.link_path,
        emailed: d.emailed,
        email_error: d.email_error,
    }
}

fn is_secure(req: &Request) -> bool {
    req.extensions()
        .get::<ClientInfo>()
        .is_some_and(ClientInfo::secure)
}

/// The token is in the URL: keep it out of the `Referer` of anything the answer leads to.
fn no_referrer(mut res: Response) -> Response {
    res.headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    res
}

async fn list(State(app): State<Arc<AppState>>) -> Result<Response, ApiError> {
    Ok(Json(app.services.get::<InvitesService>().list(None).await?).into_response())
}

async fn create(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    req: Request,
) -> Result<Response, ApiError> {
    let origin = origin_of(req.headers(), is_secure(&req));
    let input: CreateInviteInput = parse_body(req, validate_create_invite).await?;
    let issued = app
        .services
        .get::<InvitesService>()
        .create(input, &actor)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(with_delivery(&app, origin, issued).await),
    )
        .into_response())
}

async fn revoke(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(Json(app.services.get::<InvitesService>().revoke(&id).await?).into_response())
}

async fn resend(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let origin = origin_of(req.headers(), is_secure(&req));
    let issued = app
        .services
        .get::<InvitesService>()
        .resend(&id, &actor)
        .await?;
    Ok(Json(with_delivery(&app, origin, issued).await).into_response())
}

async fn preview(
    State(app): State<Arc<AppState>>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let p = app.services.get::<InvitesService>().preview(&token).await?;
    Ok(no_referrer(Json(p).into_response()))
}

async fn accept(
    State(app): State<Arc<AppState>>,
    Path(token): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let secure = is_secure(&req);
    let AcceptInviteInput { name } = parse_body(req, validate_accept_invite).await?;
    let issued = app
        .services
        .get::<InvitesService>()
        .accept(&token, &name)
        .await?;
    let mut res = (StatusCode::CREATED, Json(&issued)).into_response();
    let opts = CookieOpts {
        max_age: Some(AUTH_COOKIE_MAX_AGE_S),
        path: "/api",
        http_only: true,
        secure,
        same_site: Some("Strict"),
    };
    set_cookie(&mut res, AUTH_COOKIE, &issued.token, &opts);
    Ok(no_referrer(res))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/invites", get(list).post(create))
        .route("/api/invites/{key}", get(preview).delete(revoke))
        .route("/api/invites/{key}/resend", post(resend))
        .route("/api/invites/{key}/accept", post(accept))
}
