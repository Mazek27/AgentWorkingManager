import { describe, expect, it } from 'vitest';
import {
  type BoardColumns,
  boardMove,
  columnOf,
  groupByStatus,
  keyboardMove,
  parseColumnParam,
  pickMobileColumn,
  placeIn,
  safeDrop,
} from './board';
import { boardStatuses, STATUS_ORDER } from './status';

const tasks = [
  { id: 'd1', status: 'done' as const },
  { id: 't1', status: 'todo' as const },
  { id: 'p1', status: 'in_progress' as const },
  { id: 't2', status: 'todo' as const },
  { id: 'b1', status: 'blocked' as const },
];

describe('pickMobileColumn / parseColumnParam', () => {
  const st = boardStatuses(false);
  it('parses only statuses', () => {
    expect(parseColumnParam('blocked')).toBe('blocked');
    expect(parseColumnParam('x')).toBeNull();
    expect(parseColumnParam(null)).toBeNull();
  });
  it('uses the param when it is a visible column', () => {
    expect(pickMobileColumn(st, [], 'done', { todo: 3 })).toBe('done');
    expect(pickMobileColumn(st, [], 'blocked', {})).toBe('blocked');
  });
  it('never picks a hidden column (it is not rendered)', () => {
    expect(pickMobileColumn(st, ['done'], 'done', { todo: 3 })).toBe('todo');
  });
  it('ignores a param outside the statuses', () => {
    expect(pickMobileColumn(st, [], 'in_review', { in_progress: 2 })).toBe('in_progress');
    expect(pickMobileColumn(st, [], 'bogus', { blocked: 1 })).toBe('blocked');
  });
  it('picks the first visible non-empty column, else the first visible one, else todo', () => {
    expect(pickMobileColumn(st, ['todo'], null, { todo: 5, blocked: 1, done: 9 })).toBe('blocked');
    expect(pickMobileColumn(st, [], null, { todo: 0, in_progress: 0 })).toBe('todo');
    expect(pickMobileColumn(st, ['todo'], null, {})).toBe('in_progress');
    expect(pickMobileColumn(st, ['todo', 'in_progress', 'blocked', 'done'], null, { todo: 1 })).toBe('todo');
  });
});

describe('groupByStatus', () => {
  it('has one column per board status in board order, each in the input (server) order', () => {
    const cols = groupByStatus(tasks);
    expect(Object.keys(cols)).toEqual([...STATUS_ORDER]);
    expect(cols).toEqual({ todo: ['t1', 't2'], in_progress: ['p1'], blocked: ['b1'], in_review: [], done: ['d1'] });
  });

  it('keeps every column (empty) without tasks', () => {
    expect(groupByStatus([])).toEqual({ todo: [], in_progress: [], blocked: [], in_review: [], done: [] });
  });

  it('is the column lookup of columnOf', () => {
    const cols = groupByStatus(tasks);
    expect(columnOf(cols, 'b1')).toBe('blocked');
    expect(columnOf(cols, 'nope')).toBeNull();
  });
});

describe('placeIn / boardMove', () => {
  const cols = groupByStatus(tasks);

  it('moves a card into another column at the index (clamped) and reports the move-before form', () => {
    const next = placeIn(cols, 't2', 'in_progress', 0);
    expect(next.todo).toEqual(['t1']);
    expect(next.in_progress).toEqual(['t2', 'p1']);
    expect(boardMove(cols, next, 't2')).toEqual({ status: 'in_progress', beforeId: 'p1' });
    expect(placeIn(cols, 't2', 'done', 99).done).toEqual(['d1', 't2']);
  });

  it('is null when the card ends where it started', () => {
    expect(boardMove(cols, cols, 't1')).toBeNull();
    expect(boardMove(cols, placeIn(cols, 't1', 'todo', 1), 't1')).toEqual({ beforeId: null });
  });
});

describe('keyboardMove', () => {
  const cols = groupByStatus(tasks);

  it('Left / Right go to the end of the adjacent column, null at the board edge', () => {
    expect(keyboardMove(cols, 'p1', 'ArrowRight')).toEqual({ id: 'p1', status: 'blocked', beforeId: null });
    expect(keyboardMove(cols, 'p1', 'ArrowLeft')).toEqual({ id: 'p1', status: 'todo', beforeId: null });
    expect(keyboardMove(cols, 't1', 'ArrowLeft')).toBeNull();
    expect(keyboardMove(cols, 'd1', 'ArrowRight')).toBeNull();
  });

  it('Left / Right skip a hidden In review column (order = the visible columns)', () => {
    const withReview = groupByStatus([...tasks, { id: 'r1', status: 'in_review' as const }]);
    expect(keyboardMove(withReview, 'b1', 'ArrowRight')).toEqual({ id: 'b1', status: 'in_review', beforeId: null });
    expect(keyboardMove(withReview, 'r1', 'ArrowRight')).toEqual({ id: 'r1', status: 'done', beforeId: null });
    expect(keyboardMove(cols, 'b1', 'ArrowRight', undefined, boardStatuses(false))).toEqual({
      id: 'b1',
      status: 'done',
      beforeId: null,
    });
    expect(keyboardMove(cols, 'd1', 'ArrowLeft', undefined, boardStatuses(false))).toEqual({
      id: 'd1',
      status: 'blocked',
      beforeId: null,
    });
  });

  it('Up / Down swap with the neighbour within the column, null at the ends', () => {
    expect(keyboardMove(cols, 't2', 'ArrowUp')).toEqual({ id: 't2', beforeId: 't1' });
    expect(keyboardMove(cols, 't1', 'ArrowDown')).toEqual({ id: 't1', beforeId: null });
    expect(keyboardMove(cols, 't1', 'ArrowUp')).toBeNull();
    expect(keyboardMove(cols, 't2', 'ArrowDown')).toBeNull();
  });

  describe('in a partly loaded column', () => {
    const big: BoardColumns = {
      todo: ['a', 'b', 'c'],
      in_progress: ['p1', 'p2'],
      in_review: [],
      blocked: [],
      done: [],
    };
    const partial = (s: string) => s === 'todo' || s === 'in_progress';

    it('never sends beforeId null (the real end) for one place down', () => {
      expect(keyboardMove(big, 'a', 'ArrowDown', partial)).toEqual({ id: 'a', beforeId: 'c' });
      // Right before the last loaded card: the neighbour moves up instead.
      expect(keyboardMove(big, 'b', 'ArrowDown', partial)).toEqual({ id: 'c', beforeId: 'b' });
    });

    it('asks to load more for Down on the last loaded card', () => {
      expect(keyboardMove(big, 'c', 'ArrowDown', partial)).toBe('load-more');
      expect(keyboardMove(big, 'c', 'ArrowUp', partial)).toEqual({ id: 'c', beforeId: 'b' });
    });

    it('moves Left / Right to the top of a partly loaded column (its end when fully loaded or empty)', () => {
      expect(keyboardMove(big, 'a', 'ArrowRight', partial)).toEqual({ id: 'a', status: 'in_progress', beforeId: 'p1' });
      expect(keyboardMove(big, 'p1', 'ArrowRight', partial)).toEqual({ id: 'p1', status: 'blocked', beforeId: null });
    });
  });
});

describe('safeDrop', () => {
  const origin: BoardColumns = { todo: ['a', 'b', 'c'], in_progress: ['p1'], in_review: [], blocked: [], done: [] };
  const partial = (s: string) => s === 'todo' || s === 'in_progress';

  it('keeps drops that name a loaded neighbour, and any drop into a fully loaded column', () => {
    expect(safeDrop(origin, 'a', { beforeId: 'c' }, partial)).toEqual({ id: 'a', beforeId: 'c' });
    expect(safeDrop(origin, 'a', { status: 'blocked', beforeId: null }, partial)).toEqual({
      id: 'a',
      status: 'blocked',
      beforeId: null,
    });
    expect(safeDrop(origin, 'a', { beforeId: null })).toEqual({ id: 'a', beforeId: null });
  });

  it('turns a drop after the last loaded card into the neighbour moving up, or load-more', () => {
    expect(safeDrop(origin, 'b', { beforeId: null }, partial)).toEqual({ id: 'c', beforeId: 'b' });
    expect(safeDrop(origin, 'a', { beforeId: null }, partial)).toBe('load-more');
    expect(safeDrop(origin, 'a', { status: 'in_progress', beforeId: null }, partial)).toBe('load-more');
  });
});
