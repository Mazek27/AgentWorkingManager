import type { LeaseState, ListLeasesResult } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** Project leases (`GET /api/projects/:id/leases`): every name with a live holder or waiters; refreshed by `lease.changed`. */
export function useLeases(projectId: string) {
  return useQuery({
    queryKey: keys.leases(projectId),
    queryFn: () => apiFetch<ListLeasesResult>(`/api/projects/${encodeURIComponent(projectId)}/leases`),
  });
}

/** `DELETE /api/projects/:id/leases/:name`: force release (admin / local owner only; 403 otherwise). */
export function useForceReleaseLease(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      apiFetch<LeaseState>(`/api/projects/${encodeURIComponent(projectId)}/leases/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.leases(projectId) }),
  });
}
