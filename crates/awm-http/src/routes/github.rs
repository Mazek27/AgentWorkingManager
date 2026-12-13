//! REST routes of `github` (`http/routes/github.ts`, CONTRACT "GitHub integration" and "PR status"), mounted on `/api`.
//! Calls that reach GitHub fail with 503 when the integration is disabled (non-loopback bind) or has no token, 502 on
//! upstream errors. The client is `AppState.runtimes.github()` (boot sets it; the default one reads the same token
//! sources).

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::routes::tasks::task_json;
use crate::runtimes::parse_query_nums;
use crate::validate::parse_body;
use awm_core::services::github::{GithubService, IssueSource};
use awm_core::services::pr_key_sync::{PrKeySyncService, PrListSource, SyncProjectOptions};
use awm_core::services::pr_status::{PrSource, PrStatusService};
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::{RefreshPrsInput, validate_refresh_prs_input};
use awm_shared::model_d::{
    ImportGithubIssuesInput, ListGithubIssuesQuery, validate_import_github_issues,
    validate_list_github_issues_query,
};
use axum::extract::{Path, Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use std::sync::Arc;

/// Availability and token source; never the token.
async fn status(State(app): State<Arc<AppState>>) -> Response {
    let client = &app.runtimes.github().client;
    let src: &dyn IssueSource = &**client;
    Json(app.services.get::<GithubService>().status(src).await).into_response()
}

async fn list_issues(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let q: ListGithubIssuesQuery = parse_query_nums(
        req.uri().query(),
        &["limit"],
        awm_shared::model_d::validate_list_github_issues_query,
    )?;
    validate_list_github_issues_query(&q).map_err(|m| {
        ApiError::Validation(vec![awm_shared::errors::Issue::custom(Vec::new(), m)])
    })?;
    let src: &dyn IssueSource = &*app.runtimes.github().client;
    Ok(Json(
        app.services
            .get::<GithubService>()
            .list_issues(&id, &q, src)
            .await?,
    )
    .into_response())
}

async fn import_issues(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: ImportGithubIssuesInput = parse_body(req, validate_import_github_issues).await?;
    let src: &dyn IssueSource = &*app.runtimes.github().client;
    Ok(Json(
        app.services
            .get::<GithubService>()
            .import_issues(&id, &input, &actor, src)
            .await?,
    )
    .into_response())
}

/// Manual PR sync: re-reads the whole PR list (no ETag), links PRs whose branch / title carries a task key.
async fn sync_prs(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let gh = app.runtimes.github();
    let src: &dyn PrListSource = &*gh.client;
    let res = app
        .services
        .get::<PrKeySyncService>()
        .sync_project(
            &id,
            &actor,
            SyncProjectOptions { conditional: false },
            src,
            &*gh.pause,
        )
        .await?;
    Ok(Json(res).into_response())
}

async fn export_task(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let task_id = app.services.get::<TasksService>().resolve_ref(&id).await?;
    let src: &dyn IssueSource = &*app.runtimes.github().client;
    let task = app
        .services
        .get::<GithubService>()
        .export_task(&task_id, &actor, src)
        .await?;
    Ok((StatusCode::CREATED, Json(task_json(&task))).into_response())
}

/// Refetches the status of the task's linked github.com PRs now (or the one `url`), CONTRACT "PR status". Any actor;
/// 400 for a URL the task does not link, 409 when it links no github.com PR, 502 / 503 from GitHub.
async fn refresh_prs(
    State(app): State<Arc<AppState>>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    // The body is optional: no Content-Type = refresh every linked PR.
    let input = if req.headers().contains_key(header::CONTENT_TYPE) {
        parse_body(req, validate_refresh_prs_input).await?
    } else {
        RefreshPrsInput::default()
    };
    let gh = app.runtimes.github();
    let src: &dyn PrSource = &*gh.client;
    let task = app
        .services
        .get::<PrStatusService>()
        .refresh_task(&id, input.url.as_deref(), src, &*gh.pause)
        .await?;
    Ok(Json(task_json(&task)).into_response())
}

/// Local only (no GitHub call), so it works while the integration is disabled.
async fn unlink(
    State(app): State<Arc<AppState>>,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let task_id = app.services.get::<TasksService>().resolve_ref(&id).await?;
    let task = app
        .services
        .get::<GithubService>()
        .unlink(&task_id, &actor)
        .await?;
    Ok(Json(task_json(&task)).into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/github/status", get(status))
        .route("/api/projects/{id}/github/issues", get(list_issues))
        .route("/api/projects/{id}/github/import", post(import_issues))
        .route("/api/projects/{id}/prs/sync", post(sync_prs))
        .route("/api/tasks/{id}/github/export", post(export_task))
        .route("/api/tasks/{id}/prs/refresh", post(refresh_prs))
        .route("/api/tasks/{id}/external-ref", delete(unlink))
}
