import type { TaskWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { statusLabel } from '@/lib/tasks/status';
import { renderStatic } from '@/test/renderStatic';
import { SprintTaskRow } from './SprintTaskRow';

const task = (over: Partial<TaskWithCounts> = {}): TaskWithCounts =>
  ({
    id: 't1',
    projectId: 'p1',
    key: 'AWM-12',
    title: 'Fix login',
    status: 'todo',
    priority: 'p2',
    position: 1,
    estimate: null,
    actualMinutes: null,
    openQuestions: 0,
    subtaskCounts: { total: 0, done: 0 },
    isReady: true,
    labels: [],
    ...over,
  }) as unknown as TaskWithCounts;

describe('SprintTaskRow', () => {
  it('links to the task with key, title and status; open tasks without estimate get the alert', () => {
    const html = renderStatic(
      <ul>
        <SprintTaskRow task={task()} />
      </ul>,
    );
    expect(html).toContain('AWM-12');
    expect(html).toContain('Fix login');
    expect(html).toContain('href="');
    expect(html).toContain('>unestimated<');
  });

  it('no unestimated alert with an estimate or on done tasks', () => {
    expect(
      renderStatic(
        <ul>
          <SprintTaskRow task={task({ estimate: 'S' })} />
        </ul>,
      ),
    ).not.toContain('>unestimated<');
    expect(
      renderStatic(
        <ul>
          <SprintTaskRow task={task({ status: 'done' })} />
        </ul>,
      ),
    ).not.toContain('>unestimated<');
  });

  it('puts the status in the State slot: priority, status, then the estimate', () => {
    const html = renderStatic(
      <ul>
        <SprintTaskRow task={task({ priority: 'p0', estimate: 'M' })} />
      </ul>,
    );
    const p = html.indexOf('>P0<');
    const st = html.indexOf(`>${statusLabel('todo')}<`);
    const est = html.indexOf('est M');
    expect(p).toBeGreaterThan(-1);
    expect(st).toBeGreaterThan(p);
    expect(est).toBeGreaterThan(st);
  });
});
