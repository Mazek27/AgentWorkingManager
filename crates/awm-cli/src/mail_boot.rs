//! Mail at boot (`startServer`, CONTRACT "Email"): with `AWM_SMTP_URL` set the outbox dispatcher runs in every instance
//! (rows are leased), the routes get the SMTP summary and `deliverNow`, and the connection is checked in the background
//! (a failure only warns: mail stays on, sends retry).

use awm_core::errors::AwmError;
use awm_core::log::logger;
use awm_core::services::mail::{MailService, MailSmtpSummary};
use awm_db::BoxFut;
use awm_http::AppState;
use awm_http::runtimes::{MailDeliverNow, MailRuntime};
use awm_integrations::mail::config::{MailConfig, redacted_summary};
use awm_integrations::mail::dispatcher::{MailDispatcher, MailDispatcherOptions};
use awm_integrations::mail::transport::{MailTransport, SmtpTransport};
use awm_shared::model_d::MailDelivery;
use serde_json::json;
use std::sync::Arc;

/// The settings and the transport built from them (`Err` = a setting that cannot be used: the start is refused).
pub struct MailBoot {
    pub config: MailConfig,
    transport: Arc<SmtpTransport>,
}

impl MailBoot {
    pub fn new(config: MailConfig) -> Result<Self, String> {
        let transport = Arc::new(SmtpTransport::new(&config)?);
        Ok(Self { config, transport })
    }

    /// `mail: SMTP on (host:port, from X)`.
    pub fn log_line(&self) -> String {
        format!(
            "mail: SMTP on ({}, from {})",
            redacted_summary(&self.config),
            self.config.from
        )
    }
}

struct DeliverNow(MailDispatcher);

impl MailDeliverNow for DeliverNow {
    fn deliver_now<'a>(&'a self, id: &'a str) -> BoxFut<'a, Result<MailDelivery, AwmError>> {
        Box::pin(self.0.deliver_now(id))
    }
}

/// Starts the dispatcher and hands the routes their runtime; `public_url` is the base of the links in the mails.
pub fn start(state: &AppState, mail: &MailBoot, public_url: String) -> MailDispatcher {
    let dispatcher = MailDispatcher::new(
        state.services.get::<MailService>(),
        MailDispatcherOptions::new(mail.transport.clone(), Arc::new(move || public_url.clone())),
    );
    dispatcher.start();
    state.runtimes.set_mail(MailRuntime {
        config: MailSmtpSummary {
            from: mail.config.from.clone(),
            host: mail.config.host.clone(),
            port: i64::from(mail.config.port),
            secure: mail.config.secure,
        },
        dispatcher: Arc::new(DeliverNow(dispatcher.clone())),
    });
    let (transport, summary) = (mail.transport.clone(), redacted_summary(&mail.config));
    tokio::spawn(async move {
        if let Err(e) = transport.verify().await {
            logger("server").warn(
                &format!("mail: SMTP check of {summary} failed"),
                json!({"err": e}),
            );
        }
    });
    dispatcher
}
