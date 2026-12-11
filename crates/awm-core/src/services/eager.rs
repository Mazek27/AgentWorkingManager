//! Services built at start-up because nothing else asks for them: those that only register a hook with another
//! service (`ActivityService::on_recorded`: webhook outbox, auto-watch, notification router) or a bus listener.
//! Everything else is built on first `Services::get`. One block per service, so porting tickets do not touch
//! each other's lines:
//!
//! ```ignore
//! // --- webhooks (AWM-759)
//! svc.get::<super::webhooks::WebhooksService>();
//! ```

use super::container::Services;

pub(super) fn eager(svc: &Services) {
    // --- activity: needs no hook of its own; the services that register hooks on it are listed below.

    // --- webhooks (AWM-759): the outbox registers itself with `activity.on_recorded` when built.
    svc.get::<super::webhooks::WebhooksService>();

    // --- watchers (AWM-727): auto-watch hook on `activity.on_recorded`
    svc.get::<super::watchers::WatchersService>();

    // --- notifications (AWM-713): the router registers its `activity.on_recorded` hook (after auto-watch) when built;
    // the `webhook` channel (`webhookChannelAdapter`) queues to the recipient's personal webhooks.
    let _unregister = svc
        .get::<super::notifications::NotificationsService>()
        .register_channel(std::sync::Arc::new(super::notifications::WebhookChannel(
            svc.get::<super::webhooks::WebhooksService>(),
        )))
        .expect("webhook channel registered once");

    // --- mail (AWM-735): the router's `email` channel (`mailChannelAdapter`), only when SMTP is configured
    // (`MailServiceConfig::enabled`); stored `email` settings stay untouched while it is off.
    if svc.config::<super::mail::MailServiceConfig>().enabled {
        let _unregister = svc
            .get::<super::notifications::NotificationsService>()
            .register_channel(std::sync::Arc::new(super::mail_channel::MailChannel(
                svc.get::<super::mail::MailService>(),
            )))
            .expect("email channel registered once");
    }

    // --- tasks (AWM-727): claimable tasks / recent handoffs of `register` (`AgentsService::set_register_tail`)
    svc.get::<super::tasks::TasksService>()
        .install_register_tail(
            &svc.get::<super::messages::MessagesService>(),
            &svc.get::<super::decisions::DecisionsService>(),
            &svc.get::<super::users::UsersService>(),
        );

    svc.get::<super::tasks::TasksService>()
        .install_close_hook(&svc.get::<super::relations::RelationsService>());

    // --- leases (AWM-733): stale-agent hook releases leases and drops waiters
    svc.get::<super::leases::LeasesService>();

    // --- workers: the stale-agent hook abandons the open runs of a stale worker
    svc.get::<super::workers::WorkersService>();
}
