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
}
