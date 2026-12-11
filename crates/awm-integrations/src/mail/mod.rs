//! Email (`packages/server/src/mail/`, CONTRACT "Email"): SMTP settings from `AWM_SMTP_URL` ([`config`]), the transport
//! ([`transport`], lettre), the mail templates ([`templates`], byte-identical to Node: `golden/mail-templates.json`)
//! and the outbox dispatcher ([`dispatcher`]) that sends what `MailService` queued.

pub mod config;
pub mod dispatcher;
pub mod templates;
pub mod transport;
