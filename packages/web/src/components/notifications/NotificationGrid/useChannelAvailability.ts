import { usePushConfig } from '@/api/queries';
import type { ChannelAvailability } from './NotificationGrid';

/** Which grid columns can be used: Web Push only when the server has it on; in-app and webhook always. */
export function useChannelAvailability(): ChannelAvailability[] {
  const push = usePushConfig();
  const pushOff = push.data?.enabled === false;
  return [
    { channel: 'inApp', available: true },
    {
      channel: 'push',
      available: !pushOff,
      reason: pushOff ? 'Web Push is off on this server' : 'Goes to the devices where you enabled Web Push (notification settings, browser section)',
    },
    { channel: 'webhook', available: true, reason: "Goes to your personal webhooks (a project's Settings -> Webhooks)" },
  ];
}
