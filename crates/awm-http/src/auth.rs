//! Token check and user identification (`http/auth.ts`, CONTRACT "Authentication", "Users"): the auth guard of `/api/*`
//! and `/mcp`, the `/metrics` guard and `/api/auth`.

use crate::agent_credentials::{BearerAgentCredential, split_bearer_agent_credential};
use crate::client_ip::ClientInfo;
use crate::cookies::{CookieOpts, delete_cookie, get_cookie, set_cookie};
use crate::csrf::is_websocket_upgrade;
use crate::devices::is_public_device_request;
use crate::errors::{ApiError, json_error};
use crate::limits::{is_health_request, is_public_invite_request};
use crate::validate::parse_body;
use crate::{AppState, is_api_path};
use awm_core::services::invites::InvitesService;
use awm_core::services::request_user::{RequestUser, current_user, run_as_user};
use awm_core::services::users::{UsersService, mask_user};
use awm_shared::model_d::{
    AUTH_COOKIE, AUTH_COOKIE_MAX_AGE_S, AuthLoginInput, AuthMe, UserRole, validate_auth_login,
};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// Path of the WebSocket endpoint (CONTRACT "WebSocket").
pub const WS_PATH: &str = "/api/ws";

/// WebSocket upgrades that failed authentication (the WS route closes them with 4401 after the handshake).
#[derive(Debug, Clone, Copy)]
pub struct DeferredUnauthorized;

/// User-identified WebSocket upgrades that would also pass anonymously: a later revoked credential makes the socket
/// anonymous, as the same request over REST would be, instead of closing it with 4401.
#[derive(Debug, Clone, Copy)]
pub struct AnonymousFallback;

/// The id of the signed-in user, on the response for the access log.
#[derive(Debug, Clone)]
pub struct UserId(pub String);

/// The bearer token that remains after the guard split an agent credential off (`<token>.<agentId>.<secret>`).
#[derive(Debug, Clone)]
pub struct SplitBearerToken(pub String);

pub type Digest32 = [u8; 32];

pub fn digest(value: &str) -> Digest32 {
    Sha256::digest(value.as_bytes()).into()
}

/// Constant-time comparison of a presented token with the expected digest (any lengths).
pub fn token_matches(presented: &str, expected: &Digest32) -> bool {
    let d = digest(presented);
    d.iter()
        .zip(expected)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// The token of an `Authorization: Bearer <token>` header (case-insensitive scheme; `None` when absent or empty).
pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, rest) = v.split_once([' ', '\t'])?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let rest = rest.trim_matches([' ', '\t']);
    (!rest.is_empty() && !rest.contains(char::is_whitespace)).then(|| rest.to_string())
}

/// The credential a request presents for user identification: the `Authorization: Bearer` token (without an agent
/// credential suffix the guard split off), else (on `/api/*` only) the `awm_token` cookie. Never log or echo it.
pub fn presented_credential(req: &Request) -> Option<String> {
    if let Some(s) = req.extensions().get::<SplitBearerToken>() {
        return Some(s.0.clone());
    }
    bearer_token(req.headers()).or_else(|| {
        if req.uri().path().starts_with("/api/") {
            get_cookie(req.headers(), AUTH_COOKIE)
        } else {
            None
        }
    })
}

pub fn unauthorized(error: &str) -> Response {
    let mut res = json_error(StatusCode::UNAUTHORIZED, error);
    res.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_static("Bearer realm=\"awm\""),
    );
    res
}

/// True for the requests a `viewer` may not make: writes on `/api/*` (except `/api/auth`, `/api/push`, `/api/me`, task
/// watch) and anything on `/mcp`.
fn viewer_forbidden(method: &Method, path: &str) -> bool {
    if path == "/mcp" || path.starts_with("/mcp/") {
        return true;
    }
    if path == "/api/auth" || path.starts_with("/api/auth/") {
        return false;
    }
    // A browser's own push subscription is a personal setting, not a board write (CONTRACT "Web Push"); so are
    // watching a task and the user's notification feed / settings (CONTRACT "Watchers and notifications").
    if path.starts_with("/api/push/") || path.starts_with("/api/me/") {
        return false;
    }
    if matches!(*method, Method::PUT | Method::DELETE)
        && path
            .strip_prefix("/api/tasks/")
            .and_then(|r| r.strip_suffix("/watch"))
            .is_some_and(|id| !id.is_empty() && !id.contains('/'))
    {
        return false;
    }
    path.starts_with("/api/") && !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

/// Admin-only actions that reach agent machines or LAN hosts (gate commands, remote import): an admin user, or, with no
/// identified user (auth off / token only), only a local peer. Never an agent request.
pub fn can_admin_request(headers: &HeaderMap, client: &ClientInfo) -> bool {
    if headers
        .get(crate::actor::AGENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| !v.trim().is_empty())
    {
        return false;
    }
    match current_user() {
        None => client.local,
        Some(u) => u.role == UserRole::Admin,
    }
}

/// 403 unless the request may manage users: an admin, or an anonymous request that passed the guard (the local owner).
pub fn can_manage_users() -> bool {
    current_user().is_none_or(|u| u.role == UserRole::Admin)
}

/// `/api/*` and `/mcp` guard; a path elsewhere passes untouched (`/metrics` has its own mount, [`metrics_guard`]).
pub async fn auth_guard(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if !(is_api_path(path) || path == "/mcp") {
        return next.run(req).await;
    }
    guard(app, req, next).await
}

/// `GET /metrics`: `Authorization: Bearer <metricsToken>` (constant-time compare) passes; anything else goes through the
/// auth guard. The metrics token grants nothing but this one read-only route.
pub async fn metrics_guard(State(app): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if req.uri().path() != "/metrics" {
        return next.run(req).await;
    }
    if let (Some(expected), Some(presented)) =
        (app.metrics_digest.as_ref(), bearer_token(req.headers()))
        && token_matches(&presented, expected)
    {
        return next.run(req).await;
    }
    guard(app, req, next).await
}

async fn authenticate(app: &AppState, token: &str) -> Result<Option<RequestUser>, Response> {
    app.services
        .get::<UsersService>()
        .authenticate(token)
        .await
        .map_err(|e| ApiError::from(e).into_response())
}

async fn guard(app: Arc<AppState>, mut req: Request, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        return next.run(req).await;
    }
    let (method, path) = (req.method().clone(), req.uri().path().to_string());
    // An invitee has no credential yet, a device request neither: both always run anonymously, whatever they carry.
    if is_public_invite_request(&method, &path) || is_public_device_request(&method, &path) {
        return run_as_user(None, next.run(req)).await;
    }
    let local = req
        .extensions()
        .get::<ClientInfo>()
        .is_some_and(|c| c.local);
    let expected = app.auth_digest;
    let mut presented = presented_credential(&req);
    let mut user = match presented.as_deref() {
        Some(p) => match authenticate(&app, p).await {
            Ok(u) => u,
            Err(r) => return r,
        },
        None => None,
    };
    // `Bearer <token>.<agentId>.<secret>` (CONTRACT "Agent credentials"): only when the whole value is no token (tokens
    // may contain `.`), the agent credential is split off from the right and the rest is checked as the token.
    if let Some(bearer) = bearer_token(req.headers())
        && user.is_none()
        && !expected.as_ref().is_some_and(|e| token_matches(&bearer, e))
        && let Some(split) = split_bearer_agent_credential(&bearer)
    {
        req.extensions_mut()
            .insert(SplitBearerToken(split.token.clone()));
        req.extensions_mut().insert(BearerAgentCredential {
            agent_id: split.agent_id,
            secret: split.secret,
        });
        user = match authenticate(&app, &split.token).await {
            Ok(u) => u,
            Err(r) => return r,
        };
        presented = Some(split.token);
    }
    let ws = method == Method::GET && path == WS_PATH && is_websocket_upgrade(&req);
    if let Some(expected) = expected.as_ref()
        && user.is_none()
    {
        let open = (path == "/api/auth" && method == Method::POST)
            || is_health_request(&method, &path)
            || (!app.auth.require_loopback && local)
            || presented
                .as_deref()
                .is_some_and(|p| token_matches(p, expected));
        if !open {
            // A browser cannot read the HTTP status of a failed WebSocket handshake: let the upgrade through anonymously
            // and mark it, so the socket is closed with 4401 right after it opens.
            if !ws {
                return unauthorized("Unauthorized");
            }
            req.extensions_mut().insert(DeferredUnauthorized);
            return run_as_user(None, next.run(req)).await;
        }
    }
    if user.is_some() && ws && (expected.is_none() || (!app.auth.require_loopback && local)) {
        req.extensions_mut().insert(AnonymousFallback);
    }
    if user.as_ref().is_some_and(|u| u.role == UserRole::Viewer) && viewer_forbidden(&method, &path)
    {
        return json_error(
            StatusCode::FORBIDDEN,
            "Forbidden: viewers have read-only access",
        );
    }
    let user_id = user.as_ref().map(|u| u.id.clone());
    let mut res = run_as_user(user, next.run(req)).await;
    if let Some(id) = user_id {
        res.extensions_mut().insert(UserId(id));
    }
    res
}

fn cookie_opts(secure: bool) -> CookieOpts {
    CookieOpts {
        max_age: Some(AUTH_COOKIE_MAX_AGE_S),
        path: "/api",
        http_only: true,
        secure,
        same_site: Some("Strict"),
    }
}

/// `POST /api/auth {token}`: the server token or an active user's token -> 204 + the HttpOnly `awm_token` cookie
/// (SameSite=Strict, Path=/api, 30 days; `Secure` on https); a wrong one -> 401; neither a server token nor any user
/// -> 404. Lets the browser's WebSocket authenticate.
async fn login(State(app): State<Arc<AppState>>, req: Request) -> Result<Response, ApiError> {
    let users = app.services.get::<UsersService>();
    if app.auth_digest.is_none() && !users.has_active_users().await? {
        return Ok(json_error(
            StatusCode::NOT_FOUND,
            "Authentication is not enabled on this server",
        ));
    }
    let secure = req
        .extensions()
        .get::<ClientInfo>()
        .is_some_and(ClientInfo::secure);
    let AuthLoginInput { token } = parse_body(req, validate_auth_login).await?;
    let value = token.trim().to_string();
    let ok = app
        .auth_digest
        .as_ref()
        .is_some_and(|e| token_matches(&value, e))
        || users.authenticate(&value).await?.is_some();
    if !ok {
        return Ok(unauthorized("Invalid token"));
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    set_cookie(&mut res, AUTH_COOKIE, &value, &cookie_opts(secure));
    Ok(res)
}

/// `DELETE /api/auth` clears the cookie (sign out).
async fn logout(req: Request) -> Response {
    let secure = req
        .extensions()
        .get::<ClientInfo>()
        .is_some_and(ClientInfo::secure);
    let mut res = StatusCode::NO_CONTENT.into_response();
    delete_cookie(&mut res, AUTH_COOKIE, "/api", secure);
    res
}

/// `GET /api/auth/me`: the signed-in user (`AuthMe`); `canInvite` from the invites service.
async fn me(State(app): State<Arc<AppState>>) -> Result<Json<AuthMe>, ApiError> {
    let current = current_user();
    let user = match &current {
        Some(c) => app
            .services
            .get::<UsersService>()
            .get(&c.id)
            .await?
            .map(|u| mask_user(u, current.as_ref())),
        None => None,
    };
    let can_invite = app
        .services
        .get::<InvitesService>()
        .can_invite(None)
        .await?;
    Ok(Json(AuthMe {
        user,
        auth_required: app.auth_digest.is_some(),
        can_manage_users: can_manage_users(),
        can_invite,
    }))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/auth", post(login).delete(logout))
        .route("/api/auth/me", get(me))
}
