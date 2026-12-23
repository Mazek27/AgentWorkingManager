//! REST routes of `questions` (`http/routes/questions.ts`, CONTRACT "Questions"): the human (or an agent via
//! `x-awm-agent-id`) answers or cancels.

use super::projects::query;
use crate::AppState;
use crate::actor::{ActingAgent, names_agent};
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::questions::{CancelReason, QuestionsService};
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::Question;
use awm_shared::model_c::{
    AllQuestionsQuery, AnswerQuestionInput, CancelQuestionInput, QuestionWithProject,
    validate_all_questions_query, validate_answer_question_input, validate_cancel_question_input,
};
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::header;
use axum::routing::{get, post};
use axum::{Json, Router};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// `GET /api/questions`: the questions of every project the caller sees, with `projectName`.
async fn list(
    State(app): App,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<QuestionWithProject>>, ApiError> {
    let q: AllQuestionsQuery = query(q.as_deref(), &["limit"], &[], validate_all_questions_query)?;
    let visible = {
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
            .visible_project_ids(&mut c, None)
            .await?
    };
    Ok(Json(
        app.services
            .get::<QuestionsService>()
            .list_across(q.status, q.limit, &visible)
            .await?,
    ))
}

/// `POST /api/questions/:id/answer`. Any agent header (even an unknown id) counts as an agent for a provisional
/// decision, which only a human settles.
async fn answer(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Question>, ApiError> {
    let agent_request = names_agent(req.headers());
    let input: AnswerQuestionInput = parse_body(req, validate_answer_question_input).await?;
    Ok(Json(
        app.services
            .get::<TasksService>()
            .answer_question(&id, input, &actor, agent_request)
            .await?,
    ))
}

/// `POST /api/questions/:id/cancel`: the body is optional, `{reason?}` (no body, a non-JSON one or an empty one = no
/// reason).
async fn cancel(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Question>, ApiError> {
    let has_json = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().starts_with("application/json"));
    let (head, body) = req.into_parts();
    let bytes = if has_json {
        axum::body::to_bytes(body, usize::MAX)
            .await
            .unwrap_or_default()
    } else {
        Default::default()
    };
    let input: CancelQuestionInput = if bytes.iter().all(u8::is_ascii_whitespace) {
        CancelQuestionInput { reason: None }
    } else {
        let req = Request::from_parts(head, axum::body::Body::from(bytes));
        parse_body(req, validate_cancel_question_input).await?
    };
    Ok(Json(
        app.services
            .get::<QuestionsService>()
            .cancel(
                &id,
                &actor,
                CancelReason::Cancelled,
                input.reason.as_deref(),
            )
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/questions", get(list))
        .route("/api/questions/{id}/answer", post(answer))
        .route("/api/questions/{id}/cancel", post(cancel))
}
