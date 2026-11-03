import type { Agent, CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  applyFilterPatch,
  EMPTY_FILTERS,
  type FilterCounts,
  parseFilters,
  type UiFilters,
} from '@/lib/tasks/taskFilters';
import {
  buildFilterGroups,
  type FilterModelInput,
  filterChips,
  filtersToValue,
  flattenRows,
  groupPatch,
  nextRowIndex,
  removeChipPatch,
  sortOptions,
  toggleOption,
} from './filterModel';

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
const agents = [{ id: 'a1', name: 'alpha', role: 'reviewer' }] as unknown as Agent[];
const ts = '2026-01-01T00:00:00Z';
const field = (id: string, name: string, type: string, extra: Partial<CustomField> = {}) =>
  ({
    id,
    name,
    type,
    position: 1,
    filterable: true,
    archivedAt: null,
    options: [],
    ...extra,
  }) as unknown as CustomField;
const fields = [
  field('c', 'Severity', 'choice', { options: [{ id: 'o1', name: 'high' }] as never }),
  field('b', 'Billable', 'boolean'),
  field('n', 'Points', 'number'),
  field('x', 'Old', 'choice', { archivedAt: ts }),
];

const input = (filters: UiFilters = EMPTY_FILTERS, extra: Partial<FilterModelInput> = {}): FilterModelInput => ({
  filters,
  counts,
  agents,
  fields,
  ...extra,
});
const url = (q: string) => parseFilters(new URLSearchParams(q));
const roundTrip = (q: string, groupId: string, next: string[]) => {
  const filters = url(q);
  const patch = groupPatch(filters, groupId, next);
  return applyFilterPatch(new URLSearchParams(q), patch ?? {}).toString();
};

describe('filter groups', () => {
  it('lists the groups present for the project; status can be hidden', () => {
    const ids = (i: FilterModelInput) => buildFilterGroups(i).map((g) => g.id);
    expect(ids(input())).toEqual(['status', 'priority', 'agent', 'role', 'due', 'flags', 'field:c', 'field:b']);
    expect(ids(input(EMPTY_FILTERS, { hideStatus: true }))).not.toContain('status');
    const full = ids(
      input(EMPTY_FILTERS, {
        milestones: [{ id: 'm1', name: 'M' }] as never,
        sprints: [{ id: 's1', name: 'S' }] as never,
        labels: [{ id: 'l1', name: 'bug' }] as never,
        epics: [{ id: 'e1', title: 'E' }],
      }),
    );
    expect(full).toEqual(
      expect.arrayContaining(['label', 'milestone', 'sprint', 'parent', 'agent', 'role', 'due', 'flags']),
    );
  });

  it('in review shows with the gate, tasks in review or as the filter', () => {
    const opts = (i: FilterModelInput) => buildFilterGroups(i)[0]?.options.map((o) => o.id);
    expect(opts(input())).not.toContain('in_review');
    expect(opts(input(EMPTY_FILTERS, { showReview: true }))).toContain('in_review');
    expect(opts(input({ ...EMPTY_FILTERS, status: 'in_review' }))).toContain('in_review');
  });

  it('keeps an unknown id from the URL as a removable option', () => {
    const groups = buildFilterGroups(
      input({ ...EMPTY_FILTERS, agent: 'gone', milestone: 'zz', sprint: 'q', parent: 'p' }),
    );
    const labelOf = (id: string) => groups.find((g) => g.id === id)?.options.at(-1)?.label;
    expect(labelOf('agent')).toBe('Unknown agent');
    expect(labelOf('milestone')).toBe('Unknown milestone');
    expect(labelOf('sprint')).toBe('Unknown sprint');
    expect(labelOf('parent')).toBe('Unknown epic');
  });
});

describe('URL <-> FilterValue', () => {
  it('maps every filter to its group value', () => {
    const f = url(
      'status=blocked&priority=p0,p1&agent=a1&role=reviewer&due=soon&epic=1&archived=1&label=none&milestone=none&sprint=active&fields=c:in:o1',
    );
    const groups = buildFilterGroups(input(f, { milestones: [] as never, sprints: [] as never, labels: [] as never }));
    const v = filtersToValue(f, groups);
    expect(v).toMatchObject({
      status: ['blocked'],
      priority: ['p0', 'p1'],
      agent: ['a1'],
      role: ['reviewer'],
      due: ['soon'],
      flags: ['epic', 'archived'],
      label: ['none'],
      milestone: ['none'],
      sprint: ['active'],
    });
  });

  it('writes the same params the old controls wrote', () => {
    expect(roundTrip('', 'priority', ['p0', 'p1'])).toBe('priority=p0%2Cp1');
    expect(roundTrip('status=todo', 'status', [])).toBe('');
    expect(roundTrip('', 'agent', ['none'])).toBe('agent=none');
    expect(roundTrip('', 'due', ['overdue'])).toBe('due=overdue');
    expect(roundTrip('', 'flags', ['orphaned', 'needsInput'])).toBe('orphaned=1&needsInput=1');
    expect(roundTrip('label=l1', 'label', ['l1', 'none'])).toBe('label=none');
    expect(roundTrip('label=none', 'label', ['none', 'l1'])).toBe('label=l1');
  });

  it('keeps other params (sort, group, q) and unrelated groups', () => {
    expect(roundTrip('q=hi&sort=due&group=agent', 'priority', ['p0'])).toBe('q=hi&priority=p0&sort=due&group=agent');
  });

  it('custom field groups: choice, none exclusivity and boolean', () => {
    expect(roundTrip('', 'field:c', ['o1'])).toBe('fields=c%3Ao1');
    const f = url('');
    expect(groupPatch(f, 'field:c', ['none'])?.fields).toEqual([{ fieldId: 'c', op: 'none' }]);
    expect(groupPatch(f, 'field:b', ['true'])?.fields).toEqual([{ fieldId: 'b', op: 'bool', bool: true }]);
    expect(groupPatch(f, 'field:b', [])?.fields).toEqual([]);
    expect(groupPatch(f, 'nope', [])).toBeNull();
  });
});

describe('toggle, chips and removal', () => {
  const groups = buildFilterGroups(input());
  const g = (id: string) => groups.find((x) => x.id === id)!;

  it('single groups replace, multi groups add, ticking again removes', () => {
    expect(toggleOption(g('status'), ['todo'], 'done')).toEqual(['done']);
    expect(toggleOption(g('priority'), ['p0'], 'p1')).toEqual(['p0', 'p1']);
    expect(toggleOption(g('priority'), ['p0', 'p1'], 'p0')).toEqual(['p1']);
  });

  it('one chip per chosen option, with the group prefix; each chip removes only itself', () => {
    const f = url('priority=p0,p1&due=soon&status=todo&from=2026-10-01');
    const v = filtersToValue(f, groups);
    const chips = filterChips(groups, v, f, fields);
    expect(chips.map((c) => c.label)).toEqual([
      'Status: To do',
      'Priority: P0',
      'Priority: P1',
      'Due soon',
      'Updated: 2026-10-01 to ...',
    ]);
    const p0 = chips.find((c) => c.optionId === 'p0')!;
    expect(removeChipPatch(p0, v, f)).toEqual({ priority: ['p1'] });
    const upd = chips.find((c) => c.groupId === 'updated')!;
    expect(removeChipPatch(upd, v, f)).toEqual({ from: '', to: '' });
  });

  it('chips unknown and range clauses, only once the fields are loaded', () => {
    const f = url(`fields=${encodeURIComponent('gone:any;n:range:1..5')}`);
    const chips = filterChips(groups, filtersToValue(f, groups), f, fields);
    expect(chips.map((c) => c.label)).toContain('Unknown field filter');
    expect(filterChips(groups, {}, f, undefined)).toEqual([]);
    const gone = chips.find((c) => c.label === 'Unknown field filter')!;
    expect((removeChipPatch(gone, {}, f)?.fields ?? []).some((c) => c.fieldId === 'gone')).toBe(false);
  });
});

describe('keyboard row model', () => {
  const groups = buildFilterGroups(input());
  it('flattens group headers with the options of open groups only', () => {
    const rows = flattenRows(groups, new Set(['priority']));
    expect(rows.filter((r) => r.kind === 'group')).toHaveLength(groups.length);
    expect(rows.filter((r) => r.kind === 'option')).toHaveLength(4);
  });

  it('arrow keys clamp, Home / End jump, others are ignored', () => {
    expect(nextRowIndex('ArrowDown', 0, 3)).toBe(1);
    expect(nextRowIndex('ArrowDown', 2, 3)).toBe(2);
    expect(nextRowIndex('ArrowUp', 0, 3)).toBe(0);
    expect(nextRowIndex('End', 0, 3)).toBe(2);
    expect(nextRowIndex('Home', 2, 3)).toBe(0);
    expect(nextRowIndex('a', 0, 3)).toBeNull();
    expect(nextRowIndex('ArrowDown', 0, 0)).toBeNull();
  });
});

describe('sortOptions', () => {
  it('built-ins plus one per live sortable field', () => {
    expect(sortOptions(fields).map((o) => o.value)).toEqual([
      'position',
      'priority',
      'due',
      'field:c',
      'field:b',
      'field:n',
    ]);
    expect(sortOptions(undefined)).toHaveLength(3);
  });
});
