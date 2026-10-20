import type { TaskWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneTaskRow } from './MilestoneTaskRow';

const task = (over: Record<string, unknown> = {}): TaskWithCounts =>
  ({
    id: 't1',
    projectId: 'p1',
    key: 'AWM-12',
    title: 'Fix the thing',
    status: 'in_progress',
    priority: 'p0',
    estimate: 'M',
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
    actualMinutes: null,
    dueDate: null,
    orphaned: false,
    hasNotes: false,
    hasHandoff: true,
    assignedAgent: null,
    externalRef: null,
    milestoneId: 'm1',
    parentId: null,
    archivedAt: null,
    ...over,
  }) as unknown as TaskWithCounts;

const render = (t: TaskWithCounts) =>
  renderStatic(
    <ul>
      <MilestoneTaskRow task={t} />
    </ul>,
  );

describe('MilestoneTaskRow', () => {
  it('shows key, linked title, chips and status', () => {
    const html = render(task());
    expect(html).toContain('>AWM-12<');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Fix the thing');
    expect(html).toContain('>P0<');
    expect(html).toContain('est M');
    expect(html).toContain('>In progress<');
    expect(html).not.toContain('opacity-60');
  });

  it('dims archived tasks', () => {
    expect(render(task({ archivedAt: '2026-10-01T00:00:00.000Z' }))).toContain('opacity-60');
  });
});
