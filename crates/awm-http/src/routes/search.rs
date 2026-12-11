//! REST route `GET /api/search?q=&limit=&projectId=&mode=fts|hybrid&kinds=` (`http/routes/search.ts`): search across
//! the projects the caller sees (CONTRACT "Search"); read-only. Without embeddings (ADR-8) `hybrid` runs the keyword
//! search.

use super::tasks::query;
use crate::AppState;
use crate::errors::ApiError;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::search::SearchService;
use awm_shared::model_d::{SearchQuery, SearchResult, validate_search_query};
use axum::extract::{RawQuery, State};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Map, Value};
use std::sync::Arc;

async fn search(
    State(app): State<Arc<AppState>>,
    RawQuery(q): RawQuery,
) -> Result<Json<SearchResult>, ApiError> {
    let mut raw: Map<String, Value> = query(q.as_deref(), &["limit"], &[], |_| Ok(()))?;
    // `kinds` is one kind or a comma list.
    if let Some(Value::String(k)) = raw.get("kinds").cloned() {
        let list: Vec<Value> = k
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Value::String(s.to_string()))
            .collect();
        raw.insert("kinds".into(), Value::Array(list));
    }
    let mut input: SearchQuery = serde_json::from_value(Value::Object(raw)).map_err(|e| {
        ApiError::Validation(vec![awm_shared::errors::Issue::custom(
            Vec::new(),
            e.to_string(),
        )])
    })?;
    input.q = input.q.trim().to_string();
    query_check(&input)?;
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
    let search = app.services.get::<SearchService>();
    // mode=hybrid has no query vector without embeddings, so it is the keyword search too.
    Ok(Json(search.search_hybrid(&input, &visible, false).await?))
}

fn query_check(q: &SearchQuery) -> Result<(), ApiError> {
    validate_search_query(q)
        .map_err(|m| ApiError::Validation(vec![awm_shared::errors::Issue::custom(Vec::new(), m)]))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/search", get(search))
}
