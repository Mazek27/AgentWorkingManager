//! Late-bound runtimes the route groups of AWM-745 talk to (Node: `opts.dispatcher`, `opts.mail`, `opts.push` of
//! `createApp`, and the GitHub client of `Services`). Boot sets each one once (`set_*`); the routes read them through
//! the accessors, so a route works against "off" (push / mail 503, webhook test stays pending) until boot wires it.

use awm_core::errors::AwmError;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_core::services::mail::MailSmtpSummary;
use awm_core::services::push::PushTarget;
use awm_db::BoxFut;
use awm_integrations::dispatcher::WebhookDispatcher;
use awm_integrations::github::{GithubClient, GithubClientOptions};
use awm_shared::model_d::MailDelivery;
use serde::de::DeserializeOwned;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

/// `MailRuntime.dispatcher.deliverNow`: sends the queued row now and returns it after the first attempt.
pub trait MailDeliverNow: Send + Sync {
    fn deliver_now<'a>(&'a self, id: &'a str) -> BoxFut<'a, Result<MailDelivery, AwmError>>;
}

/// `PushRuntime.sender.sendTest`; `Err` is the already described push-service error text (`describePushError`).
pub trait PushTestSender: Send + Sync {
    fn send_test(&self, target: PushTarget) -> BoxFut<'_, Result<(), String>>;
}

pub struct MailRuntime {
    pub config: MailSmtpSummary,
    pub dispatcher: Arc<dyn MailDeliverNow>,
}

pub struct PushRuntime {
    pub public_key: String,
    pub sender: Arc<dyn PushTestSender>,
}

pub struct GithubRuntime {
    pub client: Arc<GithubClient>,
    pub pause: Arc<MemoryRatePause>,
}

/// `opts.backupStatus` of `createApp`: the scheduled-backup status of `/api/health/details`.
pub type BackupStatusFn = Box<dyn Fn() -> awm_shared::model_a::BackupStatus + Send + Sync>;

pub struct Runtimes {
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub data_dir: PathBuf,
    webhooks: OnceLock<Arc<WebhookDispatcher>>,
    mail: OnceLock<MailRuntime>,
    push: OnceLock<PushRuntime>,
    github: OnceLock<GithubRuntime>,
    backup: OnceLock<BackupStatusFn>,
}

impl Runtimes {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            started_at: chrono::Utc::now(),
            data_dir,
            webhooks: OnceLock::new(),
            mail: OnceLock::new(),
            push: OnceLock::new(),
            github: OnceLock::new(),
            backup: OnceLock::new(),
        }
    }
    pub fn set_webhook_dispatcher(&self, d: Arc<WebhookDispatcher>) {
        let _ = self.webhooks.set(d);
    }
    pub fn set_mail(&self, m: MailRuntime) {
        let _ = self.mail.set(m);
    }
    pub fn set_push(&self, p: PushRuntime) {
        let _ = self.push.set(p);
    }
    pub fn set_backup_status(&self, f: BackupStatusFn) {
        let _ = self.backup.set(f);
    }
    pub fn backup_status(&self) -> Option<awm_shared::model_a::BackupStatus> {
        self.backup.get().map(|f| f())
    }
    pub fn set_github(&self, g: GithubRuntime) {
        let _ = self.github.set(g);
    }
    pub fn webhook_dispatcher(&self) -> Option<&Arc<WebhookDispatcher>> {
        self.webhooks.get()
    }
    pub fn mail(&self) -> Option<&MailRuntime> {
        self.mail.get()
    }
    pub fn push(&self) -> Option<&PushRuntime> {
        self.push.get()
    }
    /// The boot-built client, else a default one (env / `gh` token, enabled) so the routes work before boot wires it.
    pub fn github(&self) -> &GithubRuntime {
        self.github.get_or_init(|| GithubRuntime {
            client: Arc::new(GithubClient::new(GithubClientOptions::default())),
            pause: Arc::new(MemoryRatePause::default()),
        })
    }
}

/// `parse_query` for a struct with numeric fields: the query values are strings, so the named keys that parse as a
/// number become JSON numbers; blank values count as absent (`blankAsAbsent`).
pub fn parse_query_nums<T: DeserializeOwned + schemars::JsonSchema + 'static>(
    query: Option<&str>,
    numeric: &[&str],
    check: impl FnOnce(&T) -> awm_shared::issues::Check,
) -> Result<T, crate::ApiError> {
    use crate::validate::percent_decode;
    let mut map = serde_json::Map::new();
    for p in query.unwrap_or("").split('&').filter(|p| !p.is_empty()) {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        let (k, v) = (percent_decode(k, true), percent_decode(v, true));
        if v.is_empty() {
            continue;
        }
        let val = match numeric.contains(&k.as_str()).then(|| v.parse::<i64>()) {
            Some(Ok(n)) => serde_json::Value::from(n),
            _ => serde_json::Value::String(v),
        };
        map.insert(k, val);
    }
    awm_shared::check::parse_checked_query(serde_json::Value::Object(map), check)
        .map_err(|e| crate::ApiError::Validation(e.issues))
}
