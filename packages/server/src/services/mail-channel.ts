import type { MailNotificationItem } from '@awm/shared';
import type { MailService } from './mail.js';
import type { NotificationChannelAdapter } from './notifications.js';

/**
 * Kinds mailed at once instead of after the batching window (CONTRACT "Email"). `mentioned` is listed ahead of its
 * kind (mentions ticket); a kind not in NOTIFY_KINDS never reaches the adapter.
 */
export const IMMEDIATE_MAIL_KINDS: ReadonlySet<string> = new Set(['needsInput', 'mentioned']);

/**
 * The notification router's `email` channel (CONTRACT "Email"): queues one `notification` row in the mail outbox per
 * recipient whose settings route the kind to `email`. Only an insert, inside the producer's transaction; a user who
 * is deactivated or has no address is skipped silently (`enqueueNotification` returns null). Registered only when
 * SMTP is configured; stored `email` settings stay untouched while it is off. `projectDigest` is never routed through
 * `notify` (the digest resolves it and queues its own mail), so the adapter ignores it.
 */
export function mailChannelAdapter(
  mail: Pick<MailService, 'enqueueNotification'>,
  deps: { projectName: (projectId: string) => string | null | undefined },
): NotificationChannelAdapter {
  return {
    channel: 'email',
    deliver(recipient, event) {
      if (event.kind === 'projectDigest') return;
      const item: MailNotificationItem = {
        title: event.title,
        body: event.body,
        url: event.url,
        kind: event.kind,
        reason: recipient.reason,
        projectName: deps.projectName(event.projectId) ?? null,
        actorName: event.actor.agentName ?? event.actor.userName ?? null,
      };
      mail.enqueueNotification(recipient.userId, item, {
        immediate: IMMEDIATE_MAIL_KINDS.has(event.kind),
        projectId: event.projectId,
      });
    },
  };
}
