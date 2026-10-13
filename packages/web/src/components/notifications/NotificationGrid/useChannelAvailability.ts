import { usePushConfig } from '@/api/queries';
import type { MyNotificationSettings } from '@awm/shared';
import type { ChannelAvailability } from './NotificationGrid';

const WEBHOOK_HINT = "Goes to your personal webhooks (a project's Settings -> Webhooks)";

/**
 * Which grid columns can be used: Web Push only when the server has it on; Webhook only when the user has an enabled
 * personal webhook (any project for the global grid, `projectId` for a project override); in-app always.
 * `settings` missing, or from an older server without `personalWebhookProjectIds`, keeps the Webhook column available.
 */
export function useChannelAvailability(settings?: MyNotificationSettings, projectId?: string): ChannelAvailability[] {
  const push = usePushConfig();
  const pushOff = push.data?.enabled === false;
  const ids = settings?.personalWebhookProjectIds;
  const hasWebhook = ids === undefined || (projectId === undefined ? ids.length > 0 : ids.includes(projectId));
  return [
    { channel: 'inApp', available: true },
    {
      channel: 'push',
      available: !pushOff,
      reason: pushOff ? 'Web Push is off on this server' : 'Goes to the devices where you enabled Web Push (notification settings, browser section)',
    },
    {
      channel: 'webhook',
      available: hasWebhook,
      reason: hasWebhook
        ? WEBHOOK_HINT
        : `No personal webhook yet${projectId === undefined ? '' : ' in this project'}: add one in a project's Settings -> Webhooks (toggle "Personal")`,
    },
  ];
}
