//! `packages/server/src/webhooks/send.ts`: builds the request of a claimed delivery (rendered body, `X-AWM-*` headers,
//! HMAC-SHA256 signature, custom headers), sends it through the SSRF-guarded client and classifies the outcome.
//!
//! Transport (Node: `node:http(s)` with a pinned lookup): one client per request (no connection reuse), no proxy,
//! redirects never followed, one deadline of `timeout_ms` for connect + response + the first
//! `RESPONSE_READ_BYTES` of the body, after which the connection is dropped. Aborting = dropping the future
//! (`tokio::select!` in the dispatcher); there is no signal parameter.

use std::fmt;
use std::io;
use std::time::Duration;

use awm_core::webhooks::format::render_body;
use awm_core::webhooks::ssrf::{BlockedAddressError, WebhookPolicy};
use awm_core::webhooks::{AttemptResult, DeliveryJob};
use awm_shared::model_d::{header_name_error, webhook_limits};
use hmac::{Hmac, KeyInit, Mac};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use sha2::Sha256;
use url::Url;

use crate::ssrf::{LookupAll, blocked_error, guarded_client, system_lookup};

/// A fully built webhook request (rendered body, signature and custom headers included). Headers keep their
/// casing and insertion order; a name set twice with the same casing keeps its first position (JS object).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// What the transport saw: status, `Retry-After` and the first bytes of the body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportResponse {
    pub status: u16,
    pub retry_after: Option<String>,
    /// Up to `RESPONSE_READ_BYTES` of the body, decoded as UTF-8 (lossy).
    pub snippet: String,
}

#[derive(Clone)]
pub struct TransportOptions {
    pub timeout_ms: u64,
    pub policy: WebhookPolicy,
    /// Name resolution for non-literal hosts (default: the system resolver); tests inject one to avoid real DNS.
    pub lookup: LookupAll,
}

impl TransportOptions {
    pub fn new(timeout_ms: u64, policy: WebhookPolicy) -> Self {
        Self {
            timeout_ms,
            policy,
            lookup: system_lookup(),
        }
    }
}

/// Why a request could not be sent or answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendError {
    /// Target address not allowed (`BlockedAddressError`); never retried.
    Blocked(BlockedAddressError),
    /// A request that can never succeed as configured (bad URL, bad custom header; `InvalidRequestError`); not retried.
    Invalid(String),
    /// The request deadline passed (`TimeoutError`, code `ETIMEDOUT`).
    Timeout(u64),
    /// Network error; `code` is the Node-style system error code when known (`ECONNREFUSED`, ...).
    Network {
        code: Option<String>,
        message: String,
    },
}

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Blocked(b) => f.write_str(&b.0),
            Self::Invalid(m) | Self::Network { message: m, .. } => f.write_str(m),
            Self::Timeout(ms) => write!(f, "timeout after {ms} ms"),
        }
    }
}

impl std::error::Error for SendError {}

/// `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>` (CONTRACT "Webhooks", signature).
pub fn signature_for(secret: &str, timestamp: impl fmt::Display, body: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes any key length");
    mac.update(format!("{timestamp}.{body}").as_bytes());
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("sha256={hex}")
}

/// JS `headers[name] = value` on a plain object: replaces the value of the same (case-sensitive) key in place.
fn set(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    match headers.iter_mut().find(|(k, _)| k == name) {
        Some(h) => h.1 = value,
        None => headers.push((name.to_string(), value)),
    }
}

/// Builds the request of a claimed delivery: body rendered for the format, `Content-Type`, `User-Agent`,
/// `X-AWM-Event`, `X-AWM-Delivery`, `X-AWM-Timestamp` (unix seconds), `X-AWM-Signature` when a secret is set, the
/// format's headers (ntfy) and then the custom headers. `SendError::Invalid` for a custom header that is not allowed
/// (validated at save time too).
pub fn build_request(
    job: &DeliveryJob,
    now_ms: i64,
    user_agent: &str,
) -> Result<OutgoingRequest, SendError> {
    let rendered = render_body(job.webhook.format, &job.delivery.envelope);
    let timestamp = now_ms.div_euclid(1000);
    let mut headers = Vec::new();
    set(&mut headers, "Content-Type", rendered.content_type);
    set(&mut headers, "User-Agent", user_agent.to_string());
    set(&mut headers, "X-AWM-Event", job.delivery.event.clone());
    set(&mut headers, "X-AWM-Delivery", job.delivery.id.clone());
    set(&mut headers, "X-AWM-Timestamp", timestamp.to_string());
    if let Some(secret) = job.webhook.secret.as_deref().filter(|s| !s.is_empty()) {
        set(
            &mut headers,
            "X-AWM-Signature",
            signature_for(secret, timestamp, &rendered.body),
        );
    }
    for (k, v) in rendered.headers {
        set(&mut headers, &k, v);
    }
    for (name, value) in job.webhook.headers.iter().flatten() {
        if let Some(problem) = header_name_error(name) {
            return Err(SendError::Invalid(format!("invalid header: {problem}")));
        }
        if value.contains(['\r', '\n', '\0']) {
            return Err(SendError::Invalid(format!(
                "invalid header {name}: CR/LF not allowed"
            )));
        }
        set(&mut headers, name, value.clone());
    }
    Ok(OutgoingRequest {
        url: job.webhook.url.clone(),
        headers,
        body: rendered.body,
    })
}

/// Node writes a header value as latin1 and refuses characters above U+00FF; so does this.
fn header_value(v: &str) -> Result<HeaderValue, SendError> {
    let bytes: Option<Vec<u8>> = v.chars().map(|c| u8::try_from(u32::from(c)).ok()).collect();
    bytes
        .and_then(|b| HeaderValue::from_bytes(&b).ok())
        .ok_or_else(|| SendError::Invalid("Invalid character in header content".into()))
}

fn io_code(e: &io::Error) -> Option<&'static str> {
    use io::ErrorKind::*;
    Some(match e.kind() {
        ConnectionRefused => "ECONNREFUSED",
        ConnectionReset | UnexpectedEof => "ECONNRESET",
        ConnectionAborted => "ECONNABORTED",
        TimedOut => "ETIMEDOUT",
        NotFound => "ENOTFOUND",
        HostUnreachable => "EHOSTUNREACH",
        NetworkUnreachable => "ENETUNREACH",
        BrokenPipe => "EPIPE",
        _ => return None,
    })
}

/// A transport error: the guard's `BlockedAddressError` wherever it sits in the chain, else the innermost message (the
/// outer `reqwest` text names the URL, which carries the webhook's secret path / token) with a system error code.
fn map_error(e: &reqwest::Error) -> SendError {
    if let Some(b) = blocked_error(e) {
        return SendError::Blocked(b.clone());
    }
    let mut code = None;
    let mut message = e.to_string();
    let mut cur: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(e);
    while let Some(err) = cur {
        message = err.to_string();
        if let Some(io) = err.downcast_ref::<io::Error>() {
            code = code.or_else(|| io_code(io).map(str::to_string));
        }
        cur = err.source();
    }
    if e.is_builder() {
        return SendError::Invalid(message);
    }
    SendError::Network { code, message }
}

/// Sends one request; `Err` for a network error, timeout, blocked address or invalid request.
pub async fn http_send(
    req: &OutgoingRequest,
    opts: &TransportOptions,
) -> Result<TransportResponse, SendError> {
    let url = Url::parse(&req.url).map_err(|_| SendError::Invalid("invalid URL".into()))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(SendError::Invalid(
            "only http and https URLs are allowed".into(),
        ));
    }
    let client = guarded_client(&url, opts.policy, opts.lookup.clone()).map_err(|e| {
        match e.downcast::<BlockedAddressError>() {
            Ok(b) => SendError::Blocked(*b),
            Err(e) => SendError::Invalid(e.to_string()),
        }
    })?;
    let mut headers = HeaderMap::new();
    for (k, v) in &req.headers {
        let name =
            HeaderName::from_bytes(k.as_bytes()).map_err(|e| SendError::Invalid(e.to_string()))?;
        headers.insert(name, header_value(v)?);
    }
    let work = async {
        let mut res = client
            .post(url)
            .headers(headers)
            .body(req.body.clone().into_bytes())
            .send()
            .await
            .map_err(|e| map_error(&e))?;
        let status = res.status().as_u16();
        let retry_after = res
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let cap = webhook_limits::RESPONSE_READ_BYTES as usize;
        let mut body = Vec::new();
        while body.len() < cap {
            match res.chunk().await.map_err(|e| map_error(&e))? {
                Some(chunk) => body.extend_from_slice(&chunk),
                None => break,
            }
        }
        body.truncate(cap);
        Ok(TransportResponse {
            status,
            retry_after,
            snippet: String::from_utf8_lossy(&body).into_owned(),
        })
    };
    // Dropping `res` at the end closes the connection, as Node's `res.destroy()` after the cap.
    match tokio::time::timeout(Duration::from_millis(opts.timeout_ms), work).await {
        Ok(r) => r,
        Err(_) => Err(SendError::Timeout(opts.timeout_ms)),
    }
}

/// `Retry-After` (delta seconds or HTTP date) in ms from `now_ms`, or None when absent / unparseable.
pub fn parse_retry_after(value: Option<&str>, now_ms: i64) -> Option<u64> {
    let v = value.filter(|v| !v.is_empty())?.trim();
    if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
        return Some((v.parse::<f64>().ok()? * 1000.0) as u64);
    }
    // JS ignores the weekday name; chrono checks it against the date.
    let v = match v.split_once(", ") {
        Some((day, rest)) if day.len() == 3 && day.bytes().all(|b| b.is_ascii_alphabetic()) => rest,
        _ => v,
    };
    // shortcut: HTTP-date (IMF-fixdate / RFC 2822) and ISO 8601 only; JS `Date.parse` accepts more legacy forms.
    let at = chrono::DateTime::parse_from_rfc2822(v)
        .or_else(|_| chrono::DateTime::parse_from_rfc3339(v))
        .ok()?
        .timestamp_millis();
    Some((at - now_ms).max(0) as u64)
}

/// Classifies an HTTP response: 2xx ok; 408 / 425 / 429 / 5xx retryable; 3xx (not followed) and other 4xx final.
pub fn classify_response(res: &TransportResponse, duration_ms: u64, now_ms: i64) -> AttemptResult {
    let mut r = AttemptResult {
        response_status: Some(i64::from(res.status)),
        snippet: (!res.snippet.is_empty()).then(|| res.snippet.clone()),
        duration_ms,
        ..Default::default()
    };
    match res.status {
        200..=299 => r.ok = true,
        300..=399 => r.error = Some("redirect not followed".into()),
        s => {
            r.retryable = matches!(s, 408 | 425 | 429) || s >= 500;
            r.error = Some(format!("HTTP {s}"));
            if matches!(s, 429 | 503) {
                r.retry_after_ms = parse_retry_after(res.retry_after.as_deref(), now_ms);
            }
        }
    }
    r
}

/// Classifies a transport error: blocked address / invalid request are final, everything else is retryable.
pub fn classify_error(err: &SendError, duration_ms: u64) -> AttemptResult {
    let final_ = matches!(err, SendError::Blocked(_) | SendError::Invalid(_));
    let message = err.to_string();
    let error = match err {
        SendError::Network {
            code: Some(code),
            message,
        } if !message.contains(code.as_str()) => {
            format!("{code}: {message}")
        }
        _ => message,
    };
    AttemptResult {
        ok: false,
        retryable: !final_,
        error: Some(error),
        duration_ms,
        response_status: None,
        ..Default::default()
    }
}
