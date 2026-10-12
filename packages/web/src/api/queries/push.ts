import { useQuery } from '@tanstack/react-query';
import type { PushConfig, PushSubscribeInput, PushSubscriptionInfo } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/** Whether the server sends Web Push and its VAPID public key (CONTRACT "Web Push"); fixed while the server runs. */
export function usePushConfig() {
  return useQuery({
    queryKey: keys.pushConfig(),
    queryFn: () => apiFetch<PushConfig>('/api/push'),
    staleTime: Infinity,
  });
}

export const savePushSubscription = (input: PushSubscribeInput) =>
  apiFetch<PushSubscriptionInfo>('/api/push/subscriptions', { method: 'POST', ...jsonBody(input) });

export const deletePushSubscription = (endpoint: string) =>
  apiFetch<void>('/api/push/unsubscribe', { method: 'POST', ...jsonBody({ endpoint }) });

export const testPushSubscription = (endpoint: string) =>
  apiFetch<PushSubscriptionInfo>('/api/push/test', { method: 'POST', ...jsonBody({ endpoint }) });
