import { describe, expect, it } from 'vitest';
import type { TaskIndex } from '@awm/shared';
import { NO_COUNTS, archivableCount, moreFiltersCount, navColumns, reorderHint, taskIndexOf } from './projectTasks';
import { EMPTY_FILTERS, type UiFilters } from './taskFilters';

const t = (id: string, status: 'todo' | 'in_progress' | 'blocked' | 'done', extra: Partial<{ orphaned: boolean; openQuestions: number; archivedAt: string | null }> = {}) => ({
  id,
  title: `Task ${id}`,
  status,
  orphaned: false,
  openQuestions: 0,
  archivedAt: null,
  ...extra,
});

describe('archivableCount', () => {
  it('is the done tasks not archived yet, never negative', () => {
    expect(archivableCount({ done: 5, archived: 2 })).toBe(3);
    expect(archivableCount(NO_COUNTS)).toBe(0);
    expect(archivableCount({ done: 0, archived: 2 })).toBe(0);
  });
});

describe('taskIndexOf', () => {
  it('maps ids to task refs (title + status)', () => {
    const index = taskIndexOf([t('a', 'todo'), t('b', 'done')]);
    expect(index.get('b')).toEqual({ id: 'b', title: 'Task b', status: 'done' });
    expect(index.has('zzz')).toBe(false);
  });

  it('takes the task index entries of GET /tasks/index', () => {
    const entries: TaskIndex['tasks'] = [
      { id: 'x', title: 'X', status: 'blocked', archivedAt: null, priority: 'p2', assignedAgentId: null },
    ];
    const index = taskIndexOf(entries);
    expect(index.get('x')).toEqual({ id: 'x', title: 'X', status: 'blocked' });
  });
});

describe('navColumns', () => {
  const visible = [t('d1', 'done'), t('t1', 'todo'), t('p1', 'in_progress'), t('t2', 'todo')];

  it('is one column (visible order) for the list', () => {
    expect(navColumns('list', visible, false)).toEqual([['d1', 't1', 'p1', 't2']]);
  });

  it('is one column per board status, in board order, for the board', () => {
    expect(navColumns('board', visible, false)).toEqual([['t1', 't2'], ['p1'], [], [], ['d1']]);
  });

  it('selects nothing while the trash is open', () => {
    expect(navColumns('board', visible, true)).toEqual([[]]);
    expect(navColumns('list', visible, true)).toEqual([[]]);
  });
});

describe('moreFiltersCount', () => {
  it('counts the filters behind the board disclosure (the date range as one), plus the trash view', () => {
    expect(moreFiltersCount(EMPTY_FILTERS)).toBe(0);
    const searchOnly: UiFilters = { ...EMPTY_FILTERS, q: 'search', agent: 'a1' };
    expect(moreFiltersCount(searchOnly)).toBe(0);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, from: '2026-10-01', to: '2026-10-08' })).toBe(1);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, role: 'reviewer' })).toBe(1);
    expect(
      moreFiltersCount({ ...EMPTY_FILTERS, milestone: 'm1', orphaned: true, needsInput: true, archived: true }, true),
    ).toBe(5);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, priority: ['p0', 'p1'] })).toBe(1);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, label: ['l1', 'l2'] })).toBe(1);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, label: 'none', priority: ['p0'] })).toBe(2);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, label: [] })).toBe(0);
  });
});

describe('reorderHint', () => {
  it('names what to undo to get the full list in board order back', () => {
    expect(reorderHint(EMPTY_FILTERS, true)).toBe('Clear the filters to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, archived: true }, true)).toBe('Clear the filters and hide archived tasks to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, archived: true }, false)).toBe('Hide archived tasks to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'priority' }, false)).toBe('Sort by board order to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'priority' }, true)).toBe('Clear the filters and sort by board order to reorder');
  });
});
