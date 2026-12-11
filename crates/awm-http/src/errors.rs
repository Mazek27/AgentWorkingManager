//! Error mapping (`http/errors.ts`): domain errors, 400 validation and 415 as `{ error, details? }` JSON.

use awm_core::errors::AwmError;
use awm_shared::errors::{Issue, validation_body};
use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

/// What a handler (or a guard) answers instead of a body.
#[derive(Debug)]
pub enum ApiError {
    Domain(AwmError),
    /// 400 `{ error: "Validation failed", details: [zod issue] }`.
    Validation(Vec<Issue>),
    /// 415 `Expected application/json`.
    UnsupportedMediaType,
}

impl From<AwmError> for ApiError {
    fn from(e: AwmError) -> Self {
        Self::Domain(e)
    }
}

/// 404 for an unknown route (`apiNotFound`).
pub fn not_found() -> ApiError {
    ApiError::Domain(AwmError::NotFound("Not found".into()))
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Validation(issues) => {
                (StatusCode::BAD_REQUEST, Json(validation_body(&issues))).into_response()
            }
            Self::UnsupportedMediaType => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                Json(json!({ "error": "Expected application/json" })),
            )
                .into_response(),
            Self::Domain(e) => {
                let status =
                    StatusCode::from_u16(e.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                let mut res = (status, Json(e.body())).into_response();
                if let AwmError::RateLimited {
                    retry_after_sec, ..
                } = &e
                {
                    res.headers_mut()
                        .insert(header::RETRY_AFTER, HeaderValue::from(*retry_after_sec));
                }
                if let AwmError::Internal(detail) = &e {
                    // The detail is for the log; the client gets the generic text.
                    awm_core::log::logger("http")
                        .error("unhandled error", json!({ "err": detail }));
                    res.extensions_mut()
                        .insert(crate::metrics::UnhandledDetail(detail.clone()));
                }
                res
            }
        }
    }
}

/// `{ error }` with a status, for the guards.
pub fn json_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}
