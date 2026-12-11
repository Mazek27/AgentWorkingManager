//! The notification router's `email` channel (`services/mail-channel.ts`, CONTRACT "Email"): queues one
//! `notification` row in the mail outbox per recipient whose settings route the kind to `email`. Only an insert,
//! inside the producer's transaction; a user who is deactivated or has no address is skipped silently
//! (`enqueue_notification` returns `None`). Registered only when SMTP is configured (`services/eager.rs`); stored
//! `email` settings stay untouched while it is off. `projectDigest` is never routed through `notify` (the digest
//! resolves it and queues its own mail), so the adapter ignores it.

use super::mail::{EnqueueNotificationOpts, MailService};
use super::notifications::{NotificationChannelAdapter, NotificationEvent, Recipient};
use crate::errors::AwmError;
use awm_db::repo::notifications as notif_repo;
use awm_db::{BoxFut, Tx};
use awm_shared::helpers::notify::{NotificationChannel, NotifyKind};
use awm_shared::model_d::{MailNotificationItem, ServerEvent};
use std::sync::Arc;

/// Kinds mailed at once instead of after the batching window (CONTRACT "Email"). `mentioned` is listed ahead of its
/// kind (mentions ticket); a kind not in `NOTIFY_KINDS` never reaches the adapter.
pub const IMMEDIATE_MAIL_KINDS: [&str; 2] = ["needsInput", "mentioned"];

pub struct MailChannel(pub Arc<MailService>);

impl NotificationChannelAdapter for MailChannel {
    fn channel(&self) -> NotificationChannel {
        NotificationChannel::Email
    }

    fn deliver<'a>(
        &'a self,
        tx: &'a mut Tx<ServerEvent>,
        recipient: &'a Recipient,
        event: &'a NotificationEvent,
        _notification_id: Option<&'a str>,
    ) -> BoxFut<'a, Result<(), AwmError>> {
        Box::pin(async move {
            if event.kind == NotifyKind::ProjectDigest {
                return Ok(());
            }
            let item = MailNotificationItem {
                title: event.title.clone(),
                body: event.body.clone(),
                url: event.url.clone(),
                kind: event.kind,
                reason: recipient.reason,
                project_name: notif_repo::project_name(tx.conn(), &event.project_id).await?,
                actor_name: event
                    .actor
                    .agent_name
                    .clone()
                    .or_else(|| event.actor.user_name.clone()),
            };
            self.0
                .enqueue_notification_in(
                    tx,
                    &recipient.user_id,
                    &item,
                    EnqueueNotificationOpts {
                        immediate: IMMEDIATE_MAIL_KINDS.contains(&event.kind.as_str()),
                        project_id: Some(&event.project_id),
                    },
                )
                .await
                .map(|_| ())
        })
    }
}

#[cfg(test)]
mod tests;
