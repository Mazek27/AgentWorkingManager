import type { CustomField, TaskTemplate } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NewTaskForm } from './NewTaskForm';

const task = (id: string, title: string, status = 'todo') => ({ id, projectId: 'p1', title, status });

const render = (extra: ReadonlyArray<readonly [readonly unknown[], unknown]> = []) =>
  renderStatic(<NewTaskForm projectId="p1" onDone={() => {}} />, {
    data: [
      [keys.taskIndex('p1', false), { tasks: [task('t1', 'Open one'), task('t2', 'Finished', 'done')], counts: {} }],
      ...extra,
    ],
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

  it('shows no similar-task card before a title is typed', () => {
    expect(render()).not.toContain('smart-recommendation');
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
    const html = renderStatic(<NewTaskForm projectId="p1" onDone={() => {}} />, {
      data: [[keys.taskIndex('p1', false), { tasks: [], counts: {} }]],
    });
    expect(html).not.toContain('Blocked by');
  });
});

const tts = '2026-10-08T00:00:00.000Z';
const releaseTpl: TaskTemplate = {
  id: 'tp',
  projectId: 'p1',
  name: 'Release',
  description: 'Cut a release',
  subtasks: ['a', 'b'],
  params: [],
  verification: [],
  steps: [
    { title: 'a', estimate: null, model: null },
    { title: 'b', estimate: null, model: null },
  ],
  labels: ['ops'],
  taskDescription: 'Do the release',
  criteria: ['Tests green'],
  priority: 'p1',
  estimate: 'M',
  createdAt: tts,
  updatedAt: tts,
};

describe('NewTaskForm templates and estimate', () => {
  it('renders the Estimate field', () => {
    const html = render();
    expect(html).toContain('for="t-estimate"');
    expect(html).toContain('id="t-estimate"');
  });

  it('places the Template select before the Description field', () => {
    const html = render([[keys.templates('p1'), [releaseTpl]]]);
    const tIdx = html.indexOf('id="t-template"');
    expect(tIdx).toBeGreaterThan(-1);
    expect(tIdx).toBeLessThan(html.indexOf('id="t-desc"'));
  });

  it('shows no template preview without a selection', () => {
    expect(render([[keys.templates('p1'), [releaseTpl]]])).not.toContain('template-preview');
  });
});

const fts = '2026-10-08T00:00:00.000Z';
const fbase = { projectId: 'p1', filterable: false, required: false, archivedAt: null, createdAt: fts, updatedAt: fts };
const sevField: CustomField = {
  ...fbase,
  id: 'f1',
  name: 'Severity',
  type: 'choice',
  position: 1,
  onCard: true,
  inList: false,
  options: [
    { id: 'o1', name: 'low', color: 'green' },
    { id: 'o2', name: 'high', color: 'red' },
  ],
};
const _dueField: CustomField = {
  ...fbase,
  id: 'f3',
  name: 'Due',
  type: 'text',
  position: 2,
  onCard: false,
  inList: true,
  options: [],
};
const reqField: CustomField = {
  ...fbase,
  id: 'f4',
  name: 'Points',
  type: 'number',
  position: 3,
  required: true,
  onCard: false,
  inList: false,
  options: [],
};

describe('NewTaskForm custom fields', () => {
  const withFields = (fields: CustomField[]) => render([[keys.fieldsList('p1', false), fields]]);

  it('shows required fields, hides optional ones behind More fields, and disables Create while a required one is missing', () => {
    const html = withFields([sevField, reqField]);
    expect(html).toContain('for="t-field-f4"');
    expect(html).toContain('aria-label="required"');
    expect(html).not.toContain('t-field-f1');
    expect(html).toContain('More fields (1)');
    expect(html).toContain('Required: Points');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""|<button[^>]*disabled=""[^>]*type="submit"/);
  });

  it('shows no field UI without definitions', () => {
    const html = render();
    expect(html).not.toContain('More fields');
    expect(html).not.toContain('Required:');
  });
});
