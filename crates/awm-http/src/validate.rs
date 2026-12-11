//! Body and query parsing (`http/validate.ts`): 415 unless JSON, 400 for malformed JSON or a failed schema.

use crate::errors::ApiError;
use awm_shared::errors::{Issue, invalid_json_issue};
use axum::body::to_bytes;
use axum::extract::Request;
use axum::http::header;
use serde::de::DeserializeOwned;

fn custom(message: String) -> ApiError {
    ApiError::Validation(vec![Issue::custom(Vec::new(), message)])
}

/// Reads the JSON body of `req` as `T` and runs the shared validator `check` (a `validate_*` of `awm-shared`).
///
/// shortcut: a serde type error or a failed validator is one `custom` issue with that message and an empty path, not
/// the full zod issue list; the status and the `error` text are the Node ones. Upgrade when `awm-shared` exposes
/// issues, then compare `details` in parity.
pub async fn parse_body<T: DeserializeOwned>(
    req: Request,
    check: impl FnOnce(&T) -> Result<(), String>,
) -> Result<T, ApiError> {
    let ct = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !ct.starts_with("application/json") {
        return Err(ApiError::UnsupportedMediaType);
    }
    let bytes = to_bytes(req.into_body(), usize::MAX)
        .await
        .map_err(|_| ApiError::Validation(vec![invalid_json_issue()]))?;
    let raw: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::Validation(vec![invalid_json_issue()]))?;
    let value: T = serde_json::from_value(raw).map_err(|e| custom(e.to_string()))?;
    check(&value).map_err(custom)?;
    Ok(value)
}

/// `?a=1&b=2` as a `T` (`parseQuery`).
pub fn parse_query<T: DeserializeOwned>(query: Option<&str>) -> Result<T, ApiError> {
    let pairs: serde_json::Map<String, serde_json::Value> = query
        .unwrap_or("")
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (
                percent_decode(k, true),
                serde_json::Value::String(percent_decode(v, true)),
            )
        })
        .collect();
    serde_json::from_value(serde_json::Value::Object(pairs)).map_err(|e| custom(e.to_string()))
}

fn hex(c: u8) -> Option<u8> {
    (c as char).to_digit(16).map(|d| d as u8)
}

/// `decodeURIComponent` (`plus_is_space` for query strings); malformed escapes are kept as written, and so is a
/// result that is not UTF-8.
pub fn percent_decode(s: &str, plus_is_space: bool) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' if plus_is_space => out.push(b' '),
            b'%' if i + 2 < b.len() => match (hex(b[i + 1]), hex(b[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push(h * 16 + l);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}
