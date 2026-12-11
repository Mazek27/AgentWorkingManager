//! The MCP server at `/mcp` (`packages/server/src/mcp/`; ADR-2: rmcp 3.13, stateless streamable HTTP, JSON responses,
//! tools registered from the Node `tools/list`). Recipe for the tool tickets: `docs/plans/rust-mcp-tools.md`.
//!
//! * Transport: like Node (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) there are no sessions: every POST
//!   is one JSON-RPC exchange answered as `application/json`; GET, DELETE and the other methods answer 405 with the
//!   same JSON-RPC error body. The Host / Origin / rate limit / body limit / auth layers of `lib.rs` run before
//!   (`/mcp` is covered by them); rmcp's own host check is off for that reason.
//! * Identity: the auth guard and the agent-credentials layer put the user and the presented credentials in task-locals;
//!   rmcp runs the handler elsewhere, so `endpoint` copies them into the request as [`McpCaller`] and `wrapper::call_tool`
//!   puts them back before the tool runs.
//! * Tools: `registry` (the table, built from `contract/mcp-tools.json`), `wrapper` (what every call goes through),
//!   `results` / `related` (result shapes), `tools/<group>.rs` (the handlers, one file per group).

pub mod registry;
pub mod related;
pub mod resources;
pub mod results;
pub mod tools;
pub mod transport;
pub mod wrapper;

use crate::AppState;
use awm_core::services::Services;
use awm_core::services::access::AccessService;
use awm_core::services::agent_credentials::{AgentRequestContext, current_agent_request};
use awm_core::services::projects::ProjectsService;
use awm_core::services::protocol::{MCP_GUIDE, MCP_INSTRUCTIONS};
use awm_core::services::request_user::{RequestUser, current_user};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use rmcp::ErrorData;
use rmcp::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, Implementation, ListResourceTemplatesResult,
    ListResourcesResult, ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams,
    ReadResourceResponse, ReadResourceResult, Resource, ResourceContents, ResourceTemplate,
    ServerCapabilities, ServerConfig,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::json;
use std::sync::Arc;

pub const GUIDE_URI: &str = "awm://guide";
const JSON: &str = "application/json";
const PROJECT_TASKS_URI: &str = "awm://project/{projectId}/tasks";
const TASK_URI: &str = "awm://task/{taskId}";
/// JSON-RPC code of "resource not found" (MCP spec).
const RESOURCE_NOT_FOUND: i32 = -32002;

/// Who the request is (see the module doc).
#[derive(Clone, Default)]
pub struct McpCaller {
    pub user: Option<RequestUser>,
    pub agent_request: AgentRequestContext,
}

/// One MCP server per request, as in Node (`createMcpServer`).
#[derive(Clone)]
struct AwmMcp {
    services: Arc<Services>,
}

fn caller_of(ctx: &RequestContext<RoleServer>) -> McpCaller {
    ctx.extensions
        .get::<http::request::Parts>()
        .and_then(|p| p.extensions.get::<McpCaller>())
        .cloned()
        .unwrap_or_default()
}

fn not_found(message: &str, uri: &str) -> ErrorData {
    ErrorData::resource_not_found(
        format!("MCP error {RESOURCE_NOT_FOUND}: {message}"),
        Some(json!({ "uri": uri })),
    )
}

/// `awm://project/<id>/tasks` -> the project id; `awm://task/<id>` -> the task id (decoded, non-empty).
fn uri_variable(uri: &str, prefix: &str, suffix: &str) -> Option<String> {
    let raw = uri.strip_prefix(prefix)?.strip_suffix(suffix)?;
    let decoded = crate::validate::percent_decode(raw, false);
    (!decoded.is_empty() && !decoded.contains('/')).then_some(decoded)
}

impl ServerHandler for AwmMcp {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder()
            .enable_tools()
            .enable_tool_list_changed()
            .enable_resources()
            .enable_resources_list_changed()
            .build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("awm", env!("CARGO_PKG_VERSION")))
            .with_instructions(MCP_INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _ctx: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(
            registry::registry().tools(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let spec = registry::registry().get(&request.name).cloned();
        let result = wrapper::call_tool(
            self.services.clone(),
            caller_of(&ctx),
            spec,
            &request.name,
            request.arguments,
            ctx.ct.clone(),
        )
        .await;
        Ok(result.into())
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        let mut resources = vec![
            Resource::new(GUIDE_URI, "guide")
                .with_title("AWM agent protocol guide")
                .with_description("The full agent protocol: every rule of the short MCP instructions with its details (planning, labels, fields, criteria, review gate, decisions, roles, leases, numbers).")
                .with_mime_type("text/markdown"),
        ];
        let caller = caller_of(&ctx);
        let services = self.services.clone();
        let projects =
            awm_core::services::request_user::run_as_user(caller.user.clone(), async move {
                let all = services.get::<ProjectsService>().list().await?;
                let mut c = services
                    .ctx()
                    .db
                    .pool()
                    .acquire()
                    .await
                    .map_err(awm_core::errors::AwmError::from)?;
                services
                    .get::<AccessService>()
                    .filter_visible(&mut c, all, |p| p.project.id.as_str(), None)
                    .await
            })
            .await
            .map_err(|e| ErrorData::internal_error(e.message().to_owned(), None))?;
        for p in projects {
            let (id, name, n) = (&p.project.id, &p.project.name, &p.task_counts);
            resources.push(
                Resource::new(
                    format!("awm://project/{}/tasks", urlencode(id)),
                    format!("{name} tasks"),
                )
                .with_title(format!("{name} tasks"))
                .with_description(format!(
                    "{} tasks, {} in progress, {} blocked",
                    n.total, n.in_progress, n.blocked
                ))
                .with_mime_type(JSON),
            );
        }
        let services = self.services.clone();
        let open = awm_core::services::request_user::run_as_user(caller.user, async move {
            let refs = services
                .get::<awm_core::services::tasks::TasksService>()
                .list_open_refs(resources::RESOURCE_LIST_LIMIT)
                .await?;
            let mut c = services
                .ctx()
                .db
                .pool()
                .acquire()
                .await
                .map_err(awm_core::errors::AwmError::from)?;
            services
                .get::<AccessService>()
                .filter_visible(&mut c, refs, |t| t.project_id.as_str(), None)
                .await
        })
        .await
        .map_err(|e| ErrorData::internal_error(e.message().to_owned(), None))?;
        for t in open {
            resources.push(
                Resource::new(format!("awm://task/{}", urlencode(&t.id)), t.title.clone())
                    .with_title(t.title.clone())
                    .with_description(format!(
                        "[{}] {} #{}",
                        serde_json::to_value(t.status)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_owned))
                            .unwrap_or_default(),
                        t.project_name,
                        t.id
                    ))
                    .with_mime_type(JSON),
            );
        }
        Ok(ListResourcesResult::with_all_items(resources))
    }

    async fn list_resource_templates(
        &self,
        _request: Option<PaginatedRequestParams>,
        _ctx: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        let templates = vec![
            ResourceTemplate::new(PROJECT_TASKS_URI, "project-tasks")
                .with_title("Project tasks")
                .with_description("All tasks of a project with subtask counts (same JSON as list_tasks; archived tasks excluded).")
                .with_mime_type(JSON),
            ResourceTemplate::new(TASK_URI, "task")
                .with_title("Task")
                .with_description(format!(
                    "One task with subtasks, notes and the last {} activity entries (same JSON as get_task).",
                    results::MCP_TASK_ACTIVITY_LIMIT
                ))
                .with_mime_type(JSON),
        ];
        Ok(ListResourceTemplatesResult::with_all_items(templates))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        let uri = request.uri;
        if uri == GUIDE_URI {
            let mut c = ResourceContents::text(MCP_GUIDE, uri);
            if let ResourceContents::TextResourceContents { mime_type, .. } = &mut c {
                *mime_type = Some("text/markdown".into());
            }
            return Ok(ReadResourceResult::new(vec![c]).into());
        }
        let project = uri_variable(&uri, "awm://project/", "/tasks");
        let task = uri_variable(&uri, "awm://task/", "");
        let (kind, id) = match (project, task) {
            (Some(p), _) => (awm_core::services::access::AccessKind::Project, p),
            (_, Some(t)) => (awm_core::services::access::AccessKind::Task, t),
            _ => {
                return Err(ErrorData::invalid_params(
                    format!("MCP error -32602: Resource {uri} not found"),
                    None,
                ));
            }
        };
        let services = self.services.clone();
        let caller = caller_of(&ctx);
        let known = awm_core::services::request_user::run_as_user(caller.user, async move {
            let mut c = services
                .ctx()
                .db
                .pool()
                .acquire()
                .await
                .map_err(awm_core::errors::AwmError::from)?;
            let access = services.get::<AccessService>();
            access.assert_resource(&mut c, kind, &id, None).await?;
            Ok::<_, awm_core::errors::AwmError>((
                access.project_of(&mut c, kind, &id).await?.is_some(),
                id,
            ))
        })
        .await;
        match known {
            Err(e) => Err(not_found(e.message(), &uri)),
            Ok((false, id)) => Err(not_found(
                &format!(
                    "{} not found: {id}",
                    if kind == awm_core::services::access::AccessKind::Project {
                        "Project"
                    } else {
                        "Task"
                    }
                ),
                &uri,
            )),
            Ok((true, id)) => {
                let services = self.services.clone();
                let user = caller_of(&ctx).user;
                let read = awm_core::services::request_user::run_as_user(user, async move {
                    if kind == awm_core::services::access::AccessKind::Project {
                        resources::project_tasks(&services, &id).await
                    } else {
                        resources::task(&services, &id).await
                    }
                })
                .await;
                match read {
                    Ok(v) => {
                        let mut c = ResourceContents::text(v.to_string(), uri);
                        if let ResourceContents::TextResourceContents { mime_type, .. } = &mut c {
                            *mime_type = Some(JSON.into());
                        }
                        Ok(ReadResourceResult::new(vec![c]).into())
                    }
                    Err(e @ awm_core::errors::AwmError::NotFound(_)) => {
                        Err(not_found(e.message(), &uri))
                    }
                    Err(e) => Err(ErrorData::internal_error(e.message().to_owned(), None)),
                }
            }
        }
    }
}

fn urlencode(s: &str) -> String {
    // encodeURIComponent: everything but A-Z a-z 0-9 - _ . ! ~ * ' ( )
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn method_not_allowed() -> Response {
    let body = json!({"jsonrpc": "2.0", "error": {"code": -32000, "message": "Method not allowed (stateless server: use POST)."}, "id": null});
    let mut res = Response::new(Body::from(body.to_string()));
    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    res.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST"));
    res
}

/// `/mcp`: any method (the route is `any`), POST is served by rmcp, everything else is the 405 above.
pub async fn endpoint(State(app): State<Arc<AppState>>, req: Request) -> Response {
    if req.method() != Method::POST {
        return method_not_allowed();
    }
    let mut req = match transport::check(req).await {
        Ok(req) => req,
        Err(answer) => return answer,
    };
    req.extensions_mut().insert(McpCaller {
        user: current_user(),
        agent_request: current_agent_request().unwrap_or_default(),
    });
    let services = app.services.clone();
    let config = StreamableHttpServerConfig::default()
        .disable_allowed_hosts()
        .with_legacy_session_mode(false)
        .with_json_response(true);
    let service = StreamableHttpService::new(
        move || {
            Ok(AwmMcp {
                services: services.clone(),
            })
        },
        Arc::new(NeverSessionManager::default()),
        config,
    );
    transport::rewrite(service.handle(req).await.map(Body::new)).await
}

#[cfg(test)]
mod tests;
