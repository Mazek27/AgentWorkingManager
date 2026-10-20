import type { Status, TaskIndex, TaskPage, TaskWithCounts } from '@awm/shared';
import type { InfiniteData } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { taskFilterQueryString } from './taskFilters';
import {
  applyTaskMove,
  BOARD_COLUMN_PAGE,
  columnPageParams,
  findCachedTask,
  flattenTaskPages,
  LIST_PAGE,
  listPageParams,
  milestoneTaskPageParams,
  nextTaskPageParam,
  type TaskPageParams,
  taskPageQueryString,
  taskPagesTotal,
} from './taskPages';

const t = (id: string, status: Status = 'todo') =>
  ({ id, title: `Task ${id}`, status, createdAt: '2026-01-01T00:00:00.000Z' }) as TaskWithCounts;
const page = (ids: (string | TaskWithCounts)[], nextCursor: string | null, total: number): TaskPage => ({
  items: ids.map((x) => (typeof x === 'string' ? t(x) : x)),
  nextCursor,
  total,
});
const pages = (...ps: TaskPage[]): InfiniteData<TaskPage, unknown> => ({
  pages: ps,
  pageParams: ps.map((_, i) => (i === 0 ? null : `c${i}`)),
});
const ids = (data: unknown) => (data as InfiniteData<TaskPage>).pages.map((p) => p.items.map((x) => x.id));
const totals = (data: unknown) => (data as InfiniteData<TaskPage>).pages.map((p) => p.total);

describe('taskPageQueryString', () => {
  it('writes the filters, the derived toggles, limit and cursor', () => {
    const params: TaskPageParams = { status: ['todo', 'blocked'], q: 'x', orphaned: true, needsInput: true, limit: 20 };
    expect(taskPageQueryString(params, 'abc')).toBe(
      '?status=todo%2Cblocked&q=x&orphaned=true&needsInput=true&limit=20&cursor=abc',
    );
  });

  it('writes the priority filter and sort=priority (board order is the default, left out)', () => {
    expect(taskPageQueryString({ priority: ['p0', 'p1'], sort: 'priority', limit: 50 }, 'c')).toBe(
      '?priority=p0%2Cp1&sort=priority&limit=50&cursor=c',
    );
    expect(taskPageQueryString({ sort: 'position', limit: 50 })).toBe('?limit=50');
    expect(taskPageQueryString({ sort: 'field:f1', limit: 50 })).toBe('?sort=field%3Af1&limit=50');
    expect(taskPageQueryString({ due: 'overdue', today: '2026-10-13', sort: 'due', limit: 50 })).toBe(
      '?due=overdue&today=2026-10-13&sort=due&limit=50',
    );
  });

  it('starts without a cursor (first page) and leaves default toggles out', () => {
    expect(taskPageQueryString({ limit: 50 }, null)).toBe('?limit=50');
    expect(taskPageQueryString({ includeArchived: true, limit: 50 })).toBe('?includeArchived=true&limit=50');
  });
});

describe('list / column params', () => {
  it('pages the list by LIST_PAGE and each column by BOARD_COLUMN_PAGE with the column as status', () => {
    expect(listPageParams({ status: ['done'], agent: 'none' })).toEqual({
      status: ['done'],
      agent: 'none',
      limit: LIST_PAGE,
    });
    expect(columnPageParams({ q: 'x', orphaned: true }, 'blocked')).toEqual({
      q: 'x',
      orphaned: true,
      status: ['blocked'],
      limit: BOARD_COLUMN_PAGE,
    });
  });

  it('includes archived tasks in a milestone row (its "Tasks (N)" counts them)', () => {
    expect(taskPageQueryString(milestoneTaskPageParams('m1', 10), 'cur')).toBe(
      '?milestone=m1&includeArchived=true&limit=10&cursor=cur',
    );
  });

  it('keys every paged list under taskPagesOf(projectId) and the index under taskIndexOf(projectId)', () => {
    expect(keys.taskPages('p1', listPageParams({}, 'card')).slice(0, 2)).toEqual([...keys.taskPagesOf('p1')]);
    expect(keys.taskIndex('p1', false).slice(0, 2)).toEqual([...keys.taskIndexOf('p1')]);
  });
});

describe('nextTaskPageParam / flattenTaskPages / taskPagesTotal', () => {
  it('follows nextCursor and stops on the last page', () => {
    expect(nextTaskPageParam(page(['a'], 'cur', 3))).toBe('cur');
    expect(nextTaskPageParam(page(['a'], null, 1))).toBeUndefined();
  });

  it('flattens the pages in order and keeps a duplicated row at its first place', () => {
    const flat = flattenTaskPages([page(['a', 'b'], 'c1', 4), page(['b', 'c', 'd'], null, 4)]);
    expect(flat.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(flattenTaskPages(undefined)).toEqual([]);
  });

  it('reads the total of the first page (0 before any page)', () => {
    expect(taskPagesTotal([page(['a'], 'c1', 7), page(['b'], null, 7)])).toBe(7);
    expect(taskPagesTotal(undefined)).toBe(0);
  });
});

describe('applyTaskMove', () => {
  const listKey = keys.taskPages('p1', listPageParams({}, 'card'));
  const colKey = (s: Status) => keys.taskPages('p1', columnPageParams({}, s, 'card'));

  it('reorders a plain task list (useTasks) and applies the new status', () => {
    const next = applyTaskMove(
      keys.tasks('p1'),
      [t('a'), t('b'), t('c')],
      { id: 'c', beforeId: 'a', status: 'done' },
      undefined,
    );
    expect((next as TaskWithCounts[]).map((x) => [x.id, x.status])).toEqual([
      ['c', 'done'],
      ['a', 'todo'],
      ['b', 'todo'],
    ]);
  });

  it('reorders the loaded rows of a paged list across pages, keeping page sizes', () => {
    const data = pages(page(['a', 'b'], 'c1', 5), page(['c', 'd'], 'c2', 5));
    const next = applyTaskMove(listKey, data, { id: 'd', beforeId: 'a' }, undefined);
    expect(ids(next)).toEqual([
      ['d', 'a'],
      ['b', 'c'],
    ]);
    expect(totals(next)).toEqual([5, 5]);
  });

  it('drops a row moved to the end while the end is not loaded, appends it when it is', () => {
    const partial = pages(page(['a', 'b'], 'c1', 5));
    expect(ids(applyTaskMove(listKey, partial, { id: 'a', beforeId: null }, undefined))).toEqual([['b']]);
    const full = pages(page(['a', 'b'], 'c1', 3), page(['c'], null, 3));
    expect(ids(applyTaskMove(listKey, full, { id: 'a', beforeId: null }, undefined))).toEqual([['b', 'c'], ['a']]);
  });

  it('moves a card between status columns: out of the old one, into the new one before its neighbour', () => {
    const task = t('x', 'todo');
    const todo = pages(page([task, 'a'], null, 2));
    const doing = pages(page([t('p', 'in_progress'), t('q', 'in_progress')], 'c1', 9));
    const move = { id: 'x', status: 'in_progress' as const, beforeId: 'q' };
    const found = findCachedTask([todo, doing], 'x');
    expect(found).toBe(task);
    const nextTodo = applyTaskMove(colKey('todo'), todo, move, found);
    expect(ids(nextTodo)).toEqual([['a']]);
    expect(totals(nextTodo)).toEqual([1]);
    const nextDoing = applyTaskMove(colKey('in_progress'), doing, move, found);
    expect(ids(nextDoing)).toEqual([['p', 'x', 'q']]);
    expect(totals(nextDoing)).toEqual([10]);
    expect((nextDoing as InfiniteData<TaskPage>).pages[0]!.items[1]!.status).toBe('in_progress');
    // Unrelated column: untouched (same object).
    const blocked = pages(page([t('b', 'blocked')], null, 1));
    expect(applyTaskMove(colKey('blocked'), blocked, move, found)).toBe(blocked);
  });

  it('puts the view in the query string and in the key', () => {
    expect(taskPageQueryString(listPageParams({}, 'card'))).toContain('view=card');
    expect(taskPageQueryString(listPageParams({}))).not.toContain('view=');
    expect(taskFilterQueryString({ view: 'graph', milestone: 'm1' })).toContain('view=graph');
    expect(keys.taskPages('p1', listPageParams({}, 'card'))).not.toEqual(
      keys.taskPages('p1', listPageParams({}, 'graph')),
    );
  });

  it('never seeds a card list from a graph node, nor a graph list from a card', () => {
    const node = { id: 'x', title: 'Task x', status: 'todo' } as unknown as TaskWithCounts;
    expect(findCachedTask([pages(page([node], null, 1))], 'x')).toBeUndefined();
    const graphKey = keys.taskPages('p1', columnPageParams({}, 'in_progress', 'graph'));
    const doing = pages(page([t('p', 'in_progress')], null, 1));
    expect(applyTaskMove(graphKey, doing, { id: 'x', status: 'in_progress', beforeId: null }, t('x'))).toBe(doing);
  });

  it('counts a card dropped at the end of a partially loaded column without showing it there', () => {
    const doing = pages(page([t('p', 'in_progress')], 'c1', 4));
    const next = applyTaskMove(
      colKey('in_progress'),
      doing,
      { id: 'x', status: 'in_progress', beforeId: null },
      t('x'),
    );
    expect(ids(next)).toEqual([['p']]);
    expect(totals(next)).toEqual([5]);
  });

  it('never takes a task into a list with other filters (search, milestone, ...) it did not hold', () => {
    const searched = pages(page(['a'], null, 1));
    const key = keys.taskPages('p1', { q: 'zzz', limit: 50 });
    expect(applyTaskMove(key, searched, { id: 'x', beforeId: 'a' }, t('x'))).toBe(searched);
    const prio = keys.taskPages('p1', { priority: ['p0'], limit: 50 });
    expect(applyTaskMove(prio, searched, { id: 'x', beforeId: 'a' }, t('x'))).toBe(searched);
    for (const label of ['none', ['l1']] as const) {
      const labelled = keys.taskPages('p1', { label: label === 'none' ? label : [...label], limit: 50 });
      expect(applyTaskMove(labelled, searched, { id: 'x', beforeId: 'a' }, t('x'))).toBe(searched);
    }
    // A priority-sorted list does not follow the board order either.
    const sorted = keys.taskPages('p1', { sort: 'priority', limit: 50 });
    expect(applyTaskMove(sorted, searched, { id: 'x', beforeId: 'a' }, t('x'))).toBe(searched);
    const fieldSorted = keys.taskPages('p1', { sort: 'field:f1', limit: 50 });
    expect(applyTaskMove(fieldSorted, searched, { id: 'x', beforeId: 'a' }, t('x'))).toBe(searched);
    const milestoneTasks = pages(page(['a', 'x'], null, 2));
    const msKey = keys.milestoneTasks('p1', 'm1');
    expect(ids(applyTaskMove(msKey, milestoneTasks, { id: 'x', beforeId: 'a' }, undefined))).toEqual([['x', 'a']]);
  });

  it('updates status and counts in the task index', () => {
    const index: TaskIndex = {
      tasks: [
        {
          id: 'x',
          title: 'X',
          status: 'todo',
          archivedAt: null,
          priority: 'p2',
          assignedAgentId: null,
          parentId: null,
          milestoneId: null,
          labelIds: [],
        },
      ],
      counts: {
        all: 1,
        todo: 1,
        in_progress: 0,
        in_review: 0,
        blocked: 0,
        done: 0,
        orphaned: 0,
        needsInput: 0,
        archived: 0,
      },
    };
    const next = applyTaskMove(
      keys.taskIndex('p1', false),
      index,
      { id: 'x', status: 'done', beforeId: null },
      undefined,
    ) as TaskIndex;
    expect(next.tasks[0]!.status).toBe('done');
    expect(next.counts).toMatchObject({ todo: 0, done: 1, all: 1 });
    expect(applyTaskMove(keys.taskIndex('p1', false), index, { id: 'x', beforeId: null }, undefined)).toBe(index);
  });

  it('leaves unknown shapes alone', () => {
    const other = { something: 1 };
    expect(applyTaskMove([...keys.tasks('p1'), 'x'], other, { id: 'x', beforeId: null }, undefined)).toBe(other);
    expect(applyTaskMove(keys.tasks('p1'), undefined, { id: 'x', beforeId: null }, undefined)).toBeUndefined();
  });
});
