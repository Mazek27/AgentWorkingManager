import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NewTaskForm } from './NewTaskForm';

const task = (id: string, title: string, status = 'todo') => ({ id, projectId: 'p1', title, status });

const render = (extra: ReadonlyArray<readonly [readonly unknown[], unknown]> = []) =>
  renderStatic(<NewTaskForm projectId="p1" onDone={() => {}} />, {
    data: [[keys.tasks('p1'), [task('t1', 'Open one'), task('t2', 'Finished', 'done')]], ...extra],
  });

describe('NewTaskForm', () => {
  it('renders the fields with their labels and the Blocked by multi-select (placeholder None)', () => {
    const html = render();
    expect(html).toContain('for="t-title"');
    expect(html).toContain('id="t-title"');
    expect(html).toContain('for="t-desc"');
    expect(html).toContain('Subtasks (one per line)');
    expect(html).toContain('Blocked by (optional)');
    // MultiSelect trigger: Popover button with the placeholder; the options live in the closed popover.
    expect(html).toMatch(/id="t-deps"[^>]*aria-haspopup="dialog"|aria-haspopup="dialog"[^>]*id="t-deps"/);
    expect(html).toContain('None');
    expect(html).not.toContain('Open one');
    expect(html).toContain('Create task');
  });

  it('has a Priority select defaulting to P2 Normal', () => {
    const html = render();
    expect(html).toContain('for="t-priority"');
    expect(html).toMatch(/role="combobox"[^>]*id="t-priority"|id="t-priority"[^>]*role="combobox"/);
    expect(html).toContain('P2 Normal');
  });

  it('shows Template and Milestone selects only when the project has some', () => {
    expect(render()).not.toContain('t-template');
    const html = render([
      [keys.templates('p1'), [{ id: 'tp', name: 'Release', subtasks: ['a', 'b'] }]],
      [keys.milestones('p1'), [{ id: 'm1', name: 'v1.0' }]],
    ]);
    expect(html).toMatch(/role="combobox"[^>]*id="t-template"|id="t-template"[^>]*role="combobox"/);
    expect(html).toContain('id="t-milestone"');
  });

  it('shows the Labels multi-select only when the project has labels', () => {
    expect(render()).not.toContain('t-labels');
    const html = render([[keys.labels('p1'), [{ id: 'l1', name: 'bug', color: 'red', taskCount: 0 }]]]);
    expect(html).toContain('Labels (optional)');
    expect(html).toMatch(/id="t-labels"[^>]*aria-haspopup="dialog"|aria-haspopup="dialog"[^>]*id="t-labels"/);
  });

  it('has an optional Due date field (date input, no Clear while empty)', () => {
    const html = render();
    expect(html).toContain('Due date (optional)');
    expect(html).toMatch(/id="t-due"[^>]*type="date"|type="date"[^>]*id="t-due"/);
    expect(html).not.toContain('Clear due date');
  });

  it('hides Blocked by without open tasks', () => {
    const html = renderStatic(<NewTaskForm projectId="p1" onDone={() => {}} />, { data: [[keys.tasks('p1'), []]] });
    expect(html).not.toContain('Blocked by');
  });
});
