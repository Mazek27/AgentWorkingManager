//! Devices and forward-auth over HTTP (`http/devices.ts`, CONTRACT "Devices and forward-auth"): `GET /api/forward-auth`,
//! the public device request API, the admin routes behind [`can_manage_devices`], and the portal routes at the app
//! root (`/devices/connect`, `/__awm/callback`).

use crate::client_ip::{ClientInfo, is_local_ip, last_value};
use crate::cookies::{CookieOpts, delete_cookie, escape_html, get_cookie, set_cookie};
use crate::errors::{ApiError, json_error};
use crate::validate::parse_body;
use crate::{AppState, static_files};
use awm_core::auth::devices_config::{DeviceConfig, host_without_port, is_service_host, valid_rd};
use awm_core::net::{cidr_contains, is_loopback_address, normalize_ip};
use awm_core::services::devices::{
    CreateRequestInput, DEVICE_INVALID_CODE, DevicesService, ForwardAuthInput, ForwardAuthResult,
};
use awm_core::services::request_user::current_user;
use awm_shared::model_d::{
    ApproveDeviceInput, CreateDeviceRequestInput, DEVICE_CLIENT_IP_HEADER, DEVICE_COOKIE,
    DEVICE_COOKIE_MAX_AGE_S, DEVICE_HOST_HEADER, DEVICE_REQUEST_COOKIE,
    DEVICE_REQUEST_COOKIE_MAX_AGE_S, DEVICE_SESSION_COOKIE, UpdateDeviceInput, UserRole,
    validate_device_name,
};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use std::collections::HashMap;
use std::sync::Arc;

/// Path of the forward-auth endpoint.
pub const FORWARD_AUTH_PATH: &str = "/api/forward-auth";
/// Path of the public device request API.
pub const DEVICE_REQUEST_PATH: &str = "/api/devices/request";
/// The connect page / bounce on the portal host (not under `/api`).
pub const DEVICE_CONNECT_PATH: &str = "/devices/connect";
/// Prefix the service-host proxy routes to the server (`/__awm/callback`).
pub const DEVICE_CALLBACK_PREFIX: &str = "/__awm";
pub const DEVICES_FORBIDDEN: &str = "Forbidden: only an admin can manage devices";

/// `GET /api/forward-auth` and `GET` / `POST /api/devices/request`: the auth guard lets them through without a
/// credential and runs them anonymously.
pub fn is_public_device_request(method: &Method, path: &str) -> bool {
    match path {
        FORWARD_AUTH_PATH => matches!(*method, Method::GET | Method::HEAD),
        DEVICE_REQUEST_PATH => matches!(*method, Method::GET | Method::HEAD | Method::POST),
        _ => false,
    }
}

fn client_of(req: &Request) -> ClientInfo {
    req.extensions()
        .get::<ClientInfo>()
        .cloned()
        .unwrap_or(ClientInfo {
            ip: "unknown".into(),
            local: false,
            forwarded_secure: None,
        })
}

fn header_text(h: &HeaderMap, name: &str) -> Option<String> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// The portal host: `AWM_DEVICE_PORTAL`, else the request's `Host`.
fn portal_host_of(cfg: &DeviceConfig, h: &HeaderMap) -> Option<String> {
    cfg.portal
        .clone()
        .or_else(|| header_text(h, "host").map(|v| v.to_lowercase()))
}

/// The original (service) host of a proxied request: `X-Awm-Host`, else the last `X-Forwarded-Host`, lowercased and
/// without port; `None` when missing, the portal host itself, or not under a device domain.
pub fn original_host_of(cfg: &DeviceConfig, h: &HeaderMap) -> Option<String> {
    let raw = header_text(h, DEVICE_HOST_HEADER).or_else(|| last_value(h, "x-forwarded-host"));
    let host = host_without_port(raw.as_deref());
    is_service_host(cfg, host.as_deref(), portal_host_of(cfg, h).as_deref())
        .then_some(host)
        .flatten()
}

/// `X-Awm-Client-Ip` when it is an IP literal (canonical text).
fn awm_client_ip(h: &HeaderMap) -> Option<String> {
    last_value(h, DEVICE_CLIENT_IP_HEADER).and_then(|v| normalize_ip(&v))
}

/// `last_ip` for display: `X-Awm-Client-Ip`, else the resolved client IP (never used for access).
fn display_ip(h: &HeaderMap, client: &ClientInfo) -> Option<String> {
    let ip = awm_client_ip(h).unwrap_or_else(|| client.ip.clone());
    (ip != "unknown").then_some(ip)
}

/// The real client address for the approval IP check: `X-Awm-Client-Ip` only when the resolved client IP is local
/// (i.e. the request came through a proxy on the board host), else the resolved client IP.
pub fn real_client_ip(app: &AppState, h: &HeaderMap, client: &ClientInfo) -> String {
    if client.ip != "unknown" && is_local_ip(&app.proxy, &client.ip) {
        return awm_client_ip(h).unwrap_or_else(|| client.ip.clone());
    }
    client.ip.clone()
}

/// The one place that decides who may manage devices: an identified user only as `admin`; anonymous with a server token
/// nobody; anonymous without one everyone, or with `AWM_DEVICE_ADMIN_IPS` only a real client IP that is loopback or listed.
pub fn can_manage_devices(app: &AppState, h: &HeaderMap, client: &ClientInfo) -> bool {
    if let Some(u) = current_user() {
        return u.role == UserRole::Admin;
    }
    if app.auth_digest.is_some() {
        return false;
    }
    if app.devices_cfg.admin_ips.is_empty() {
        return true;
    }
    let ip = real_client_ip(app, h, client);
    ip != "unknown"
        && (is_loopback_address(&ip)
            || app
                .devices_cfg
                .admin_ips
                .iter()
                .any(|c| cidr_contains(c, &ip)))
}

/// Header-safe text: every character outside printable ASCII is percent-encoded (UTF-8).
fn header_safe(v: &str) -> String {
    v.chars()
        .map(|c| {
            if (' '..='~').contains(&c) {
                c.to_string()
            } else {
                crate::cookies::encode_uri_component(&c.to_string())
            }
        })
        .collect()
}

fn cookie_opts(secure: bool, max_age: u64) -> CookieOpts {
    CookieOpts {
        max_age: Some(max_age),
        path: "/",
        http_only: true,
        secure,
        same_site: Some("Lax"),
    }
}

fn no_store(mut res: Response) -> Response {
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn redirect(location: &str) -> Response {
    let mut res = StatusCode::FOUND.into_response();
    if let Ok(v) = HeaderValue::from_str(location) {
        res.headers_mut().insert(header::LOCATION, v);
    }
    res
}

fn text(status: StatusCode, body: &str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/plain; charset=UTF-8")],
        body.to_string(),
    )
        .into_response()
}

/// Scheme of the original request at the service host: `X-Forwarded-Proto` (`https` or else `http`).
fn forwarded_scheme(h: &HeaderMap) -> &'static str {
    if last_value(h, "x-forwarded-proto").is_some_and(|v| v.eq_ignore_ascii_case("https")) {
        "https"
    } else {
        "http"
    }
}

/// A browser navigation: `X-Forwarded-Method` GET / HEAD and an `Accept` that contains `text/html`.
fn is_navigation(h: &HeaderMap) -> bool {
    let m = header_text(h, "x-forwarded-method")
        .unwrap_or_default()
        .to_uppercase();
    (m == "GET" || m == "HEAD")
        && header_text(h, "accept")
            .unwrap_or_default()
            .contains("text/html")
}

fn bearer_of(h: &HeaderMap) -> Option<String> {
    crate::auth::bearer_token(h)
}

/// `GET /api/forward-auth`: Caddy `forward_auth`. 200 with `X-Awm-Device` / `X-Awm-User`, 302 to the connect page for a
/// browser navigation (or a session due for renewal), else 401. Never sets a cookie, no IP-based allow.
async fn forward_auth(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Response, ApiError> {
    let (h, client) = (req.headers(), client_of(&req));
    let host = original_host_of(&app.devices_cfg, h);
    let result = app
        .services
        .get::<DevicesService>()
        .forward_auth(&ForwardAuthInput {
            bearer: bearer_of(h),
            session_cookie: get_cookie(h, DEVICE_SESSION_COOKIE),
            host: host.clone(),
            ip: display_ip(h, &client),
        })
        .await?;
    let scheme = forwarded_scheme(h);
    let bounce = || -> Option<Response> {
        let uri = header_text(h, "x-forwarded-uri").unwrap_or_else(|| "/".into());
        let path = if uri.starts_with('/') {
            uri
        } else {
            format!("/{uri}")
        };
        let host = host.as_deref()?;
        let portal = portal_host_of(&app.devices_cfg, h)?;
        let original = format!("{scheme}://{host}{path}");
        Some(redirect(&format!(
            "{scheme}://{portal}{DEVICE_CONNECT_PATH}?rd={}",
            crate::cookies::encode_uri_component(&original)
        )))
    };
    let res = match result {
        ForwardAuthResult::Ok {
            device_name,
            user_name,
            renew,
            ..
        } => {
            if renew
                && is_navigation(h)
                && let Some(r) = bounce()
            {
                return Ok(no_store(r));
            }
            let mut res = StatusCode::OK.into_response();
            if let Ok(v) = HeaderValue::from_str(&header_safe(&device_name)) {
                res.headers_mut()
                    .insert(HeaderName::from_static("x-awm-device"), v);
            }
            if let Some(u) = user_name
                && let Ok(v) = HeaderValue::from_str(&header_safe(&u))
            {
                res.headers_mut()
                    .insert(HeaderName::from_static("x-awm-user"), v);
            }
            res
        }
        ForwardAuthResult::Denied => {
            if host.is_some()
                && is_navigation(h)
                && let Some(r) = bounce()
            {
                return Ok(no_store(r));
            }
            json_error(StatusCode::UNAUTHORIZED, "Device not authorized")
        }
    };
    Ok(no_store(res))
}

/// `POST /api/devices/request`: anonymous, rate-limited in the limiter; sets the request cookie.
async fn create_request(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Response, ApiError> {
    let (h, client) = (req.headers().clone(), client_of(&req));
    let user_agent = header_text(&h, "user-agent");
    let current_device_token = get_cookie(&h, DEVICE_COOKIE);
    let input: CreateDeviceRequestInput = parse_body(req, |i: &CreateDeviceRequestInput| {
        validate_device_name(&i.name)
    })
    .await?;
    let created = app
        .services
        .get::<DevicesService>()
        .create_request(CreateRequestInput {
            name: input.name,
            user_agent,
            ip: display_ip(&h, &client),
            current_device_token,
        })
        .await?;
    let mut res = (StatusCode::CREATED, Json(created.state)).into_response();
    set_cookie(
        &mut res,
        DEVICE_REQUEST_COOKIE,
        &created.secret,
        &cookie_opts(client.secure(), DEVICE_REQUEST_COOKIE_MAX_AGE_S),
    );
    Ok(no_store(res))
}

/// `GET /api/devices/request`: the state of the browser's request; hands out the device token once it is approved.
async fn poll_request(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Response, ApiError> {
    let client = client_of(&req);
    let polled = app
        .services
        .get::<DevicesService>()
        .poll_request(get_cookie(req.headers(), DEVICE_REQUEST_COOKIE).as_deref())
        .await?;
    let mut res = Json(polled.state).into_response();
    if let Some(t) = polled.token {
        set_cookie(
            &mut res,
            DEVICE_COOKIE,
            &t,
            &cookie_opts(client.secure(), DEVICE_COOKIE_MAX_AGE_S),
        );
    }
    if polled.clear_request_cookie {
        delete_cookie(&mut res, DEVICE_REQUEST_COOKIE, "/", client.secure());
    }
    Ok(no_store(res))
}

fn guard(app: &AppState, req: &Request) -> Result<(), ApiError> {
    if can_manage_devices(app, req.headers(), &client_of(req)) {
        Ok(())
    } else {
        Err(ApiError::Domain(awm_core::errors::AwmError::Forbidden(
            DEVICES_FORBIDDEN.into(),
        )))
    }
}

async fn list(State(app): State<Arc<AppState>>, req: Request) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    Ok(Json(app.services.get::<DevicesService>().list().await?).into_response())
}

async fn approve(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    // An empty body (no Content-Type) approves for the approving user.
    let input = if req.headers().contains_key(header::CONTENT_TYPE) {
        parse_body(req, |_: &ApproveDeviceInput| Ok(())).await?
    } else {
        ApproveDeviceInput { user_id: None }
    };
    Ok(Json(
        app.services
            .get::<DevicesService>()
            .approve(&id, input)
            .await?,
    )
    .into_response())
}

async fn reject(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    Ok(Json(app.services.get::<DevicesService>().reject(&id).await?).into_response())
}

async fn revoke(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    Ok(Json(app.services.get::<DevicesService>().revoke(&id).await?).into_response())
}

async fn rename(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    let input: UpdateDeviceInput =
        parse_body(req, |i: &UpdateDeviceInput| validate_device_name(&i.name)).await?;
    Ok(Json(
        app.services
            .get::<DevicesService>()
            .rename(&id, &input.name)
            .await?,
    )
    .into_response())
}

async fn remove(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    app.services.get::<DevicesService>().remove(&id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn revoke_session(
    State(app): State<Arc<AppState>>,
    Path((id, session_id)): Path<(String, String)>,
    req: Request,
) -> Result<Response, ApiError> {
    guard(&app, &req)?;
    Ok(Json(
        app.services
            .get::<DevicesService>()
            .revoke_session(&id, &session_id)
            .await?,
    )
    .into_response())
}

/// `/api/forward-auth` and `/api/devices/*`.
pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(FORWARD_AUTH_PATH, get(forward_auth))
        .route(DEVICE_REQUEST_PATH, post(create_request).get(poll_request))
        .route("/api/devices", get(list))
        .route("/api/devices/{id}/approve", post(approve))
        .route("/api/devices/{id}/reject", post(reject))
        .route("/api/devices/{id}/revoke", post(revoke))
        .route(
            "/api/devices/{id}",
            axum::routing::patch(rename).delete(remove),
        )
        .route(
            "/api/devices/{id}/sessions/{session_id}",
            delete(revoke_session),
        )
}

fn invalid_code_page(rd_href: &str, rd_host: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>AWM device</title></head>\n<body style=\"font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem\">\n<h1>{}</h1>\n<p><a href=\"{}\">Continue to {}</a></p>\n</body></html>",
        escape_html(DEVICE_INVALID_CODE),
        escape_html(rd_href),
        escape_html(rd_host)
    )
}

/// `GET /devices/connect`: the bounce for a registered device, else the SPA (`next()` in Node).
async fn connect(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Result<Response, ApiError> {
    let (h, client) = (req.headers().clone(), client_of(&req));
    let cfg = &app.devices_cfg;
    let rd = match q.get("rd") {
        Some(p) => match valid_rd(cfg, Some(p), portal_host_of(cfg, &h).as_deref()) {
            Some(rd) => Some(rd),
            None => {
                return Ok(no_store(text(
                    StatusCode::BAD_REQUEST,
                    "Invalid rd: expected an http(s) URL of a service host",
                )));
            }
        },
        None => None,
    };
    let devices = app.services.get::<DevicesService>();
    let token = get_cookie(&h, DEVICE_COOKIE);
    #[allow(clippy::type_complexity)]
    let mut cookie_res: Option<Box<dyn FnOnce(&mut Response) + Send>> = None;
    if let Some(t) = token.as_deref().filter(|t| !t.is_empty()) {
        if let Some(device) = devices.approved_by_token(Some(t)).await? {
            let (t_owned, secure) = (t.to_string(), client.secure());
            cookie_res = Some(Box::new(move |r| {
                set_cookie(
                    r,
                    DEVICE_COOKIE,
                    &t_owned,
                    &cookie_opts(secure, DEVICE_COOKIE_MAX_AGE_S),
                )
            }));
            devices
                .touch(&device.id, display_ip(&h, &client).as_deref())
                .await?;
            if let Some(rd) = rd {
                let code = devices
                    .mint_code(&device.id, &rd.hostname.to_lowercase(), &rd.href())
                    .await?;
                let mut res = redirect(&format!(
                    "{}://{}{DEVICE_CALLBACK_PREFIX}/callback?code={}&rd={}",
                    rd.scheme,
                    rd.host(),
                    crate::cookies::encode_uri_component(&code),
                    crate::cookies::encode_uri_component(&rd.href())
                ));
                if let Some(f) = cookie_res.take() {
                    f(&mut res);
                }
                res.headers_mut().insert(
                    header::REFERRER_POLICY,
                    HeaderValue::from_static("no-referrer"),
                );
                return Ok(no_store(res));
            }
        } else if devices.is_stale_token(Some(t)).await? {
            let secure = client.secure();
            cookie_res = Some(Box::new(move |r| {
                delete_cookie(r, DEVICE_COOKIE, "/", secure)
            }));
        }
    }
    // The web app renders the connect page (name form, waiting, "Device connected").
    let mut res = static_files::serve(&app, &Method::GET, DEVICE_CONNECT_PATH).await;
    if let Some(f) = cookie_res {
        f(&mut res);
    }
    Ok(no_store(res))
}

/// `GET /__awm/callback`: consumes the code and sets the host session cookie.
async fn callback(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Result<Response, ApiError> {
    let (h, client) = (req.headers().clone(), client_of(&req));
    let cfg = &app.devices_cfg;
    let mut res = (|| async {
        let Some(host) = original_host_of(cfg, &h) else {
            return Ok::<_, ApiError>(text(
                StatusCode::BAD_REQUEST,
                "Missing or invalid original host",
            ));
        };
        let rd = valid_rd(
            cfg,
            q.get("rd").map(String::as_str),
            portal_host_of(cfg, &h).as_deref(),
        );
        let Some(rd) = rd.filter(|r| r.hostname.to_lowercase() == host) else {
            return Ok(text(StatusCode::BAD_REQUEST, "Invalid rd"));
        };
        let token = app
            .services
            .get::<DevicesService>()
            .consume_code(
                q.get("code").map(String::as_str),
                &host,
                &rd.href(),
                display_ip(&h, &client).as_deref(),
            )
            .await?;
        let Some(token) = token else {
            return Ok((
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "text/html; charset=UTF-8")],
                invalid_code_page(&rd.href(), &rd.host()),
            )
                .into_response());
        };
        let mut res = redirect(&rd.href());
        set_cookie(
            &mut res,
            DEVICE_SESSION_COOKIE,
            &token,
            &cookie_opts(client.secure(), DEVICE_COOKIE_MAX_AGE_S),
        );
        Ok(res)
    })()
    .await?;
    res = no_store(res);
    res.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    Ok(res)
}

async fn callback_404() -> Response {
    json_error(StatusCode::NOT_FOUND, "Not found")
}

/// Routes at the app root (not under `/api`, so no auth guard; the Host guard applies).
pub fn portal_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(DEVICE_CONNECT_PATH, get(connect))
        .route(&format!("{DEVICE_CALLBACK_PREFIX}/callback"), get(callback))
        .route(DEVICE_CALLBACK_PREFIX, axum::routing::any(callback_404))
        .route(
            &format!("{DEVICE_CALLBACK_PREFIX}/{{*rest}}"),
            axum::routing::any(callback_404),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ported from devices.test.ts "isPublicDeviceRequest".
    #[test]
    fn public_device_routes() {
        assert!(is_public_device_request(&Method::GET, FORWARD_AUTH_PATH));
        assert!(!is_public_device_request(&Method::POST, FORWARD_AUTH_PATH));
        assert!(is_public_device_request(&Method::POST, DEVICE_REQUEST_PATH));
        assert!(!is_public_device_request(
            &Method::DELETE,
            DEVICE_REQUEST_PATH
        ));
        assert!(!is_public_device_request(&Method::GET, "/api/devices"));
    }

    #[test]
    fn header_text_is_percent_encoded_outside_ascii() {
        assert_eq!(header_safe("Cam 1"), "Cam 1");
        assert_eq!(header_safe("Küche"), "K%C3%BCche");
    }
}
