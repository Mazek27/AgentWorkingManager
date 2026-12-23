import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { TaskChipsCard } from './TaskChipsCard';

const task = {
  id: 't1',
  key: 'AWM-277',
  title: 'Redesign badge system',
  status: 'in_progress',
  priority: 'p1',
  estimate: null,
  labels: [],
  fields: {},
  openQuestions: 0,
  prCount: 0,
  isReady: true,
  subtaskCounts: { total: 3, done: 1, todo: 1, in_progress: 1, blocked: 0 },
  subtaskModels: { fable: 0, opus: 2, sonnet: 1, haiku: 0, none: 0 },
  subtasks: [],
} as unknown as TaskDetail;

describe('TaskChipsCard', () => {
  it('shows the key, the title, the priority and the model mix', () => {
    const html = renderStatic(<TaskChipsCard task={task} />);
    expect(html).toContain('AWM-277');
    expect(html).toContain('Redesign badge system');
    expect(html).toContain('P1');
    expect(html).toContain('bg-opus-chip');
    expect(html).toContain('bg-sonnet-chip');
  });

  it('reads hasHandoff from the task detail: "no handoff" only on a done task without a handoff summary', () => {
    const done = (hasHandoff: boolean) => ({ ...task, status: 'done', hasHandoff }) as TaskDetail;
    expect(renderStatic(<TaskChipsCard task={done(false)} />)).toContain('no handoff');
    expect(renderStatic(<TaskChipsCard task={done(true)} />)).not.toContain('no handoff');
  });
});
