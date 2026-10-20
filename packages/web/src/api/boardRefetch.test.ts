import type { ServerEvent } from '@awm/shared';
import { QueryClient, type QueryKey, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { createInvalidationBatcher } from './invalidate';
import { keys } from './keys';

// The queries the Board tab keeps active: AppShell, ProjectLayout and BoardPage (useProjectTasks: one paged list per
// status column, the index, fields, milestones, labels, trash; plus sprints, open questions and the project's workers).
// The In review column is left out (it loads only with the review gate or tasks in review). Each distinct key is one
// request when invalidated, so the number of refetches per event is the "requests per event" of the Board.
const P = 'p';
const column = (status: 'todo' | 'in_progress' | 'blocked' | 'done') =>
  keys.taskPages(P, { status: [status], sort: 'position', limit: 50 });
const BOARD_QUERIES: QueryKey[] = [
  // AppShell
  keys.projects(),
  keys.agents(),
  keys.me(),
  keys.notificationUnreadCount(),
  keys.notificationToasts(),
  keys.views(P),
  // ProjectLayout
  keys.project(P),
  keys.agentsFor(P),
  keys.taskIndex(P, false),
  keys.overview(),
  // BoardPage / useProjectTasks
  column('todo'),
  column('in_progress'),
  column('blocked'),
  column('done'),
  keys.fieldsList(P, false),
  keys.milestones(P),
  keys.labels(P),
  keys.trash(P),
  keys.sprints(P),
  [...keys.questions(P), 'open'],
  keys.workers(P, false),
];

/** Mounts one observer per Board query, fires the event through the batcher and returns the refetched keys. */
async function refetchedBy(ev: ServerEvent): Promise<string[]> {
  const qc = new QueryClient();
  const fetched: string[] = [];
  const unsubscribe = BOARD_QUERIES.map((queryKey) =>
    new QueryObserver(qc, {
      queryKey,
      queryFn: async () => {
        fetched.push(JSON.stringify(queryKey));
        return 1;
      },
      staleTime: Infinity,
    }).subscribe(() => {}),
  );
  await new Promise((r) => setTimeout(r, 0));
  fetched.length = 0;
  const batcher = createInvalidationBatcher(qc);
  batcher.push(ev);
  batcher.flush();
  await new Promise((r) => setTimeout(r, 0));
  batcher.dispose();
  unsubscribe.forEach((u) => u());
  qc.clear();
  return fetched;
}

describe('Board refetches per live event', () => {
  it('task.changed without a status refetches 11 of the 20 Board queries (before the key split: 12, with the open questions)', async () => {
    const fetched = await refetchedBy({ type: 'task.changed', projectId: P, taskId: 't' });
    expect(fetched).toHaveLength(11);
    // Not refetched: me, notifications, views, the agent lists, workers, the open questions.
    for (const key of [
      [...keys.questions(P), 'open'],
      keys.me(),
      keys.notificationUnreadCount(),
      keys.notificationToasts(),
      keys.views(P),
      keys.agents(),
      keys.agentsFor(P),
      keys.workers(P, false),
    ]) {
      expect(fetched).not.toContain(JSON.stringify(key));
    }
  });

  it('task.changed with the task status refetches that one column page, not all 4: 8', async () => {
    const fetched = await refetchedBy({ type: 'task.changed', projectId: P, taskId: 't', status: 'todo' });
    expect(fetched).toHaveLength(8);
    expect(fetched).toContain(JSON.stringify(column('todo')));
    for (const status of ['in_progress', 'blocked', 'done'] as const)
      expect(fetched).not.toContain(JSON.stringify(column(status)));
  });

  it('task.changed of a move (status + from) refetches the two columns it touches: 9', async () => {
    const fetched = await refetchedBy({
      type: 'task.changed',
      projectId: P,
      taskId: 't',
      status: 'done',
      from: 'in_progress',
    });
    expect(fetched).toHaveLength(9);
    const columns = fetched.filter((k) => k.startsWith('["task-pages"'));
    expect(columns.sort()).toEqual([column('in_progress'), column('done')].map((k) => JSON.stringify(k)).sort());
  });

  it('a batch of status events and one without a status refetches every column once', async () => {
    const qc = new QueryClient();
    const fetched: string[] = [];
    const list = keys.taskPages(P, { sort: 'position', limit: 50 });
    const queries = [column('todo'), column('in_progress'), column('blocked'), column('done'), list];
    const unsubscribe = queries.map((queryKey) =>
      new QueryObserver(qc, {
        queryKey,
        queryFn: async () => {
          fetched.push(JSON.stringify(queryKey));
          return 1;
        },
        staleTime: Infinity,
      }).subscribe(() => {}),
    );
    await new Promise((r) => setTimeout(r, 0));
    fetched.length = 0;
    const batcher = createInvalidationBatcher(qc);
    batcher.push({ type: 'task.changed', projectId: P, taskId: 't', status: 'done', from: 'todo' });
    batcher.flush();
    await new Promise((r) => setTimeout(r, 0));
    // The List tab's unfiltered list holds both statuses and refetches once; blocked / in progress stay.
    expect(fetched.sort()).toEqual([column('todo'), column('done'), list].map((k) => JSON.stringify(k)).sort());
    fetched.length = 0;
    batcher.push({ type: 'task.changed', projectId: P, taskId: 't', status: 'done' });
    batcher.push({ type: 'task.changed', projectId: P });
    batcher.flush();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetched.sort()).toEqual(queries.map((k) => JSON.stringify(k)).sort());
    batcher.dispose();
    unsubscribe.forEach((u) => u());
    qc.clear();
  });

  it('subtask.changed refetches the 4 column pages, overview and trash only: 6 (before: 7, with the index)', async () => {
    const fetched = await refetchedBy({ type: 'subtask.changed', projectId: P, taskId: 't', subtaskId: 's' });
    expect(fetched.sort()).toEqual(
      [
        ...[
          column('todo'),
          column('in_progress'),
          column('blocked'),
          column('done'),
          keys.overview(),
          keys.trash(P),
        ].map((k) => JSON.stringify(k)),
      ].sort(),
    );
  });

  it('agent.changed (a heartbeat) refetches the 2 agent lists only: 2 (before: 9, with the 4 column pages, the index, the overview and the workers)', async () => {
    const fetched = await refetchedBy({ type: 'agent.changed', projectId: P });
    expect(fetched.sort()).toEqual([JSON.stringify(keys.agents()), JSON.stringify(keys.agentsFor(P))].sort());
  });
});
