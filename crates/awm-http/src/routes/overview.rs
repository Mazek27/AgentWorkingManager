//! REST route `GET /api/overview[?view=summary]` (`http/routes/overview.ts`): cross-project attention list
//! (read-only), limited to the projects the caller sees.

use crate::AppState;
use crate::errors::ApiError;
use crate::validate::parse_query;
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
    let q: OverviewQuery = parse_query(q.as_deref())?;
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
    let o = app
        .services
        .get::<OverviewService>()
        .get(None, &visible)
        .await?;
    Ok(match q.view {
        Some(OverviewView::Summary) => Json(summarize_overview(&o)).into_response(),
        None => Json(o).into_response(),
    })
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/overview", get(overview))
}

#[cfg(test)]
mod tests;
