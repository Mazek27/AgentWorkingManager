import { describe, expect, it } from 'vitest';
import { localToday } from './dueDate';
import {
  applyFilterPatch,
  clearFiltersPatch,
  EMPTY_FILTERS,
  effectiveGroup,
  effectiveSort,
  hasActiveFilters,
  parseFilters,
  taskFilterQueryString,
  toApiQuery,
  toPageFilter,
  toSearchParams,
} from './taskFilters';

describe('taskFilters: sprint', () => {
  it('round-trips the sprint id / active / none through the URL and the API query', () => {
    for (const sprint of ['s1', 'active', 'none']) {
      const f = parseFilters(new URLSearchParams(`sprint=${sprint}&status=todo`));
      expect(f).toEqual({ ...EMPTY_FILTERS, sprint, status: 'todo' });
      expect(toSearchParams({ ...EMPTY_FILTERS, sprint }).toString()).toBe(`sprint=${sprint}`);
      expect(toApiQuery({ ...EMPTY_FILTERS, sprint })).toEqual({ sprint });
      expect(taskFilterQueryString({ sprint })).toBe(`?sprint=${sprint}`);
    }
    expect(hasActiveFilters({ ...EMPTY_FILTERS, sprint: 'active' })).toBe(true);
    expect(toSearchParams(EMPTY_FILTERS).has('sprint')).toBe(false);
  });
});

describe('taskFilters: app type', () => {
  it('round-trips the URL and is sent to the API', () => {
    const f = parseFilters(new URLSearchParams('appType=a1,a2'));
    expect(f.appType).toEqual(['a1', 'a2']);
    expect(toSearchParams(f).get('appType')).toBe('a1,a2');
    expect(toApiQuery(f)).toEqual({ appType: ['a1', 'a2'] });
    expect(parseFilters(new URLSearchParams('appType=none')).appType).toBe('none');
    expect(toApiQuery(parseFilters(new URLSearchParams()))).toBeUndefined();
  });
});

describe('taskFilters: milestone', () => {
  it('round-trips the milestone id / none through the URL and the API query', () => {
    const f = parseFilters(new URLSearchParams('milestone=m1&status=todo'));
    expect(f).toEqual({ ...EMPTY_FILTERS, milestone: 'm1', status: 'todo' });
    expect(hasActiveFilters({ ...EMPTY_FILTERS, milestone: 'none' })).toBe(true);
    expect(toSearchParams({ ...EMPTY_FILTERS, milestone: 'none' }).toString()).toBe('milestone=none');
    expect(toSearchParams(EMPTY_FILTERS).toString()).toBe('');
    expect(toApiQuery({ ...EMPTY_FILTERS, milestone: 'm1' })).toEqual({ milestone: 'm1' });
    expect(toApiQuery(EMPTY_FILTERS)).toBeUndefined();
    expect(taskFilterQueryString({ milestone: 'none', status: ['todo'] })).toBe('?status=todo&milestone=none');
  });
});

describe('taskFilters: paged list', () => {
  it('sends orphaned / needs input to the server with the other filters', () => {
    const f = parseFilters(new URLSearchParams('orphaned=1&needsInput=1&agent=none&archived=1'));
    expect(toPageFilter(f)).toEqual({ agent: 'none', includeArchived: true, orphaned: true, needsInput: true });
    expect(toPageFilter(EMPTY_FILTERS)).toEqual({});
    expect(toPageFilter({ ...EMPTY_FILTERS, status: 'blocked' })).toEqual({ status: ['blocked'] });
  });

  it('writes every list filter as a query param (deleted too)', () => {
    expect(taskFilterQueryString(undefined)).toBe('');
    expect(taskFilterQueryString({ includeArchived: true, deleted: true, q: 'a b' })).toBe(
      '?q=a+b&includeArchived=true&deleted=true',
    );
  });
});

describe('taskFilters: group', () => {
  it('group is a URL view option, never sent to the API and not an active filter', () => {
    expect(parseFilters(new URLSearchParams('')).group).toBe('none');
    expect(parseFilters(new URLSearchParams('group=bogus')).group).toBe('none');
    const f = parseFilters(new URLSearchParams('group=priority&status=todo'));
    expect(f.group).toBe('priority');
    expect(toSearchParams({ ...EMPTY_FILTERS, group: 'label' }).toString()).toBe('group=label');
    expect(toSearchParams(EMPTY_FILTERS, new URLSearchParams('group=agent&tab=x')).toString()).toBe('tab=x');
    expect(hasActiveFilters({ ...EMPTY_FILTERS, group: 'agent' })).toBe(false);
    expect(toApiQuery({ ...EMPTY_FILTERS, group: 'agent' })).toBeUndefined();
    expect(toPageFilter(f)).toEqual({ status: ['todo'] });
    expect(clearFiltersPatch()).not.toHaveProperty('group');
    expect(applyFilterPatch(new URLSearchParams('group=agent&q=x'), clearFiltersPatch()).toString()).toBe(
      'group=agent',
    );
  });

  it('group=sprint parses, round-trips and is kept by effectiveGroup', () => {
    const f = parseFilters(new URLSearchParams('group=sprint&sprint=active'));
    expect(f.group).toBe('sprint');
    expect(toSearchParams(f).get('group')).toBe('sprint');
    expect(effectiveGroup('sprint', [])).toBe('sprint');
    expect(hasActiveFilters({ ...EMPTY_FILTERS, group: 'sprint' })).toBe(false);
  });
});

describe('taskFilters: priority and sort', () => {
  it('round-trips the priority list (OR) through the URL and the API query; unknown values are ignored', () => {
    const f = parseFilters(new URLSearchParams('priority=p0,p9,p1,p0'));
    expect(f).toEqual({ ...EMPTY_FILTERS, priority: ['p0', 'p1'] });
    expect(parseFilters(new URLSearchParams('priority=')).priority).toEqual([]);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, priority: ['p3'] })).toBe(true);
    expect(toSearchParams(f).toString()).toBe('priority=p0%2Cp1');
    expect(toApiQuery(f)).toEqual({ priority: ['p0', 'p1'] });
    expect(taskFilterQueryString({ priority: ['p0', 'p1'], status: ['todo'] })).toBe('?status=todo&priority=p0%2Cp1');
  });

  it('sort=priority is a view option: kept in the URL and sent to the paged list, but not an active filter', () => {
    const f = parseFilters(new URLSearchParams('sort=priority&status=todo'));
    expect(f).toEqual({ ...EMPTY_FILTERS, status: 'todo', sort: 'priority' });
    expect(parseFilters(new URLSearchParams('sort=title')).sort).toBe('position');
    expect(hasActiveFilters({ ...EMPTY_FILTERS, sort: 'priority' })).toBe(false);
    expect(toSearchParams({ ...EMPTY_FILTERS, sort: 'priority' }).toString()).toBe('sort=priority');
    expect(toSearchParams(EMPTY_FILTERS, new URLSearchParams('sort=priority&tab=x')).toString()).toBe('tab=x');
    expect(toApiQuery({ ...EMPTY_FILTERS, sort: 'priority' })).toBeUndefined();
    expect(toPageFilter(f)).toEqual({ status: ['todo'], sort: 'priority' });
    expect(toPageFilter({ ...EMPTY_FILTERS, priority: ['p1'] })).toEqual({ priority: ['p1'] });
  });
});

describe('taskFilters: due date', () => {
  it('round-trips due through the URL; the API query carries it with the local today; unknown values are ignored', () => {
    const f = parseFilters(new URLSearchParams('due=overdue'));
    expect(f).toEqual({ ...EMPTY_FILTERS, due: 'overdue' });
    expect(parseFilters(new URLSearchParams('due=later')).due).toBe('');
    expect(parseFilters(new URLSearchParams('due=any')).due).toBe('');
    expect(hasActiveFilters(f)).toBe(true);
    expect(toSearchParams(f).toString()).toBe('due=overdue');
    expect(toApiQuery(f)).toEqual({ due: 'overdue', today: localToday() });
    expect(taskFilterQueryString(toApiQuery({ ...EMPTY_FILTERS, due: 'none' }))).toBe(
      `?due=none&today=${localToday()}`,
    );
    expect(applyFilterPatch(new URLSearchParams('due=soon&sort=due'), clearFiltersPatch()).toString()).toBe('sort=due');
  });

  it('sort=due is a view option like sort=priority, sent to the paged list', () => {
    const f = parseFilters(new URLSearchParams('sort=due'));
    expect(f.sort).toBe('due');
    expect(hasActiveFilters(f)).toBe(false);
    expect(toSearchParams(f).toString()).toBe('sort=due');
    expect(toPageFilter(f)).toEqual({ sort: 'due' });
    expect(toPageFilter({ ...EMPTY_FILTERS, due: 'soon', sort: 'due' })).toEqual({
      due: 'soon',
      today: localToday(),
      sort: 'due',
    });
  });
});

describe('taskFilters: labels', () => {
  it('round-trips label ids (any of) and none through the URL and the API query, next to priority', () => {
    const f = parseFilters(new URLSearchParams('label=l1,l2,l1&priority=p0'));
    expect(f).toEqual({ ...EMPTY_FILTERS, label: ['l1', 'l2'], priority: ['p0'] });
    expect(hasActiveFilters({ ...EMPTY_FILTERS, label: ['l1'] })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, label: 'none' })).toBe(true);
    expect(toSearchParams(f).toString()).toBe('priority=p0&label=l1%2Cl2');
    expect(toApiQuery(f)).toEqual({ priority: ['p0'], label: ['l1', 'l2'] });
    expect(toPageFilter({ ...EMPTY_FILTERS, label: 'none', sort: 'priority' })).toEqual({
      label: 'none',
      sort: 'priority',
    });
    expect(taskFilterQueryString({ label: ['l1', 'l2'], priority: ['p1'] })).toBe('?priority=p1&label=l1%2Cl2');
    expect(taskFilterQueryString({ label: 'none' })).toBe('?label=none');
  });

  it('parses none alone, drops none mixed with ids and ignores an empty value', () => {
    expect(parseFilters(new URLSearchParams('label=none')).label).toBe('none');
    expect(parseFilters(new URLSearchParams('label=none,l1')).label).toEqual(['l1']);
    expect(parseFilters(new URLSearchParams('label=')).label).toEqual([]);
    expect(toSearchParams({ ...EMPTY_FILTERS, label: 'none' }).toString()).toBe('label=none');
    expect(toApiQuery({ ...EMPTY_FILTERS, label: [] })).toBeUndefined();
  });
});

describe('taskFilters: role', () => {
  it('round-trips the assignee role through the URL and the API query; unknown values are ignored', () => {
    const f = parseFilters(new URLSearchParams('role=reviewer&priority=p1'));
    expect(f).toEqual({ ...EMPTY_FILTERS, role: 'reviewer', priority: ['p1'] });
    expect(hasActiveFilters({ ...EMPTY_FILTERS, role: 'planner' })).toBe(true);
    expect(toSearchParams(f).toString()).toBe('priority=p1&role=reviewer');
    expect(toApiQuery(f)).toEqual({ priority: ['p1'], role: 'reviewer' });
    expect(taskFilterQueryString({ role: 'implementer' })).toBe('?role=implementer');
    expect(parseFilters(new URLSearchParams('role=boss')).role).toBe('');
    expect(clearFiltersPatch().role).toBe('');
  });
});

describe('taskFilters: Clear filters', () => {
  it('resets every narrowing filter but keeps the view options (archived, sort) and other params of the URL', () => {
    expect(applyFilterPatch(new URLSearchParams('label=l1&sort=priority'), clearFiltersPatch()).toString()).toBe(
      'sort=priority',
    );
    const prev = new URLSearchParams('sort=priority&archived=1&priority=p0&q=x&milestone=m1&trash=1');
    expect(applyFilterPatch(prev, clearFiltersPatch()).toString()).toBe('trash=1&archived=1&sort=priority');
  });

  it('keeps sort=priority when cleared from the board, whose effective filters force sort: position', () => {
    // The board's filter bar (BoardFilters -> TaskFilterBar) sends this patch while its own filters say `position`.
    const prev = new URLSearchParams('sort=priority&agent=a1');
    const next = applyFilterPatch(prev, clearFiltersPatch());
    expect(next.get('sort')).toBe('priority');
    expect(next.get('agent')).toBeNull();
    expect(clearFiltersPatch()).not.toHaveProperty('sort');
    expect(clearFiltersPatch()).not.toHaveProperty('archived');
  });
});

describe('taskFilters: custom fields', () => {
  const url = 'fields=f1:o1,o2;f2:true;f3:1..5;f4:none';
  it('round-trips the fields param through the URL, the API query and the list query string', () => {
    const f = parseFilters(new URLSearchParams(url));
    expect(f.fields).toEqual([
      { fieldId: 'f1', op: 'in', values: ['o1', 'o2'] },
      { fieldId: 'f2', op: 'bool', bool: true },
      { fieldId: 'f3', op: 'range', min: '1', max: '5' },
      { fieldId: 'f4', op: 'none' },
    ]);
    expect(toSearchParams(f).get('fields')).toBe('f1:o1,o2;f2:true;f3:1..5;f4:none');
    expect(toApiQuery(f)).toEqual({ fields: f.fields });
    expect(toPageFilter(f).fields).toEqual(f.fields);
    expect(taskFilterQueryString(toApiQuery(f))).toBe(
      `?fields=${encodeURIComponent('f1:o1,o2;f2:true;f3:1..5;f4:none')}`,
    );
    expect(hasActiveFilters(f)).toBe(true);
  });

  it('ignores an invalid fields param and keeps other params', () => {
    expect(parseFilters(new URLSearchParams('fields=garbage&status=todo'))).toEqual({
      ...EMPTY_FILTERS,
      status: 'todo',
    });
    expect(parseFilters(new URLSearchParams('fields=a:1;b:1;c:1;d:1;e:1;f:1')).fields).toEqual([]);
    expect(toSearchParams(EMPTY_FILTERS).has('fields')).toBe(false);
  });

  it('Clear filters drops the clauses', () => {
    const next = applyFilterPatch(new URLSearchParams(`${url}&archived=1`), clearFiltersPatch());
    expect(next.toString()).toBe('archived=1');
  });
});

describe('taskFilters: epics', () => {
  it('round-trips parent (id / none) and epic=1 through the URL, the API query and the query string', () => {
    const f = parseFilters(new URLSearchParams('parent=e1&epic=1'));
    expect(f).toEqual({ ...EMPTY_FILTERS, parent: 'e1', epic: true });
    expect(toSearchParams(f).toString()).toBe('parent=e1&epic=1');
    expect(hasActiveFilters({ ...EMPTY_FILTERS, parent: 'none' })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, epic: true })).toBe(true);
    expect(toApiQuery(f)).toEqual({ parent: 'e1', epic: true });
    expect(toPageFilter({ ...EMPTY_FILTERS, parent: 'none' })).toEqual({ parent: 'none' });
    expect(taskFilterQueryString({ parent: 'none', epic: true })).toBe('?parent=none&epic=true');
    expect(parseFilters(new URLSearchParams('epic=true')).epic).toBe(false);
  });

  it('Clear filters resets the epic filters', () => {
    const next = applyFilterPatch(new URLSearchParams('parent=e1&epic=1&archived=1'), clearFiltersPatch());
    expect(next.toString()).toBe('archived=1');
  });
});

describe('taskFilters: sort by a custom field', () => {
  it('sort=field:<id> is a view option: parsed, kept in the URL and sent to the paged list; a malformed one is board order', () => {
    const f = parseFilters(new URLSearchParams('sort=field:abc_-1'));
    expect(f.sort).toBe('field:abc_-1');
    expect(hasActiveFilters(f)).toBe(false);
    expect(toSearchParams(f).toString()).toBe('sort=field%3Aabc_-1');
    expect(toPageFilter(f)).toEqual({ sort: 'field:abc_-1' });
    expect(parseFilters(new URLSearchParams('sort=field:')).sort).toBe('position');
    expect(parseFilters(new URLSearchParams('sort=field:a b')).sort).toBe('position');
    expect(applyFilterPatch(new URLSearchParams('due=soon&sort=field:x'), clearFiltersPatch()).get('sort')).toBe(
      'field:x',
    );
  });

  it('effectiveSort ignores a field sort whose field is unknown, archived or multi_choice', () => {
    const def = (id: string, type: string, archivedAt: string | null = null) => ({ id, type, archivedAt }) as never;
    const fields = [def('a', 'number'), def('b', 'multi_choice'), def('c', 'text', '2026-01-01T00:00:00.000Z')];
    expect(effectiveSort('field:a', fields)).toBe('field:a');
    expect(effectiveSort('field:b', fields)).toBe('position');
    expect(effectiveSort('field:c', fields)).toBe('position');
    expect(effectiveSort('field:zzz', fields)).toBe('position');
    expect(effectiveSort('field:a', undefined)).toBe('field:a');
    expect(effectiveSort('priority', fields)).toBe('priority');
  });

  it('group=field:<id> parses and round-trips; effectiveGroup keeps only live choice / boolean fields', () => {
    const f = parseFilters(new URLSearchParams('group=field:abc_-1'));
    expect(f.group).toBe('field:abc_-1');
    expect(toSearchParams(f).toString()).toBe('group=field%3Aabc_-1');
    expect(parseFilters(toSearchParams(f)).group).toBe('field:abc_-1');
    expect(hasActiveFilters(f)).toBe(false);
    expect(parseFilters(new URLSearchParams('group=field:')).group).toBe('none');
    const def = (id: string, type: string, archivedAt: string | null = null) => ({ id, type, archivedAt }) as never;
    const fields = [
      def('c', 'choice'),
      def('b', 'boolean'),
      def('t', 'text'),
      def('m', 'multi_choice'),
      def('x', 'choice', '2026-01-01T00:00:00.000Z'),
    ];
    expect(effectiveGroup('field:c', fields)).toBe('field:c');
    expect(effectiveGroup('field:b', fields)).toBe('field:b');
    for (const g of ['field:t', 'field:m', 'field:x', 'field:zzz'] as const)
      expect(effectiveGroup(g, fields)).toBe('none');
    expect(effectiveGroup('field:zzz', undefined)).toBe('field:zzz');
    expect(effectiveGroup('label', fields)).toBe('label');
  });
});
