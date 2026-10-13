import { useMe, usePushConfig, useServerFeatures } from '@/api/queries';
import type { ChannelAvailability } from './NotificationGrid';

/**
 * Which grid columns can be used: Web Push only when the server has it on; in-app and webhook always; the email column
 * only exists when the server has SMTP on and is usable once the user saved an address.
 */
export function useChannelAvailability(): ChannelAvailability[] {
  const push = usePushConfig();
  const features = useServerFeatures();
  const hasEmail = !!useMe().data?.user?.email;
  const pushOff = push.data?.enabled === false;
  const list: ChannelAvailability[] = [
    { channel: 'inApp', available: true },
    {
      channel: 'push',
      available: !pushOff,
      reason: pushOff ? 'Web Push is off on this server' : 'Goes to the devices where you enabled Web Push (notification settings, browser section)',
    },
    { channel: 'webhook', available: true, reason: "Goes to your personal webhooks (a project's Settings -> Webhooks)" },
  ];
  if (features.email) list.push({ channel: 'email', available: hasEmail, reason: hasEmail ? 'Goes to the address saved above' : 'Add your email address' });
  return list;
}
