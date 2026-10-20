import type { CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { BulkActionBar, BulkDueDateForm, BulkFieldForm, taskCount } from './BulkActionBar';

const t = (id: string, status: 'todo' | 'done' = 'todo', archivedAt: string | null = null) => ({
  id,
  status,
  archivedAt,
});
const render = (
  tasks: ReturnType<typeof t>[],
  labels = [{ id: 'l1', name: 'bug' }],
  epics: { id: string; title: string }[] = [],
  fields: CustomField[] = [],
) =>
  renderStatic(
    <BulkActionBar
      projectId="p1"
      tasks={tasks}
      agents={[{ id: 'a1', name: 'alice' }]}
      milestones={[{ id: 'm1', name: 'v1' }]}
      labels={labels}
      epics={epics}
      fields={fields}
      onClear={() => {}}
    />,
  );

describe('BulkActionBar', () => {
  it('counts the selection', () => {
    expect(taskCount(1)).toBe('1 task');
    expect(taskCount(3)).toBe('3 tasks');
    const html = render([t('a'), t('b')]);
    expect(html).toContain('2 tasks selected');
    expect(html).toContain('aria-label="Bulk actions"');
  });

  it('offers status, priority, assignee, milestone and label actions, trash and clear', () => {
    const html = render([t('a')]);
    for (const label of [
      'Set status',
      'Set priority',
      'Set assignee',
      'Set milestone',
      'Set due date',
      'Add label',
      'Remove label',
    ]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain('Move to trash');
    expect(html).toContain('Clear selection');
    expect(render([t('a')], [])).not.toContain('aria-label="Add label"');
  });

  it('enables Archive only when every selected task is done; Unarchive when all are archived', () => {
    expect(render([t('a'), t('b', 'done')])).toContain('data-tip="Only done tasks can be archived"');
    const done = render([t('a', 'done'), t('b', 'done')]);
    expect(done).not.toContain('Only done tasks can be archived');
    expect(done).toContain('>Archive<');
    expect(render([t('a', 'done', '2026-10-01T00:00:00.000Z')])).toContain('>Unarchive<');
  });
});

describe('BulkActionBar sprints', () => {
  it('offers "Set sprint" only when the project has sprints', () => {
    const bar = (sprints: never[]) =>
      renderStatic(
        <BulkActionBar
          projectId="p1"
          tasks={[t('a')]}
          agents={[]}
          milestones={[]}
          labels={[]}
          sprints={sprints}
          onClear={() => {}}
        />,
      );
    expect(bar([])).not.toContain('aria-label="Set sprint"');
    expect(bar([{ id: 's1', name: 'S1', state: 'active', startDate: '2026-10-01' }] as never)).toContain(
      'aria-label="Set sprint"',
    );
  });
});

describe('BulkActionBar epics', () => {
  it('offers "Set epic" only when the project has epics', () => {
    expect(render([t('a')])).not.toContain('aria-label="Set epic"');
    expect(render([t('a')], [], [{ id: 'e1', title: 'Epic' }])).toContain('aria-label="Set epic"');
  });
});

describe('BulkDueDateForm', () => {
  it('has a date input, a disabled Set until a date is entered and a Clear due date button', () => {
    const html = renderStatic(<BulkDueDateForm onSet={() => {}} onClear={() => {}} />);
    expect(html).toContain('type="date"');
    expect(html).toContain('aria-label="Due date"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Set<\/button>/);
    expect(html).toContain('Clear due date');
  });
});

const ts = '2026-10-08T00:00:00.000Z';
const textField: CustomField = {
  id: 'f1',
  projectId: 'p1',
  name: 'Estimate',
  position: 1,
  type: 'text',
  options: [],
  onCard: false,
  inList: false,
  filterable: false,
  required: false,
  archivedAt: null,
  createdAt: ts,
  updatedAt: ts,
} as CustomField;

describe('BulkActionBar fields', () => {
  it('offers "Set field" only when the project has fields', () => {
    expect(render([t('a')])).not.toContain('aria-label="Set field"');
    expect(render([t('a')], [], [], [textField])).toContain('aria-label="Set field"');
  });
});

describe('BulkFieldForm', () => {
  it('starts with the field select, a disabled Set and no value editor', () => {
    const html = renderStatic(<BulkFieldForm fields={[textField]} onSet={() => {}} onClear={() => {}} />);
    expect(html).toContain('aria-label="Field"');
    expect(html).toContain('Choose a field');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Set<\/button>/);
    expect(html).not.toContain('bulk-field-value');
    expect(html).not.toContain('Clear value');
  });
});
