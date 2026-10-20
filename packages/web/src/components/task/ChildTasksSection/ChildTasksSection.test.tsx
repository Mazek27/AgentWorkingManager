import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { ChildTasksSection, openChildrenWarning } from './ChildTasksSection';

function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 'tEpic12345',
    projectId: 'p1',
    status: 'in_progress',
    children: [
      { id: 'c1', title: 'Write the API', status: 'done' },
      { id: 'c2', title: 'Build the UI', status: 'in_progress' },
      { id: 'c3', title: 'Docs', status: 'todo' },
    ],
    childCounts: { total: 3, done: 1 },
    ...over,
  } as unknown as TaskDetail;
}

const render = (t: TaskDetail, readOnly = false) => renderStatic(<ChildTasksSection task={t} readOnly={readOnly} />);

describe('ChildTasksSection', () => {
  it('lists the children with progress and the add form', () => {
    const html = render(task());
    expect(html).toContain('>Child tasks<');
    expect(html).toContain('Write the API');
    expect(html).toContain('Build the UI');
    expect(html).toContain('aria-label="1 of 3 child tasks done"');
    expect(html).toContain('placeholder="Add child task"');
    expect(html).not.toContain('Child tasks are full tasks');
    expect(html).not.toContain('role="status"');
  });

  it('renders with no children: hint and add form, no progress', () => {
    const html = render(task({ children: [], childCounts: { total: 0, done: 0 } }));
    expect(html).toContain('Child tasks are full tasks with their own status and assignee; steps are above.');
    expect(html).toContain('placeholder="Add child task"');
    expect(html).not.toContain('role="progressbar"');
  });

  it('warns only when the task is done / in review with open children', () => {
    expect(render(task({ status: 'done' }))).toContain('2 child tasks are still open.');
    expect(render(task({ status: 'in_review' }))).toContain('role="status"');
    expect(render(task({ status: 'done', children: [{ id: 'c1', title: 'A', status: 'done' }] }))).not.toContain(
      'role="status"',
    );
    expect(openChildrenWarning(1)).toBe('1 child task is still open.');
  });

  it('hides the add form when read-only', () => {
    expect(render(task(), true)).not.toContain('placeholder="Add child task"');
  });
});
