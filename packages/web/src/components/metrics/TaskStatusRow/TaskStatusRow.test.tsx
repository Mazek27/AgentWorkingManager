import type { TaskMetrics } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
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


describe('TaskStatusRow', () => {
  it('links the task, scales the bar to the longest task and shows the total', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <TaskStatusRow projectId="p1" task={task} maxMs={100 * H} expanded={false} onToggle={() => {}} detail={undefined} />
        </ul>
      </MemoryRouter>,
    );
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('width:max(6px, 50%)');
    expect(html).toContain('2d 02h');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-status="blocked"');
    // The bar is a named image with the per-status breakdown (lib/metrics barTitle) as tooltip.
    expect(html).toContain('aria-label="To do: 5h 00m · In progress: 15h 00m · Blocked: 1d 06h"');
    expect(html).toContain('data-tip="SSE reconnect drops events after sleep"');
  });

  it('lists subtasks when expanded and strikes deleted tasks', () => {
    const detail: TaskMetrics = {
      ...task,
      subtasks: [{ id: 's1', title: 'Reconnect with backoff', status: 'done', deleted: false, statusMs: { todo: H, in_progress: H, in_review: 0, blocked: 0, done: 0 } }],
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <TaskStatusRow projectId="p1" task={{ ...task, deleted: true }} maxMs={50 * H} expanded onToggle={() => {}} detail={detail} />
        </ul>
      </MemoryRouter>,
    );
    expect(html).not.toContain('href=');
    expect(html).toContain('line-through');
    expect(html).toContain('deleted</span>');
    expect(html).toMatch(/class="[^"]*text-muted"[^>]*>deleted</);
    expect(html).toContain('Reconnect with backoff');
    expect(html).toContain('width:max(6px, 4%)');
  });

  it('shows archived as a muted Meta chip (plain tint, no ring)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <TaskStatusRow projectId="p1" task={{ ...task, archived: true }} maxMs={100 * H} expanded={false} onToggle={() => {}} detail={undefined} />
        </ul>
      </MemoryRouter>,
    );
    expect(html).toMatch(/<span class="[^"]*rounded-full[^"]*text-muted"[^>]*>archived<\/span>/);
    expect(html).not.toContain('shadow-[inset');
    expect(html).not.toContain('deleted');
  });
});
