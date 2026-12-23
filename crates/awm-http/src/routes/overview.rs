//! REST route `GET /api/overview[?view=summary]` (`http/routes/overview.ts`): cross-project attention list
//! (read-only), limited to the projects the caller sees.

use crate::AppState;
use crate::errors::ApiError;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::overview::{OverviewService, summarize_overview};
use awm_shared::model_c::{OverviewQuery, OverviewView};
use axum::extract::{RawQuery, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use std::sync::Arc;

async fn overview(
    State(app): State<Arc<AppState>>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: OverviewQuery =
        crate::routes::projects::query(q.as_deref(), &[], &[], crate::routes::projects::no_check)?;
    let mut conn = app
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    let visible = app
        .services
        .get::<AccessService>()
        .visible_project_ids(&mut conn, None)
        .await?;
    drop(conn);
    let svc = app.services.get::<OverviewService>();
    let o = svc.get(None, &visible).await?;
    Ok(match q.view {
        Some(OverviewView::Summary) => {
            Json(summarize_overview(&o, &svc.claimed_at(&o).await?)).into_response()
        }
        None => {
            let mut body = serde_json::to_value(&o).unwrap_or_default();
            if let Some(tasks) = body.get_mut("tasks").and_then(|t| t.as_array_mut()) {
                for t in tasks.iter_mut() {
                    *t = crate::routes::tasks::task_json(t);
                }
            }
            Json(body).into_response()
        }
    })
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/overview", get(overview))
}

#[cfg(test)]
mod tests;
