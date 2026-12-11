//! REST routes of `/api/documents/{id}` (`http/routes/documents.ts`); listing and attaching live under
//! `/api/tasks/{id}/documents`.

use super::tasks::query;
use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use awm_core::services::documents::DocumentsService;
use awm_shared::model_b::{DocumentVersionMeta, TaskDocument};
use awm_shared::model_c::{GetDocumentQuery, validate_get_document_query};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use std::fmt::Write;
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// `Content-Disposition` of a document download: an ASCII-only `filename` (non-ASCII, `"` and `\` replaced by `_`;
/// header values must be Latin-1) plus the exact name as RFC 5987 `filename*`.
pub fn content_disposition(name: &str) -> String {
    let ascii: String = name
        .chars()
        .map(|c| {
            if (' '..='~').contains(&c) && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    // `encodeURIComponent` leaves A-Z a-z 0-9 - _ . ! ~ * ' ( ); the Node code escapes the last four again.
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~') {
            encoded.push(b as char);
        } else {
            let _ = write!(encoded, "%{b:02X}");
        }
    }
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

/// The current version (or `?version=`); `?raw=1` answers the Markdown itself as a download.
async fn get_one(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: GetDocumentQuery = query(
        q.as_deref(),
        &["version"],
        &["raw"],
        validate_get_document_query,
    )?;
    let doc: TaskDocument = app
        .services
        .get::<DocumentsService>()
        .get(&id, q.version)
        .await?;
    if q.raw != Some(true) {
        return Ok(Json(doc).into_response());
    }
    let disposition = HeaderValue::from_str(&content_disposition(&doc.meta.name))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    Ok((
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/markdown; charset=utf-8"),
            ),
            (header::CONTENT_DISPOSITION, disposition),
        ],
        doc.content,
    )
        .into_response())
}

/// Versions newest first, the current one included.
async fn versions(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<Vec<DocumentVersionMeta>>, ApiError> {
    Ok(Json(
        app.services.get::<DocumentsService>().versions(&id).await?,
    ))
}

/// Hard delete with its versions; 404 when unknown or hidden.
async fn remove(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    app.services
        .get::<DocumentsService>()
        .delete(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/documents/{id}", get(get_one).delete(remove))
        .route("/api/documents/{id}/versions", get(versions))
}

#[cfg(test)]
mod tests {
    use super::content_disposition;

    #[test]
    fn ascii_fallback_and_rfc5987_name() {
        assert_eq!(
            content_disposition("a \"b\" é.md"),
            "attachment; filename=\"a _b_ _.md\"; filename*=UTF-8''a%20%22b%22%20%C3%A9.md"
        );
        assert_eq!(
            content_disposition("x(1)*'.md"),
            "attachment; filename=\"x(1)*'.md\"; filename*=UTF-8''x%281%29%2A%27.md"
        );
    }
}
