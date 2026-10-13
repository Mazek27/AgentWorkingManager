import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { MilestoneWithCounts, TaskWithCounts } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneTasks } from './MilestoneTasks';

const milestone: MilestoneWithCounts = {
  id: 'm1',
  projectId: 'p1',
  name: 'v1.0',
  description: 'First release',
  dueDate: '2026-12-01',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  taskCounts: { total: 8, todo: 4, in_progress: 2, in_review: 0, blocked: 1, done: 1 },
};

describe('MilestoneTasks', () => {
  const task = (i: number): TaskWithCounts =>
    ({
      id: `t${i}`,
      projectId: 'p1',
      title: `Task ${i}`,
      status: 'in_progress',
      priority: 'p2',
      openQuestions: 0,
      subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 },
      criteriaCounts: { total: 0, done: 0 },
      childCounts: { total: 0, done: 0 },
      labels: [],
      isReady: true,
      blockedBy: [],
      prCount: 0,
      prState: null,
      prChecks: null,
      gateCheck: null,
      estimate: null,
      actualMinutes: null,
      dueDate: null,
      orphaned: false,
      hasNotes: false,
      assignedAgent: null,
      externalRef: null,
      milestoneId: 'm1',
      parentId: null,
      archivedAt: null,
    }) as unknown as TaskWithCounts;
  const render = (client: QueryClient, defaultOpen: boolean) =>
    renderStatic(<MilestoneTasks projectId="p1" milestone={milestone} defaultOpen={defaultOpen} />, { queryClient: client });

  it('does not fetch or render tasks while collapsed', () => {
    const client = new QueryClient();
    const html = render(client, false);
    expect(html).toContain('Tasks (8)');
    expect(html).not.toContain('Loading...');
    expect(client.isFetching()).toBe(0);
  });

  it('lists the tasks with status badge and link, and Load more while there is a next cursor', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [{ items: [task(1), task(2)], nextCursor: 'c1', total: 8 }],
      pageParams: [undefined],
    });
    const html = render(client, true);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Task 1');
    expect(html).toContain('href="/projects/p1/tasks/t2"');
    expect(html).toContain('>In progress<');
    expect(html).toContain('>Load more<');
  });

  it('shows the TaskChips of each row (priority square, estimate ring)', () => {
    const client = new QueryClient();
    const t = { ...task(1), priority: 'p0', estimate: 'M' } as TaskWithCounts;
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), { pages: [{ items: [t], nextCursor: null, total: 1 }], pageParams: [undefined] });
    const html = render(client, true);
    expect(html).toContain('>P0<');
    expect(html).toContain('est M');
  });

  it('marks archived tasks and shows a row seen on two pages once', () => {
    const client = new QueryClient();
    const archived = { ...task(3), archivedAt: '2026-10-01T00:00:00.000Z' } as TaskWithCounts;
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [
        { items: [task(1), archived], nextCursor: 'c1', total: 3 },
        { items: [archived, task(4)], nextCursor: null, total: 3 },
      ],
      pageParams: [undefined, 'c1'],
    });
    const html = render(client, true);
    expect(html.match(/Task 3</g)).toHaveLength(1);
    expect(html).toContain('>archived<');
    expect(html).toContain('Task 4');
  });

  it('hides Load more on the last page', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [{ items: [task(1)], nextCursor: null, total: 1 }],
      pageParams: [undefined],
    });
    expect(render(client, true)).not.toContain('Load more');
  });
});
