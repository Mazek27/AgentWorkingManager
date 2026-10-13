import type { TaskMetrics } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TaskStatusRow } from './TaskStatusRow';

const H = 3_600_000;

const task: TaskMetrics = {
  id: 't1',
  title: 'SSE reconnect drops events after sleep',
  status: 'blocked',
  deleted: false,
  archived: false,
  statusMs: { todo: 5 * H, in_progress: 15 * H, in_review: 0, blocked: 30 * H, done: 0 },
  lastActivityAt: '2026-01-15T12:00:00.000Z',
};

const render = (t: TaskMetrics, taskKey?: string) =>
  renderStatic(
    <ul>
      <TaskStatusRow projectId="p1" task={t} taskKey={taskKey} />
    </ul>,
  );

describe('TaskStatusRow', () => {
  it('shows key, linked title, a fixed 150px bar and the total', () => {
    const html = render(task, 'AWM-7');
    expect(html).toContain('AWM-7');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('w-[150px]');
    expect(html).toContain('2d 02h');
    expect(html).toContain('data-status="blocked"');
    expect(html).toContain('aria-label="To do: 5h 00m · In progress: 15h 00m · Blocked: 1d 06h"');
    expect(html).toContain('data-tip="SSE reconnect drops events after sleep"');
    expect(html).not.toContain('aria-expanded');
  });

  it('dims a deleted task, drops the link and adds a deleted chip', () => {
    const html = render({ ...task, deleted: true });
    expect(html).not.toContain('href=');
    expect(html).toContain('opacity-60');
    expect(html).toContain('line-through');
    expect(html).toMatch(/<span class="[^"]*text-muted"[^>]*>deleted<\/span>/);
  });

  it('shows archived as a muted Meta chip (plain tint, no ring)', () => {
    const html = render({ ...task, archived: true });
    expect(html).toMatch(/<span class="[^"]*rounded-full[^"]*text-muted"[^>]*>archived<\/span>/);
    expect(html).not.toContain('shadow-[inset');
    expect(html).not.toContain('deleted');
  });
});
