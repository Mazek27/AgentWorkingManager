//! REST routes of `decisions` (`http/routes/decisions.ts`, CONTRACT "Decision log"): `/api/decisions/:id`; list and create
//! live under `/api/projects/:id/decisions` (`routes/projects.rs`).

use super::projects::no_check;
use crate::AppState;
use crate::actor::{ActingAgent, is_human_request};
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::decisions::DecisionsService;
use awm_shared::model_b::{
    Decision, DecisionVoteInput, DecisionVoter, UpdateDecisionInput, validate_update_decision_input,
};
use axum::extract::{Path, Request, State};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// `GET /api/decisions/:id`.
async fn get_one(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Decision>, ApiError> {
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .must_get(&id, &actor)
            .await?,
    ))
}

/// `PATCH /api/decisions/:id`.
async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Decision>, ApiError> {
    let agent_request = !is_human_request(&req);
    let input: UpdateDecisionInput = parse_body(req, validate_update_decision_input).await?;
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .update(&id, input, &actor, agent_request)
            .await?,
    ))
}

/// `POST /api/decisions/:id/revoke`: ends a standing grant; 403 unless a human request.
async fn revoke(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Decision>, ApiError> {
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .revoke_grant(&id, &actor, !is_human_request(&req))
            .await?,
    ))
}

/// `PUT /api/decisions/:id/vote`.
async fn vote(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Decision>, ApiError> {
    let input: DecisionVoteInput = parse_body(req, no_check).await?;
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .set_vote(&id, input.vote, &actor)
            .await?,
    ))
}

/// `DELETE /api/decisions/:id/vote`.
async fn clear_vote(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Decision>, ApiError> {
    Ok(Json(
        app.services
            .get::<DecisionsService>()
            .clear_vote(&id, &actor)
            .await?,
    ))
}

/// `GET /api/decisions/:id/votes`.
async fn votes(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Vec<DecisionVoter>>, ApiError> {
    let svc = app.services.get::<DecisionsService>();
    // Node: `mustGet(id)` with no actor, then the voters (the access guard already hid other projects).
    svc.must_get(&id, &actor).await?;
    Ok(Json(svc.voters_of(&id).await?))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/decisions/{id}", get(get_one).patch(update))
        .route("/api/decisions/{id}/revoke", post(revoke))
        .route("/api/decisions/{id}/vote", put(vote).delete(clear_vote))
        .route("/api/decisions/{id}/votes", get(votes))
}
