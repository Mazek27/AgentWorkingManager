import type { ListReservationsResult, ReleaseReservationResult } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** Project counters with their reservations (`GET /api/projects/:id/counters`); refreshed by `reservation.changed`. */
export function useCounters(projectId: string, opts: { includeReleased?: boolean } = {}) {
  const includeReleased = opts.includeReleased ?? false;
  return useQuery({
    queryKey: [...keys.counters(projectId), includeReleased] as const,
    queryFn: () =>
      apiFetch<ListReservationsResult>(
        `/api/projects/${encodeURIComponent(projectId)}/counters${includeReleased ? '?includeReleased=1' : ''}`,
      ),
  });
}

/** `POST /api/projects/:id/reservations/:rid/release` (403 for viewers). */
export function useReleaseReservation(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reservationId: string) =>
      apiFetch<ReleaseReservationResult>(
        `/api/projects/${encodeURIComponent(projectId)}/reservations/${encodeURIComponent(reservationId)}/release`,
        { method: 'POST' },
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.counters(projectId) }),
  });
}
