//! REST routes of `/api/comments/{id}` (`http/routes/comments.ts`); listing and adding live under
//! `/api/tasks/{id}/comments`.

use super::tasks::no_check;
use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::comments::CommentsService;
use awm_core::services::reactions::ReactionsService;
use awm_shared::model_a::{ReactResult, ReactionTargetKind, ToggleReactionInput};
use awm_shared::model_b::{Comment, EditCommentInput, validate_edit_comment_input};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{patch, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// Edit the body (author only; 409 otherwise and for a deleted comment).
async fn edit(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Comment>, ApiError> {
    let input: EditCommentInput = parse_body(req, validate_edit_comment_input).await?;
    Ok(Json(
        app.services
            .get::<CommentsService>()
            .edit(&id, &input, &actor)
            .await?,
    ))
}

/// Soft delete (author or admin; 409 otherwise).
async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    app.services
        .get::<CommentsService>()
        .remove(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Toggle the viewer's emoji reaction (CONTRACT "Reactions"); 409 for a deleted comment.
async fn react(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<ReactResult>, ApiError> {
    let input: ToggleReactionInput = parse_body(req, no_check).await?;
    Ok(Json(
        app.services
            .get::<ReactionsService>()
            .toggle(ReactionTargetKind::Comment, &id, input.emoji, &actor)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/comments/{id}", patch(edit).delete(remove))
        .route("/api/comments/{id}/reactions", post(react))
}
