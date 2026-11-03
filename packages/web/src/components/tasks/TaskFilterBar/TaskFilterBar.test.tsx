import type { Agent, CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTERS, type FilterCounts, type UiFilters } from '@/lib/tasks/taskFilters';
import { renderStatic } from '@/test/renderStatic';
import { sortOptions, TaskFilterBar } from './TaskFilterBar';

const counts: FilterCounts = {
  all: 3,
  todo: 1,
  in_progress: 1,
  blocked: 0,
  done: 1,
  orphaned: 0,
  needsInput: 0,
  archived: 0,
};
const render = (filters: UiFilters, extra: { hideSort?: boolean } = {}) =>
  renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} onChange={() => {}} {...extra} />);

const trigger = (html: string, label: string) =>
  new RegExp(`<button[^>]*aria-label="${label}"[^>]*>.*?</button>`).exec(html)?.[0];

describe('TaskFilterBar sprint', () => {
  it('shows the Sprint select only with sprints or a sprint in the URL; a sprint filter is active', () => {
    expect(trigger(render(EMPTY_FILTERS), 'Sprint')).toBeUndefined();
    const withUrl = render({ ...EMPTY_FILTERS, sprint: 'gone' });
    expect(trigger(withUrl, 'Sprint')).toContain('Unknown sprint');
    expect(withUrl).toContain('>Clear filters<');
    const sprints = [{ id: 's1', name: 'S1', state: 'active', startDate: '2026-10-01' }] as never;
    const html = renderStatic(
      <TaskFilterBar
        filters={{ ...EMPTY_FILTERS, sprint: 'none' }}
        counts={counts}
        agents={[]}
        sprints={sprints}
        onChange={() => {}}
      />,
    );
    expect(trigger(html, 'Sprint')).toContain('Backlog (no sprint)');
  });
});

describe('TaskFilterBar priority and sort', () => {
  it('has a Priority multi-select (placeholder "All priorities") and a Sort select (board order by default)', () => {
    const html = render(EMPTY_FILTERS);
    expect(trigger(html, 'Priority')).toContain('All priorities');
    expect(trigger(html, 'Priority')).toContain('aria-haspopup="dialog"');
    expect(trigger(html, 'Sort')).toContain('role="combobox"');
    expect(html).toContain('Sort: board order');
    expect(html).not.toContain('>Clear filters<');
  });

  it('summarises the picked priorities; a priority filter is active, the sort alone is not', () => {
    expect(trigger(render({ ...EMPTY_FILTERS, priority: ['p0', 'p1'] }), 'Priority')).toContain('Priority: P0, P1');
    expect(render({ ...EMPTY_FILTERS, priority: ['p0'] })).toContain('>Clear filters<');
    expect(render({ ...EMPTY_FILTERS, sort: 'priority' })).not.toContain('>Clear filters<');
  });

  it('has a Due select (any by default) and a "Sort: due date" option; a due filter is active', () => {
    const html = render(EMPTY_FILTERS);
    expect(trigger(html, 'Due')).toContain('role="combobox"');
    expect(trigger(html, 'Due')).toContain('Any due date');
    expect(html).not.toContain('>Clear filters<');
    const overdue = render({ ...EMPTY_FILTERS, due: 'overdue' });
    expect(trigger(overdue, 'Due')).toContain('Overdue');
    expect(overdue).toContain('>Clear filters<');
    expect(trigger(render({ ...EMPTY_FILTERS, sort: 'due' }), 'Sort')).toContain('Sort: due date');
    expect(render({ ...EMPTY_FILTERS, sort: 'due' })).not.toContain('>Clear filters<');
  });

  it('hideSort drops the Sort select (the board keeps board order)', () => {
    const html = render(EMPTY_FILTERS, { hideSort: true });
    expect(trigger(html, 'Sort')).toBeUndefined();
    expect(trigger(html, 'Priority')).toBeDefined();
  });
});

describe('TaskFilterBar labels', () => {
  const labels = [
    { id: 'l1', projectId: 'p1', name: 'api', color: 'blue' as const, createdAt: '', updatedAt: '' },
    { id: 'l2', projectId: 'p1', name: 'bug', color: 'red' as const, createdAt: '', updatedAt: '' },
  ];
  const withLabels = (filters: UiFilters, list = labels) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} labels={list} onChange={() => {}} />);

  it('shows the Labels multi-select only when the project has labels or the URL names one', () => {
    expect(trigger(render(EMPTY_FILTERS), 'Labels')).toBeUndefined();
    expect(trigger(withLabels(EMPTY_FILTERS), 'Labels')).toContain('All labels');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: ['gone'] }, []), 'Labels')).toContain('Labels: Unknown label');
  });

  it('summarises the picked labels or "No labels"; a label filter is active', () => {
    const picked = withLabels({ ...EMPTY_FILTERS, label: ['l2', 'l1'] });
    expect(trigger(picked, 'Labels')).toContain('Labels: api, bug');
    expect(picked).toContain('>Clear filters<');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: 'none' }), 'Labels')).toContain('No labels');
  });
});

describe('TaskFilterBar role', () => {
  const agent = (role: Agent['role']): Agent => ({
    id: `a-${role ?? 'none'}`,
    name: 'impl',
    projectId: 'p1',
    sessionLabel: null,
    role,
    registeredAt: '',
    lastSeenAt: '',
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    parentAgentId: null,
  });
  const withAgents = (filters: UiFilters, agents: Agent[]) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={agents} onChange={() => {}} />);

  it('shows the Role select only when an agent has a role or the URL names one', () => {
    expect(trigger(withAgents(EMPTY_FILTERS, [agent(null)]), 'Role')).toBeUndefined();
    const html = withAgents(EMPTY_FILTERS, [agent('implementer')]);
    expect(trigger(html, 'Role')).toContain('All roles');
    expect(trigger(html, 'Role')).toContain('role="combobox"');
    const picked = withAgents({ ...EMPTY_FILTERS, role: 'reviewer' }, []);
    expect(trigger(picked, 'Role')).toContain('Role: reviewer');
    expect(picked).toContain('>Clear filters<');
  });
});

const tabCounts: FilterCounts = {
  all: 4,
  todo: 1,
  in_progress: 1,
  blocked: 1,
  done: 1,
  orphaned: 0,
  needsInput: 0,
  archived: 0,
};
const bar = (extra: Partial<Parameters<typeof TaskFilterBar>[0]> = {}) =>
  renderStatic(<TaskFilterBar filters={EMPTY_FILTERS} counts={tabCounts} agents={[]} onChange={() => {}} {...extra} />);

describe('TaskFilterBar status tabs', () => {
  it('has no "In review" tab without the review gate or tasks in review', () => {
    const html = bar();
    expect(html).toContain('Blocked 1');
    expect(html).not.toContain('In review');
  });

  it('shows "In review" with the review gate, with tasks in review, or while it is the filter', () => {
    expect(bar({ showReview: true })).toContain('In review 0');
    expect(bar({ counts: { ...tabCounts, in_review: 2 } })).toContain('In review 2');
    expect(bar({ filters: { ...EMPTY_FILTERS, status: 'in_review' } })).toContain('In review 0');
  });
});

describe('TaskFilterBar custom fields', () => {
  const ts = '2026-10-08T00:00:00.000Z';
  const field = (id: string, name: string, type: CustomField['type'], extra: Partial<CustomField> = {}): CustomField =>
    ({
      id,
      projectId: 'p1',
      name,
      type,
      options: [],
      onCard: false,
      inList: false,
      filterable: true,
      required: false,
      position: 1,
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
      ...extra,
    }) as CustomField;
  const fields = [
    field('c', 'Severity', 'choice', { position: 1, options: [{ id: 'o1', name: 'high', color: 'red' }] }),
    field('b', 'Billable', 'boolean', { position: 2 }),
    field('n', 'Points', 'number', { position: 3 }),
    field('d', 'Due', 'date', { position: 4 }),
    field('t', 'Notes', 'text', { position: 5 }),
    field('h', 'Hidden', 'boolean', { position: 6, filterable: false }),
    field('a', 'Old', 'boolean', { position: 7, archivedAt: ts }),
  ];
  const withFields = (filters: UiFilters, list: CustomField[] = fields) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} fields={list} onChange={() => {}} />);

  it('renders a control per type, only for live filterable fields', () => {
    const html = withFields(EMPTY_FILTERS);
    expect(trigger(html, 'Severity')).toContain('Severity: all');
    expect(trigger(html, 'Billable')).toContain('role="combobox"');
    expect(html).toContain('aria-label="Points min"');
    expect(html).toContain('aria-label="Points max"');
    expect(html).toContain('aria-label="Due from"');
    expect(html).toContain('aria-label="Due to"');
    for (const hidden of ['Notes', 'Hidden', 'Old']) expect(html).not.toContain(`aria-label="${hidden}`);
    expect(html).not.toContain('Unknown field filter');
  });

  it('shows a picked clause, activates Clear filters and chips a clause without a control', () => {
    const html = withFields({
      ...EMPTY_FILTERS,
      fields: [
        { fieldId: 'c', op: 'in', values: ['o1'] },
        { fieldId: 'gone', op: 'any' },
      ],
    });
    expect(trigger(html, 'Severity')).toContain('Severity: high');
    expect(html).toContain('>Clear filters<');
    expect(html).toContain('Unknown field filter');
    expect(html).toContain('aria-label="Remove unknown field filter"');
  });

  it('shows no chip while the fields load', () => {
    const filters = { ...EMPTY_FILTERS, fields: [{ fieldId: 'gone', op: 'any' as const }] };
    const html = renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} onChange={() => {}} />);
    expect(html).not.toContain('Unknown field filter');
  });

  it('sort options: board order / priority / due plus one "Sort: <name>" per live sortable field (position order)', () => {
    const list = [
      field('n', 'Points', 'number', { position: 3 }),
      field('m', 'Tags', 'multi_choice', { position: 2 }),
      field('c', 'Severity', 'choice', { position: 1, options: [] }),
      field('a', 'Old', 'boolean', { position: 4, archivedAt: ts }),
    ];
    expect(sortOptions(list).map((o) => [o.value, o.label])).toEqual([
      ['position', 'Sort: board order'],
      ['priority', 'Sort: priority'],
      ['due', 'Sort: due date'],
      ['field:c', 'Sort: Severity'],
      ['field:n', 'Sort: Points'],
    ]);
    expect(sortOptions(undefined)).toHaveLength(3);
    expect(trigger(withFields({ ...EMPTY_FILTERS, sort: 'field:n' }, list), 'Sort')).toContain('Sort: Points');
  });
});

describe('TaskFilterBar epics', () => {
  const epics = [{ id: 'e1', title: 'Parent tasks' }];
  const withEpics = (filters: UiFilters, list = epics) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} epics={list} onChange={() => {}} />);

  it('shows the Epic select and "Epics only" only when the project has epics or the URL names one', () => {
    const none = render(EMPTY_FILTERS);
    expect(trigger(none, 'Epic')).toBeUndefined();
    expect(none).not.toContain('Epics only');
    const html = withEpics(EMPTY_FILTERS);
    expect(trigger(html, 'Epic')).toContain('All tasks');
    expect(html).toContain('Epics only');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'none' }), 'Epic')).toContain('Top-level only');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'e1' }), 'Epic')).toContain('Epic: Parent tasks');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'gone' }, []), 'Epic')).toContain('Unknown epic');
    expect(withEpics({ ...EMPTY_FILTERS, epic: true }, [])).toContain('Epics only');
  });
});

describe('TaskFilterBar layout (V03)', () => {
  it('row 1: status control and pills share one left-aligned wrapping row; row 2 puts Role after Sort', () => {
    const html = renderStatic(
      <TaskFilterBar
        filters={{ ...EMPTY_FILTERS, role: 'reviewer' }}
        counts={{ ...counts, orphaned: 1, needsInput: 1 }}
        agents={[]}
        trash={{ count: 2, open: false, onToggle: () => {} }}
        onChange={() => {}}
      />,
    );
    const rows = html.split('<div class="flex flex-wrap items-center gap-2">');
    const row1 = rows[1];
    expect(row1).not.toContain('justify-between');
    expect(row1).not.toContain('ml-auto');
    const order = ['aria-label="Task status"', 'Orphaned', 'Needs input', 'Show archived', 'Trash'].map((s) =>
      row1.indexOf(s),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const row2 = rows[2];
    const idx = [
      'aria-label="Agent"',
      'aria-label="Priority"',
      'aria-label="Due"',
      'aria-label="Sort"',
      'aria-label="Role"',
    ].map((s) => row2.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });
});
