//! REST routes of `users` (`http/routes/users.ts`, CONTRACT "Users"): everyone may list the users; creating, changing
//! and issuing a login link need an admin (or the anonymous local owner, see `can_manage_users`). Tokens appear only in
//! the create / token answers.

use crate::AppState;
use crate::auth::can_manage_users;
use crate::errors::{ApiError, json_error};
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::request_user::current_user;
use awm_core::services::users::{UsersService, mask_issued, mask_user};
use awm_shared::model_d::{
    CreateUserInput, UpdateUserInput, normalize_email, validate_create_user, validate_update_user,
};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use std::sync::Arc;

fn forbidden() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "Forbidden: only an admin can manage users",
    )
}

async fn list(State(app): State<Arc<AppState>>) -> Result<Response, ApiError> {
    let viewer = current_user();
    let users = app.services.get::<UsersService>().list().await?;
    let masked: Vec<_> = users
        .into_iter()
        .map(|u| mask_user(u, viewer.as_ref()))
        .collect();
    Ok(Json(masked).into_response())
}

/// Memberships of the projects the caller sees (CONTRACT "Project access").
async fn memberships(State(app): State<Arc<AppState>>) -> Result<Response, ApiError> {
    let mut conn = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    let rows = app
        .services
        .get::<AccessService>()
        .memberships(&mut conn, None)
        .await?;
    Ok(Json(rows).into_response())
}

async fn create(State(app): State<Arc<AppState>>, req: Request) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    let mut input: CreateUserInput = parse_body(req, validate_create_user).await?;
    // zod `EmailSchema` trims and lower-cases.
    input.email = input.email.as_deref().map(normalize_email);
    let issued = app.services.get::<UsersService>().create(input).await?;
    Ok((
        StatusCode::CREATED,
        Json(mask_issued(issued, current_user().as_ref())),
    )
        .into_response())
}

async fn update(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    let mut input: UpdateUserInput = parse_body(req, validate_update_user).await?;
    if let Some(Some(e)) = &mut input.email {
        *e = normalize_email(e);
    }
    let user = app
        .services
        .get::<UsersService>()
        .update(&id, input)
        .await?;
    Ok(Json(mask_user(user, current_user().as_ref())).into_response())
}

async fn issue_token(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if !can_manage_users() {
        return Ok(forbidden());
    }
    let issued = app.services.get::<UsersService>().issue_token(&id).await?;
    Ok(Json(mask_issued(issued, current_user().as_ref())).into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/users", get(list).post(create))
        .route("/api/users/memberships", get(memberships))
        .route("/api/users/{id}", patch(update))
        .route("/api/users/{id}/token", post(issue_token))
}
