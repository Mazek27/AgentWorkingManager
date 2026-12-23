//! Project access guard of the REST API (`http/project-access.ts`, CONTRACT "Project access"): an id-addressed resource
//! of a project the request's user cannot see answers the same 404 as an unknown id, before its handler runs.

use crate::actor::header_agent_id;
use crate::errors::ApiError;
use crate::validate::percent_decode;
use crate::{AppState, is_api_path};
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::agents::AgentsService;
use axum::extract::{Request, State};
use axum::http::Method;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use std::sync::Arc;

/// Id-addressed `/api` prefixes and the resource kind their first segment names. Every route under them is checked.
/// GitHub routes and saved views are covered by their project / task prefix.
const SCOPED: [(&str, AccessKind); 21] = [
    ("/api/projects/", AccessKind::Project),
    ("/api/tasks/", AccessKind::Task),
    ("/api/subtasks/", AccessKind::Subtask),
    ("/api/criteria/", AccessKind::Criterion),
    ("/api/documents/", AccessKind::Document),
    ("/api/questions/", AccessKind::Question),
    ("/api/decisions/", AccessKind::Decision),
    ("/api/labels/", AccessKind::Label),
    ("/api/app-types/", AccessKind::AppType),
    ("/api/fields/", AccessKind::Field),
    ("/api/milestones/", AccessKind::Milestone),
    ("/api/sprints/", AccessKind::Sprint),
    ("/api/schedules/", AccessKind::Schedule),
    ("/api/templates/", AccessKind::Template),
    ("/api/webhooks/", AccessKind::Webhook),
    ("/api/webhook-deliveries/", AccessKind::WebhookDelivery),
    ("/api/agents/", AccessKind::Agent),
    ("/api/comments/", AccessKind::Comment),
    ("/api/messages/", AccessKind::Message),
    ("/api/workers/", AccessKind::Agent),
    ("/api/worker-runs/", AccessKind::WorkerRun),
];

/// The register routes are names, not agent ids (they check the project by name themselves).
const NOT_AN_ID: [&str; 2] = ["/api/agents/register", "/api/workers/register"];

/// `/api` routes that are not id-addressed, each global or filtering / checking projects itself: `GET /projects`,
/// `GET /agents`, `GET /workers`, `/overview`, `/search`, `GET /questions` list visible projects only; `POST /projects`
/// creates one; `POST /tasks` and `POST /messages` check the body's `projectId`; the register routes answer 403 for a
/// hidden project by name; `/me/*` is the user's own feed; `/mail/*` is admin-only; the rest has no project.
pub const GLOBAL_API_ROUTES: [&str; 26] = [
    "ALL /api/auth/*",
    "ALL /api/users/*",
    "ALL /api/invites/*",
    "ALL /api/devices/*",
    "GET /api/forward-auth",
    "ALL /api/health/*",
    "ALL /api/meta/*",
    "ALL /api/config",
    "ALL /api/push/*",
    "ALL /api/me/*",
    "ALL /api/mail/*",
    "ALL /api/ws/*",
    "GET /api/search",
    "GET /api/overview",
    "GET /api/tips",
    "GET /api/questions",
    "GET /api/waiting",
    "GET /api/github/status",
    "GET /api/projects",
    "POST /api/projects",
    "POST /api/tasks",
    "POST /api/messages",
    "GET /api/agents",
    "POST /api/agents/register",
    "GET /api/workers",
    "POST /api/workers/register",
];

/// The resource an `/api` path addresses by id, or `None` for a global / list route.
pub fn scope_of(path: &str) -> Option<(AccessKind, String)> {
    if NOT_AN_ID.contains(&path) {
        return None;
    }
    for (prefix, kind) in SCOPED {
        if let Some(rest) = path.strip_prefix(prefix) {
            let id = rest.split('/').next().unwrap_or("");
            if !id.is_empty() {
                return Some((kind, percent_decode(id, false)));
            }
        }
    }
    None
}

/// Resource kinds whose writes by an agent are scoped to the agent's project (the MCP task-scoped ids).
fn agent_scoped(kind: AccessKind) -> bool {
    matches!(
        kind,
        AccessKind::Task
            | AccessKind::Subtask
            | AccessKind::Criterion
            | AccessKind::Question
            | AccessKind::Document
            | AccessKind::Comment
    )
}

async fn check(
    app: &AppState,
    method: Method,
    path: String,
    agent_id: Option<String>,
) -> Result<(), ApiError> {
    let Some((kind, id)) = scope_of(&path) else {
        return Ok(());
    };
    let access = app.services.get::<AccessService>();
    let mut conn = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(awm_core::errors::AwmError::from)?;
    access.assert_resource(&mut conn, kind, &id, None).await?;
    // CONTRACT "Project scoping of agent writes": a write naming a task-scoped resource of another project with the
    // `x-awm-agent-id` of a known agent is refused with the same Conflict (409) as MCP. Unknown agents and ids pass.
    let writes = !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS);
    if writes
        && agent_scoped(kind)
        && let Some(agent_id) = agent_id
    {
        let agents = app.services.get::<AgentsService>();
        if agents.get(&agent_id).await?.is_some()
            && let Some(project_id) = access.project_of(&mut conn, kind, &id).await?
        {
            agents.assert_in_project(&agent_id, &project_id).await?;
        }
    }
    Ok(())
}

/// Runs after the auth guard (which sets the user); WebSocket `req` reads go through the same router, so they pass it too.
pub async fn project_access_guard(
    State(app): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    if !is_api_path(req.uri().path()) {
        return next.run(req).await;
    }
    let agent_id = header_agent_id(req.headers());
    match check(
        &app,
        req.method().clone(),
        req.uri().path().to_string(),
        agent_id,
    )
    .await
    {
        Ok(()) => next.run(req).await,
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ported from project-access.test.ts "scopeOf".
    #[test]
    fn scope_of_names_the_addressed_resource() {
        assert_eq!(
            scope_of("/api/projects/p1"),
            Some((AccessKind::Project, "p1".into()))
        );
        assert_eq!(
            scope_of("/api/projects/p1/tasks"),
            Some((AccessKind::Project, "p1".into()))
        );
        assert_eq!(
            scope_of("/api/tasks/t%201/comments"),
            Some((AccessKind::Task, "t 1".into()))
        );
        assert_eq!(
            scope_of("/api/webhook-deliveries/d1"),
            Some((AccessKind::WebhookDelivery, "d1".into()))
        );
        assert_eq!(
            scope_of("/api/workers/w1"),
            Some((AccessKind::Agent, "w1".into()))
        );
        assert_eq!(scope_of("/api/projects"), None);
        assert_eq!(scope_of("/api/projects/"), None);
        assert_eq!(scope_of("/api/agents/register"), None);
        assert_eq!(scope_of("/api/workers/register"), None);
        assert_eq!(scope_of("/api/health"), None);
    }
}
