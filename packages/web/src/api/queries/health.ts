import type { HealthDetails } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** `GET /api/health/details` (admin): version, DB, outbox, embeddings and unhandled errors; refetches every 15 s while mounted. */
export function useHealthDetails(enabled = true) {
  return useQuery({
    queryKey: keys.healthDetails(),
    queryFn: () => apiFetch<HealthDetails>('/api/health/details'),
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });
}
