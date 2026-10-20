import type { ProjectMetrics } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TimeInStatusCard } from './TimeInStatusCard';

const H = 3_600_000;
const mk = (i: number) => ({
  id: `t${i}`,
  title: `Task ${i}`,
  status: 'todo',
  deleted: false,
  archived: false,
  statusMs: { todo: i * H, in_progress: 0, in_review: 0, blocked: 0, done: 0 },
  lastActivityAt: '2026-01-15T12:00:00.000Z',
});
const data = { tasks: [1, 2, 3, 4, 5, 6, 7].map(mk), totals: { taskCount: 7 } } as unknown as ProjectMetrics;

describe('TimeInStatusCard', () => {
  it('lists the top 5 longest and offers Show all, without totals bar or legend', () => {
    const html = renderStatic(<TimeInStatusCard projectId="p1" range="30d" data={data} />);
    expect(html).toContain('Task 7');
    expect(html).toContain('Task 3');
    expect(html).not.toContain('Task 2<');
    expect(html).toContain('Show all');
    expect(html).not.toContain('All tasks');
    expect(html).not.toContain('Archived tasks are hidden');
  });

  it('shows task keys from the task index (archived tasks included)', () => {
    const index = { tasks: [{ id: 't7', key: 'AWM-7', title: 'Task 7' }], counts: {} };
    const html = renderStatic(<TimeInStatusCard projectId="p1" range="30d" data={data} />, {
      data: [[keys.taskIndex('p1', true), index]],
    });
    expect(html).toContain('AWM-7');
  });

  it('has an empty state', () => {
    const html = renderStatic(<TimeInStatusCard projectId="p1" range="30d" data={{ ...data, tasks: [] }} />);
    expect(html).toContain('No task activity in this window.');
    expect(html).not.toContain('Show all');
  });
});
