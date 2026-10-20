import type { MailDeliveriesPage, MailDelivery, MailDeliveryStatus, MailStatus } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** `GET /api/mail` (admin): whether SMTP is on and the outbox counters; refetches every 10 s while mounted. */
export function useMailStatus(enabled = true) {
  return useQuery({
    queryKey: keys.mail(),
    queryFn: () => apiFetch<MailStatus>('/api/mail'),
    enabled,
    refetchInterval: enabled ? 10_000 : false,
  });
}

/** `GET /api/mail/deliveries` (admin), newest first; refetches every 10 s while mounted. */
export function useMailDeliveries(status?: MailDeliveryStatus, enabled = true) {
  return useQuery({
    queryKey: keys.mailDeliveries(status),
    queryFn: () => apiFetch<MailDeliveriesPage>('/api/mail/deliveries' + (status ? `?status=${status}` : '')),
    enabled,
    refetchInterval: enabled ? 10_000 : false,
  });
}

/** `POST /api/mail/deliveries/:id/retry` (admin): requeues a failed delivery (409 unless failed). */
export function useRetryMailDelivery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<MailDelivery>('/api/mail/deliveries/' + encodeURIComponent(id) + '/retry', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.mail() }),
  });
}

/** `POST /api/me/email/test` (202): queues a test mail to the signed-in user's address. */
export function useSendTestMail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<MailDelivery>('/api/me/email/test', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.mail() }),
  });
}
