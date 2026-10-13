import { useQuery } from '@tanstack/react-query';
import type { Worker, WorkerRun } from '@awm/shared';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/**
 * Workers (`GET /api/workers`, CONTRACT "Workers"): agents run by `awm worker`, with their open run. Refreshed on
 * `worker.changed` / `agent.changed`. Stopped workers are hidden unless `includeStopped`.
 */
export function useWorkers(opts: { projectId?: string; includeStopped?: boolean } = {}) {
  const includeStopped = opts.includeStopped === true;
  return useQuery({
    queryKey: keys.workers(opts.projectId, includeStopped),
    queryFn: () => {
      const params = new URLSearchParams();
      if (opts.projectId) params.set('projectId', opts.projectId);
      if (includeStopped) params.set('includeStopped', 'true');
      const qs = params.toString();
      return apiFetch<Worker[]>(qs ? `/api/workers?${qs}` : '/api/workers');
    },
  });
}

/** The worker attempts on a task, newest first (`GET /api/tasks/:id/worker-runs`); refreshed on `worker.changed`. */
export function useTaskWorkerRuns(taskId: string) {
  return useQuery({
    queryKey: keys.taskWorkerRuns(taskId),
    queryFn: () => apiFetch<WorkerRun[]>(`/api/tasks/${encodeURIComponent(taskId)}/worker-runs`),
  });
}
