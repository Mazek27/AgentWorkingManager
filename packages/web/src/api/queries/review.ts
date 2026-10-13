import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReviewReport, ReviewSettings, RunReviewResult, SetReviewSettingsInput } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateReview } from '@/api/queries/invalidation';

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

/** Live board review of the project (`GET /api/projects/:id/review`, CONTRACT "Board review"); read-only. */
export function useReviewReport(projectId: string) {
  return useQuery({
    queryKey: keys.reviewReport(projectId),
    queryFn: () => apiFetch<ReviewReport>(`${base(projectId)}/review`),
  });
}

/** The project's review settings; always an object (no stored row = defaults, `enabled` false). */
export function useReviewSettings(projectId: string) {
  return useQuery({
    queryKey: keys.reviewSettings(projectId),
    queryFn: () => apiFetch<ReviewSettings>(`${base(projectId)}/review-settings`),
  });
}

/** Saves the settings (full replace); a bad cron / zone fails with ApiError 400. */
export function useSetReviewSettings(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetReviewSettingsInput) =>
      apiFetch<ReviewSettings>(`${base(projectId)}/review-settings`, { method: 'PUT', ...jsonBody(input) }),
    onSettled: () => invalidateReview(qc, projectId),
  });
}

/** Resets the settings to the defaults (DELETE). */
export function useResetReviewSettings(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`${base(projectId)}/review-settings`, { method: 'DELETE' }),
    onSettled: () => invalidateReview(qc, projectId),
  });
}

/** "Run now": refreshes the stored result and posts the project message when the settings ask for it. */
export function useRunReview(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<RunReviewResult>(`${base(projectId)}/review/run`, { method: 'POST' }),
    onSettled: () => invalidateReview(qc, projectId),
  });
}
