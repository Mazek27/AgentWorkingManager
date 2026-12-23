import { TipsItemSchema, TipsReportListSchema } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

export const TIPS_DAYS_DEFAULT = 14;

/** Daily Features tips reports of one project (`GET /api/projects/:id/tips?days=N`), newest day first. */
export function useProjectTips(projectId: string, days: number = TIPS_DAYS_DEFAULT) {
  return useQuery({
    queryKey: keys.projectTips(projectId, days),
    queryFn: async () =>
      TipsReportListSchema.parse(
        await apiFetch<unknown>(`/api/projects/${encodeURIComponent(projectId)}/tips?days=${days}`),
      ),
  });
}

/** Retro friction lines of the project's last `days` days, grouped (`GET /api/projects/:id/friction?days=N`). */
export function useProjectFriction(projectId: string, days: number) {
  return useQuery({
    queryKey: keys.projectFriction(projectId, days),
    queryFn: async () =>
      TipsItemSchema.array().parse(
        await apiFetch<unknown>(`/api/projects/${encodeURIComponent(projectId)}/friction?days=${days}`),
      ),
  });
}

/** Daily Features tips reports across all projects (`GET /api/tips?days=N`), newest day first. */
export function useGlobalTips(days: number = TIPS_DAYS_DEFAULT) {
  return useQuery({
    queryKey: keys.globalTips(days),
    queryFn: async () => TipsReportListSchema.parse(await apiFetch<unknown>(`/api/tips?days=${days}`)),
  });
}
