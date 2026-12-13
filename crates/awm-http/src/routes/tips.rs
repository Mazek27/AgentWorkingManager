//! REST route `GET /api/tips[?days=N]` (`http/routes/tips.ts`): the all-projects Features tips reports, newest day
//! first (read-only). The report spans every project, so a user who does not see all of them gets an empty list.

use super::tasks::query;
use crate::AppState;
use crate::errors::ApiError;
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessService, VisibleProjects};
use awm_core::services::tips::TipsService;
use awm_shared::model_b::TipsReportList;
use axum::extract::{RawQuery, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize, schemars::JsonSchema)]
struct TipsQuery {
    days: Option<i64>,
}

async fn list(
    State(app): State<Arc<AppState>>,
    RawQuery(q): RawQuery,
) -> Result<Json<TipsReportList>, ApiError> {
    let q: TipsQuery = query(q.as_deref(), &["days"], &[], |q: &TipsQuery| match q.days {
        Some(d) if !(1..=90).contains(&d) => {
            Err(awm_shared::issues::custom("days must be between 1 and 90"))
        }
        _ => Ok(()),
    })?;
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
    if visible != VisibleProjects::All {
        return Ok(Json(TipsReportList { reports: vec![] }));
    }
    let reports = app.services.get::<TipsService>().list(None, q.days).await?;
    Ok(Json(TipsReportList { reports }))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/tips", get(list))
}
