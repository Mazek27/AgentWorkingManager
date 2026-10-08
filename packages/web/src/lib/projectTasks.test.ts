import { describe, expect, it } from 'vitest';
import { archivableCount, countTasks, moreFiltersCount, navColumns, taskIndexOf } from './projectTasks';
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

describe('countTasks / archivableCount', () => {
  it('counts the project totals per status plus orphaned, needs input and archived', () => {
    const counts = countTasks([
      t('a', 'todo'),
      t('b', 'in_progress', { orphaned: true }),
      t('c', 'blocked', { openQuestions: 2 }),
      t('d', 'done', { archivedAt: '2026-10-01T00:00:00.000Z' }),
      t('e', 'done'),
    ]);
    expect(counts).toEqual({ all: 5, todo: 1, in_progress: 1, blocked: 1, done: 2, orphaned: 1, needsInput: 1, archived: 1 });
    expect(archivableCount(counts)).toBe(1);
  });

  it('is all zeros without tasks and never negative', () => {
    const counts = countTasks([]);
    expect(counts.all).toBe(0);
    expect(archivableCount(counts)).toBe(0);
    expect(archivableCount({ done: 0, archived: 2 })).toBe(0);
  });
});

describe('taskIndexOf', () => {
  it('maps ids to task refs (title + status)', () => {
    const index = taskIndexOf([t('a', 'todo'), t('b', 'done')]);
    expect(index.get('b')).toEqual({ id: 'b', title: 'Task b', status: 'done' });
    expect(index.has('zzz')).toBe(false);
  });
});

describe('navColumns', () => {
  const visible = [t('d1', 'done'), t('t1', 'todo'), t('p1', 'in_progress'), t('t2', 'todo')];

  it('is one column (visible order) for the list', () => {
    expect(navColumns('list', visible, false)).toEqual([['d1', 't1', 'p1', 't2']]);
  });

  it('is one column per board status, in board order, for the board', () => {
    expect(navColumns('board', visible, false)).toEqual([['t1', 't2'], ['p1'], [], ['d1']]);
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
    expect(
      moreFiltersCount({ ...EMPTY_FILTERS, milestone: 'm1', orphaned: true, needsInput: true, archived: true }, true),
    ).toBe(5);
  });
});
