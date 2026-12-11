//! Webhook delivery helpers (`packages/server/src/webhooks/`).

pub mod envelope;
pub mod format;
pub mod js;
pub mod ssrf;

use awm_shared::model_d::WebhookFormat;

use envelope::Envelope;

/// Outcome of one delivery attempt (built by the dispatcher from the HTTP result); `AttemptResult` of
/// `services/webhooks.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AttemptResult {
    pub ok: bool,
    pub response_status: Option<i64>,
    pub snippet: Option<String>,
    pub error: Option<String>,
    pub duration_ms: u64,
    /// Network error, timeout, 408, 425, 429, 5xx.
    pub retryable: bool,
    /// `Retry-After` of a 429 / 503, in ms (clamped to [1 s, 30 min] by the service).
    pub retry_after_ms: Option<u64>,
}

/// The delivery row of a [`DeliveryJob`]: what the sender needs of `WebhookDeliveryDetail`.
#[derive(Debug, Clone, PartialEq)]
pub struct JobDelivery {
    pub id: String,
    /// `X-AWM-Event`: an activity type, `ping`, `project.digest` or `notification`.
    pub event: String,
    pub envelope: Envelope,
}

/// The webhook of a [`DeliveryJob`], secret and headers included.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobWebhook {
    pub id: String,
    pub url: String,
    pub format: WebhookFormat,
    pub secret: Option<String>,
    /// Custom headers in their stored order.
    pub headers: Option<Vec<(String, String)>>,
}

/// A claimed delivery plus what the sender needs from its webhook (`DeliveryJob` of `services/webhooks.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct DeliveryJob {
    pub delivery: JobDelivery,
    pub webhook: JobWebhook,
}

#[cfg(test)]
mod tests;
