import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { invalidateForEvent } from './invalidate';
import { keys } from './keys';

// Unpark, finish, release and claim-by-another all reach the web as `task.changed`; a park is absent (not null) once
// removed, so the refetched data must replace the cached one, never merge into it.
describe('task.changed drops a stale park', () => {
  it.each([
    ['task page', keys.task('t')],
    ['board rows', keys.tasks('p')],
  ])('%s', async (_name, queryKey) => {
    const qc = new QueryClient();
    qc.setQueryData(queryKey, [{ id: 't', parked: [{ agentId: 'a' }] }]);
    const observer = new QueryObserver(qc, {
      queryKey,
      queryFn: async () => [{ id: 't' }],
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    invalidateForEvent(qc, { type: 'task.changed', projectId: 'p', taskId: 't' });
    await vi.waitFor(() => expect(qc.getQueryData(queryKey)).toEqual([{ id: 't' }]));
    unsubscribe();
  });
});
