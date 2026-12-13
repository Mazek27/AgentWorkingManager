//! REST routes of `messages` (`http/routes/messages.ts`, CONTRACT "Messages"). The sender is the `x-awm-agent-id` header
//! agent, else the human (UI); a body `agentId` is ignored so the UI cannot post as an agent by accident.

use super::projects::no_check;
use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::messages::{MessagesService, PostOptions};
use awm_core::services::reactions::ReactionsService;
use awm_shared::model_a::{Message, ReactResult, ReactionTargetKind, ToggleReactionInput};
use awm_shared::model_c::{PostMessageInput, validate_post_message_input};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// `POST /api/messages`.
async fn post_message(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    req: Request,
) -> Result<(StatusCode, Json<Message>), ApiError> {
    let mut input: PostMessageInput = parse_body(req, validate_post_message_input).await?;
    input.agent_id = None;
    let mut c = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    app.services
        .get::<AccessService>()
        .assert_project(&mut c, &input.project_id, None)
        .await?;
    drop(c);
    let m = app
        .services
        .get::<MessagesService>()
        .post(input, &actor, PostOptions::default())
        .await?;
    Ok((StatusCode::CREATED, Json(m)))
}

/// `POST /api/messages/:id/reactions`: toggles the viewer's emoji reaction (CONTRACT "Reactions").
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
            .toggle(ReactionTargetKind::Message, &id, input.emoji, &actor)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/messages", post(post_message))
        .route("/api/messages/{id}/reactions", post(react))
}
