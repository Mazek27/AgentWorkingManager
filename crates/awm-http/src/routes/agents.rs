//! REST routes of `agents` (`http/routes/agents.ts`): list, register, secret rotation, patch, pause / stop, heartbeat,
//! tool-call trace, inbox and answers. The plugin hooks call most of them.

use super::projects::{bad, no_check, query};
use crate::AppState;
use crate::actor::{AGENT_HEADER, ActingAgent, verify_acting_agent};
use crate::auth::can_manage_users;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::agent_cost::AgentCostService;
use awm_core::services::agent_credentials::agent_credential_of;
use awm_core::services::agent_parks::AgentParksService;
use awm_core::services::agents::{
    AgentsService, RegisterOptions, control_of, register_agent_result,
};
use awm_core::services::context::Actor;
use awm_core::services::messages::MessagesService;
use awm_core::services::questions::QuestionsService;
use awm_core::services::tasks::TasksService;
use awm_core::services::tool_calls::ToolCallsService;
use awm_shared::model_a::StopAgentInput;
use awm_shared::model_a::{
    Agent, AgentControl, InboxSummary, Question, StopAckInput, UpdateAgentInput,
    validate_stop_agent_input, validate_update_agent_input,
};
use awm_shared::model_a::{
    AgentPark, ParkAgentInput, WakeAgentInput, validate_park_agent_input, validate_wake_agent_input,
};
use awm_shared::model_b::{
    RegisterAgentInput, RotateAgentSecretResult, ToolCallStartInput, ToolCallsBatch,
    ToolCallsPostResult, ToolCallsResult, validate_register_agent_input,
    validate_tool_call_start_input, validate_tool_calls_batch,
};
use awm_shared::model_c::{
    AgentAnswersQuery, AgentCost, ListAgentsQuery, MarkMessagesReadInput, MarkMessagesReadResult,
    validate_agent_answers_query,
};
use axum::body::{Body, to_bytes};
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// `GET /api/agents`: removed agents only with `?includeRemoved=true` or `?removedRelatives=true`.
async fn list(State(app): App, RawQuery(q): RawQuery) -> Result<Json<Vec<Agent>>, ApiError> {
    let q: ListAgentsQuery = query(
        q.as_deref(),
        &[],
        &["includeRemoved", "removedRelatives"],
        no_check,
    )?;
    let rows = app
        .services
        .get::<AgentsService>()
        .list_query(None, &q)
        .await?;
    let mut c = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    Ok(Json(
        app.services
            .get::<AccessService>()
            .filter_visible(&mut c, rows, |a| a.project_id.as_str(), None)
            .await?,
    ))
}

/// `GET /api/agents/effort`: measured effort cost per agent, all time.
async fn effort(State(app): App) -> Result<Json<Vec<AgentCost>>, ApiError> {
    let rows = app.services.get::<AgentCostService>().list().await?;
    let mut c = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    Ok(Json(
        app.services
            .get::<AccessService>()
            .filter_visible(&mut c, rows, |a| a.project_id.as_str(), None)
            .await?,
    ))
}

/// `POST /api/agents/register` (plugin hooks): same input and result as the MCP `register_agent` tool.
async fn register(State(app): App, req: Request) -> Result<Json<Value>, ApiError> {
    let input: RegisterAgentInput = parse_body(req, validate_register_agent_input).await?;
    let protocol = input.protocol_version;
    let r = app
        .services
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await?;
    let mut out = json_of(&register_agent_result(&r, protocol));
    // Node writes `appType`, `appTypeId` and `budgetUsd` as `null` on a REST task.
    if let Some(Value::Array(tasks)) = out.get_mut("claimableTasks") {
        for t in tasks.iter_mut().filter_map(Value::as_object_mut) {
            for k in ["appType", "appTypeId", "budgetUsd"] {
                t.entry(k).or_insert(Value::Null);
            }
        }
    }
    Ok(Json(out))
}

fn json_of<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

/// `POST /api/agents/:id/secret`: a new secret (admin or the local owner only); returned once.
async fn rotate_secret(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<RotateAgentSecretResult>, ApiError> {
    if !can_manage_users() {
        return Err(AwmError::Forbidden(
            "Forbidden: only an admin can issue an agent secret".into(),
        )
        .into());
    }
    let secret = app
        .services
        .get::<AgentsService>()
        .rotate_secret(&id)
        .await?;
    Ok(Json(RotateAgentSecretResult {
        agent_credential: agent_credential_of(&id, &secret),
        agent_id: id,
        agent_secret: secret,
    }))
}

/// `GET /api/agents/:id`: the poll target of hooks and workers. 404 unknown agent.
async fn get_one(State(app): App, Path(id): Path<String>) -> Result<Json<Agent>, ApiError> {
    Ok(Json(
        app.services.get::<AgentsService>().must_get(&id).await?,
    ))
}

/// `PATCH /api/agents/:id`: role / description (null clears) and `paused` (+ `reason`).
async fn patch(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Agent>, ApiError> {
    let input: UpdateAgentInput = parse_body(req, validate_update_agent_input).await?;
    let svc = app.services.get::<AgentsService>();
    let mut agent = match input.paused {
        None => svc.must_get(&id).await?,
        Some(p) => {
            let reason = input.reason.flatten();
            svc.set_paused(&id, p, reason.as_deref(), &actor).await?
        }
    };
    if let Some(role) = input.role {
        agent = svc
            .update_role(&id, role, actor.agent_id.as_deref())
            .await?;
    }
    if let Some(d) = input.description {
        agent = svc
            .update_description(&id, d.as_deref(), actor.agent_id.as_deref())
            .await?;
    }
    Ok(Json(agent))
}

/// `POST /api/agents/:id/stop`: human only (409 for an agent). Idempotent.
async fn stop(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Agent>, ApiError> {
    let input: StopAgentInput = parse_body(req, validate_stop_agent_input).await?;
    Ok(Json(
        app.services
            .get::<AgentsService>()
            .request_stop(&id, input.reason.as_deref(), &actor)
            .await?,
    ))
}

/// `DELETE /api/agents/:id/stop`: cancels a pending stop request; human only.
async fn cancel_stop(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Agent>, ApiError> {
    Ok(Json(
        app.services
            .get::<AgentsService>()
            .cancel_stop(&id, &actor)
            .await?,
    ))
}

/// `POST /api/agents/:id/stop-ack`: the agent confirms a stop request (plugin Stop hook, worker).
async fn stop_ack(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<StatusCode, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    let input: StopAckInput = parse_body(req, no_check).await?;
    app.services
        .get::<AgentsService>()
        .ack_stop(&id, &input.released_task_ids)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/agents/:id/heartbeat`: refreshes lastSeenAt and answers the agent's `AgentControl`.
async fn heartbeat(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
) -> Result<Json<AgentControl>, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    let agent = app.services.get::<AgentsService>().heartbeat(&id).await?;
    Ok(Json(control_of(&agent)))
}

/// The park routes are the parked agent's own: the path agent is verified like the heartbeat's, and `x-awm-agent-id`
/// must name it too, so no other agent (a parent included) acts on its record.
async fn own_park(
    app: &AppState,
    parts: &Parts,
    actor: Actor,
    id: &str,
) -> Result<Actor, ApiError> {
    verify_acting_agent(app, parts, id).await?;
    if actor.agent_id.as_deref() != Some(id) {
        return Err(ApiError::Domain(AwmError::Forbidden(format!(
            "Only the agent itself can use its park record: send {AGENT_HEADER}: {id}"
        ))));
    }
    Ok(actor)
}

/// The id of a task named in a body (the access guard only sees the path): one the request's user cannot see answers
/// like an unknown one, with the reference as sent, so a key does not resolve to an id.
async fn visible_task(app: &AppState, reference: &str) -> Result<String, AwmError> {
    let id = app
        .services
        .get::<TasksService>()
        .resolve_ref(reference)
        .await?;
    let access = app.services.get::<AccessService>();
    let mut conn = app.services.ctx().db.pool().acquire().await?;
    access
        .assert_resource(&mut conn, AccessKind::Task, &id, None)
        .await
        .map_err(|e| match e {
            AwmError::NotFound(_) => AwmError::not_found("Task", reference, None),
            e => e,
        })?;
    Ok(id)
}

/// `PUT /api/agents/:id/park`: records what the agent waits for; `taskId` may be a task key.
async fn park(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<AgentPark>, ApiError> {
    let actor = own_park(&app, &parts, actor, &id).await?;
    let mut input: ParkAgentInput = parse_body(req, validate_park_agent_input).await?;
    input.task_id = visible_task(&app, &input.task_id).await?;
    Ok(Json(
        app.services
            .get::<AgentParksService>()
            .park(&id, input, &actor)
            .await?,
    ))
}

/// `DELETE /api/agents/:id/park`: the wait ended; 204 also without a record.
async fn unpark(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    parts: Parts,
) -> Result<StatusCode, ApiError> {
    let actor = own_park(&app, &parts, actor, &id).await?;
    app.services
        .get::<AgentParksService>()
        .unpark(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/agents/:id/park/wake`: claims the one wake (or gives it back with `returnClaim`); a second claim is 409.
async fn park_wake(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<AgentPark>, ApiError> {
    let actor = own_park(&app, &parts, actor, &id).await?;
    let input: WakeAgentInput = parse_body(req, validate_wake_agent_input).await?;
    Ok(Json(
        app.services
            .get::<AgentParksService>()
            .wake(&id, input, &actor)
            .await?,
    ))
}

/// `POST /api/agents/:id/tool-calls`: a batch of finished tool calls (PostToolUse hook).
async fn tool_calls_add(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<ToolCallsPostResult>, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    let input: ToolCallsBatch = parse_body(req, validate_tool_calls_batch).await?;
    Ok(Json(
        app.services
            .get::<ToolCallsService>()
            .add(&id, &input.calls)
            .await?,
    ))
}

/// `POST /api/agents/:id/tool-calls/start`: a call has started (PreToolUse).
async fn tool_calls_start(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    let input: ToolCallStartInput = parse_body(req, validate_tool_call_start_input).await?;
    let (agent_id, enabled) = app
        .services
        .get::<ToolCallsService>()
        .start(&id, &input)
        .await?;
    Ok(Json(json!({ "agentId": agent_id, "enabled": enabled })))
}

/// `DELETE /api/agents/:id/tool-calls/running`: the session stopped (Stop hook).
async fn tool_calls_clear(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
) -> Result<StatusCode, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    app.services
        .get::<ToolCallsService>()
        .clear_running(&id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/agents/:id/tool-calls`: the agent's buffered tool calls, newest first.
async fn tool_calls_list(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<ToolCallsResult>, ApiError> {
    Ok(Json(
        app.services.get::<ToolCallsService>().list(&id).await?,
    ))
}

/// `GET /api/agents/:id/inbox`: unread counts per kind and the newest unread messages; marks nothing read.
async fn inbox(State(app): App, Path(id): Path<String>) -> Result<Json<InboxSummary>, ApiError> {
    Ok(Json(
        app.services.get::<MessagesService>().inbox(&id).await?,
    ))
}

/// `GET /api/agents/:id/answers?since=`: answers to the agent's questions since `since`. Read-only.
async fn answers(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Question>>, ApiError> {
    let q: AgentAnswersQuery = query(q.as_deref(), &[], &[], validate_agent_answers_query)?;
    app.services.get::<AgentsService>().must_get(&id).await?;
    Ok(Json(
        app.services
            .get::<QuestionsService>()
            .list_answered_by(&id, q.since.as_deref())
            .await?,
    ))
}

/// `POST /api/agents/:id/inbox/read`: marks the agent's messages read up to `upTo` or everything visible. The body is
/// optional (empty = everything).
async fn inbox_read(
    State(app): App,
    Path(id): Path<String>,
    parts: Parts,
    req: Request,
) -> Result<Json<MarkMessagesReadResult>, ApiError> {
    verify_acting_agent(&app, &parts, &id).await?;
    #[derive(Deserialize, Default, schemars::JsonSchema)]
    #[serde(rename_all = "camelCase")]
    struct Body_ {
        up_to: Option<String>,
    }
    let (head, body) = req.into_parts();
    let bytes = to_bytes(body, usize::MAX)
        .await
        .map_err(|_| bad("Invalid JSON body"))?;
    let up_to = if bytes.iter().all(u8::is_ascii_whitespace) {
        None
    } else {
        let req = Request::from_parts(head, Body::from(bytes));
        let b: Body_ = parse_body(req, no_check).await?;
        b.up_to
    };
    Ok(Json(
        app.services
            .get::<MessagesService>()
            .mark_read(MarkMessagesReadInput {
                agent_id: id,
                up_to,
            })
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/agents", get(list))
        .route("/api/agents/effort", get(effort))
        .route("/api/agents/register", post(register))
        .route("/api/agents/{id}/secret", post(rotate_secret))
        .route("/api/agents/{id}", get(get_one).patch(patch))
        .route("/api/agents/{id}/stop", post(stop).delete(cancel_stop))
        .route("/api/agents/{id}/stop-ack", post(stop_ack))
        .route("/api/agents/{id}/heartbeat", post(heartbeat))
        .route("/api/agents/{id}/park", put(park).delete(unpark))
        .route("/api/agents/{id}/park/wake", post(park_wake))
        .route(
            "/api/agents/{id}/tool-calls",
            get(tool_calls_list).post(tool_calls_add),
        )
        .route("/api/agents/{id}/tool-calls/start", post(tool_calls_start))
        .route(
            "/api/agents/{id}/tool-calls/running",
            axum::routing::delete(tool_calls_clear),
        )
        .route("/api/agents/{id}/inbox", get(inbox))
        .route("/api/agents/{id}/answers", get(answers))
        .route("/api/agents/{id}/inbox/read", post(inbox_read))
}
