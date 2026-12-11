//! `mail/transport.ts`: the SMTP transport (lettre in place of nodemailer). `smtp://` upgrades with STARTTLS when the
//! server offers it (nodemailer's `secure: false`), `smtps://` is TLS from the first byte; credentials from the URL
//! (PLAIN / LOGIN); 15 s timeouts; certificates are verified against the webpki roots.

use super::config::MailConfig;
use awm_core::util::new_id;
use awm_db::BoxFut;
use lettre::message::{Mailbox, MultiPart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(15);

/// One mail to send (the sender is the transport's `from`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailMessage {
    pub to: String,
    pub subject: String,
    pub text: String,
    pub html: String,
}

/// A failed send: `permanent` = an SMTP 5xx reply (bad recipient, policy), retrying does not help.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendError {
    pub message: String,
    pub permanent: bool,
}

pub trait MailTransport: Send + Sync {
    /// Sends the mail; `Ok` is its Message-ID.
    fn send<'a>(&'a self, msg: &'a MailMessage) -> BoxFut<'a, Result<String, SendError>>;
    /// Connects and logs in without sending (the boot check).
    fn verify(&self) -> BoxFut<'_, Result<(), String>>;
}

pub struct SmtpTransport {
    smtp: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

impl SmtpTransport {
    /// Builds the transport without touching the network; `Err` names a setting that cannot be used.
    pub fn new(cfg: &MailConfig) -> Result<Self, String> {
        let from: Mailbox = cfg.from.parse().map_err(|_| {
            "AWM_MAIL_FROM is not a valid mailbox (expected Name <user@host>)".to_string()
        })?;
        let params = TlsParameters::new(cfg.host.clone())
            .map_err(|e| format!("AWM_SMTP_URL: TLS setup failed: {e}"))?;
        let mut b = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&cfg.host)
            .port(cfg.port)
            .timeout(Some(TIMEOUT))
            .tls(if cfg.secure {
                Tls::Wrapper(params)
            } else {
                Tls::Opportunistic(params)
            });
        if let Some(user) = &cfg.user {
            b = b.credentials(Credentials::new(
                user.clone(),
                cfg.pass.clone().unwrap_or_default(),
            ));
        }
        Ok(Self {
            smtp: b.build(),
            from,
        })
    }
}

impl MailTransport for SmtpTransport {
    fn send<'a>(&'a self, msg: &'a MailMessage) -> BoxFut<'a, Result<String, SendError>> {
        Box::pin(async move {
            let err = |m: String| SendError {
                message: m,
                permanent: false,
            };
            let to: Mailbox = msg.to.parse().map_err(|e| SendError {
                message: format!("invalid recipient address: {e}"),
                permanent: true,
            })?;
            let message_id = format!("<{}@{}>", new_id(), self.from.email.domain());
            let mail = Message::builder()
                .from(self.from.clone())
                .to(to)
                .subject(msg.subject.clone())
                .message_id(Some(message_id.clone()))
                .multipart(MultiPart::alternative_plain_html(
                    msg.text.clone(),
                    msg.html.clone(),
                ))
                .map_err(|e| err(e.to_string()))?;
            match self.smtp.send(mail).await {
                Ok(_) => Ok(message_id),
                Err(e) => Err(SendError {
                    permanent: e.is_permanent(),
                    message: e.to_string(),
                }),
            }
        })
    }

    fn verify(&self) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async move {
            match self.smtp.test_connection().await {
                Ok(true) => Ok(()),
                Ok(false) => Err("the server did not answer the connection test".into()),
                Err(e) => Err(e.to_string()),
            }
        })
    }
}
