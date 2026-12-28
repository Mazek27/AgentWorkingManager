//! REST route `GET /api/search?q=&limit=&projectId=&kinds=&anyWordFallback=` (`http/routes/search.ts`): search across the projects
//! the caller sees (CONTRACT "Search"); read-only.

use super::tasks::query;
use crate::AppState;
use crate::errors::ApiError;
use awm_core::errors::AwmError;
use awm_core::services::access::AccessService;
use awm_core::services::search::SearchService;
use awm_shared::check::parse_checked_query;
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
    let mut raw: Map<String, Value> =
        query(q.as_deref(), &["limit"], &["anyWordFallback"], |_| Ok(()))?;
    // `query` drops empty values, but zod sees `q=` (or blank) as a string: too_small, not invalid_type.
    if !raw.contains_key("q") {
        let has_q = q
            .as_deref()
            .unwrap_or("")
            .split('&')
            .any(|p| p.split_once('=').map_or(p, |(k, _)| k) == "q");
        if has_q {
            raw.insert("q".into(), Value::String(String::new()));
        }
    }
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
    let mut input: SearchQuery = parse_checked_query(Value::Object(raw), |v: &SearchQuery| {
        let mut t = v.clone();
        t.q = t.q.trim().to_string();
        validate_search_query(&t)
    })
    .map_err(|e| ApiError::Validation(e.issues))?;
    input.q = input.q.trim().to_string();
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
    let found = if input.any_word_fallback == Some(true) {
        search.search_or_any(&input, &visible).await?
    } else {
        search.search(&input, &visible, false).await?
    };
    Ok(Json(found))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/search", get(search))
}
