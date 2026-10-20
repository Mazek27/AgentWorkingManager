import type {
  CreateWebhookInput,
  DeliveryStatus,
  UpdateWebhookInput,
  Webhook,
  WebhookDelivery,
  WebhookDeliveryDetail,
} from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateWebhooks } from '@/api/queries/invalidation';
import { SHORT_STALE_MS } from '@/api/staleTime';

// ---------------------------------------------------------------------------
// Outgoing webhooks (CONTRACT "Webhooks")
// ---------------------------------------------------------------------------

export function useWebhooks(projectId: string) {
  return useQuery({
    queryKey: keys.webhooks(projectId),
    queryFn: () => apiFetch<Webhook[]>(`/api/projects/${encodeURIComponent(projectId)}/webhooks`),
  });
}

/** Last 50 deliveries of a webhook (newest first), optionally by status; fetched only while `enabled`. */
export function useWebhookDeliveries(webhookId: string, status: DeliveryStatus | '', enabled = true) {
  return useQuery({
    queryKey: keys.webhookDeliveriesFor(webhookId, status),
    queryFn: () =>
      apiFetch<WebhookDelivery[]>(
        `/api/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=50${status ? `&status=${status}` : ''}`,
      ),
    enabled,
    staleTime: SHORT_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/** One delivery with its stored envelope. */
export function useWebhookDelivery(id: string, enabled = true) {
  return useQuery({
    queryKey: keys.webhookDelivery(id),
    queryFn: () => apiFetch<WebhookDeliveryDetail>(`/api/webhook-deliveries/${encodeURIComponent(id)}`),
    enabled,
    staleTime: SHORT_STALE_MS,
  });
}

/** Creates a webhook; a blocked URL or bad header fails with ApiError 400, the 21st with 409. */
export function useCreateWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateWebhookInput) =>
      apiFetch<Webhook>(`/api/projects/${encodeURIComponent(projectId)}/webhooks`, {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateWebhooks(qc, projectId),
  });
}

export function useUpdateWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateWebhookInput }) =>
      apiFetch<Webhook>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateWebhooks(qc, projectId, vars.id),
  });
}

export function useDeleteWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, id) => invalidateWebhooks(qc, projectId, id),
  });
}

/** "Send test": resolves with the ping delivery after its first attempt (the server waits up to ~11 s). */
export function useTestWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<WebhookDelivery>(`/api/webhooks/${encodeURIComponent(id)}/test`, { method: 'POST' }),
    onSettled: (_data, _err, id) => invalidateWebhooks(qc, projectId, id),
  });
}

/** Re-queues a failed delivery; ApiError 409 when it is not failed or the webhook is disabled. */
export function useRetryDelivery(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; webhookId: string }) =>
      apiFetch<WebhookDelivery>(`/api/webhook-deliveries/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => invalidateWebhooks(qc, projectId, vars.webhookId),
  });
}
