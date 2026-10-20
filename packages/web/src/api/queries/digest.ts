import type {
  DigestNotice,
  ProjectDigestSettings,
  SendDigestInput,
  SetProjectDigestInput,
  WebhookDelivery,
} from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiFetchText, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateDigest, invalidateWebhooks } from '@/api/queries/invalidation';
import { SHORT_STALE_MS } from '@/api/staleTime';
import { type DigestParams, digestSearch } from '@/lib/activity/digest';

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

/** Markdown digest preview (`GET /api/projects/:id/digest?format=md`); fetched only while the dialog is open. */
export function useDigestMarkdown(projectId: string, params: DigestParams, enabled: boolean) {
  const search = digestSearch(params);
  return useQuery({
    queryKey: keys.digestFor(projectId, search),
    queryFn: () => apiFetchText(`${base(projectId)}/digest${search}`),
    enabled,
    staleTime: SHORT_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/** The project's digest schedule; `null` = disabled (CONTRACT "Project digest"). */
export function useDigestSettings(projectId: string) {
  return useQuery({
    queryKey: keys.digestSettings(projectId),
    queryFn: () => apiFetch<ProjectDigestSettings | null>(`${base(projectId)}/digest-settings`),
  });
}

/** The "turned off because its webhook was deleted" notice; `null` = none (CONTRACT "Project digest"). */
export function useDigestNotice(projectId: string) {
  return useQuery({
    queryKey: keys.digestNotice(projectId),
    queryFn: () => apiFetch<DigestNotice | null>(`${base(projectId)}/digest-notice`),
  });
}

/** Dismisses the notice. */
export function useDismissDigestNotice(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`${base(projectId)}/digest-notice`, { method: 'DELETE' }),
    onSettled: () => invalidateDigest(qc, projectId),
  });
}

/** Saves the schedule; a bad cron / zone or a webhook of another project fails with ApiError 400. */
export function useSetDigestSettings(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetProjectDigestInput) =>
      apiFetch<ProjectDigestSettings>(`${base(projectId)}/digest-settings`, { method: 'PUT', ...jsonBody(input) }),
    onSettled: () => invalidateDigest(qc, projectId),
  });
}

/** Disables the digest. */
export function useClearDigestSettings(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`${base(projectId)}/digest-settings`, { method: 'DELETE' }),
    onSettled: () => invalidateDigest(qc, projectId),
  });
}

/** "Send now": queues a `project.digest` delivery (409 without a usable webhook); its status shows in the webhook's log. */
export function useSendDigest(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SendDigestInput) =>
      apiFetch<WebhookDelivery>(`${base(projectId)}/digest/send`, { method: 'POST', ...jsonBody(input) }),
    onSettled: (_data, _err, vars) => invalidateWebhooks(qc, projectId, vars.webhookId),
  });
}
