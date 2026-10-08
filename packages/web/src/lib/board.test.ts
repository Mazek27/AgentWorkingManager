import { describe, expect, it } from 'vitest';
import { BOARD_STATUSES } from './format';
import { COLUMN_TONES, boardMove, columnOf, groupByStatus, keyboardMove, placeIn } from './board';

const tasks = [
  { id: 'd1', status: 'done' as const },
  { id: 't1', status: 'todo' as const },
  { id: 'p1', status: 'in_progress' as const },
  { id: 't2', status: 'todo' as const },
  { id: 'b1', status: 'blocked' as const },
];

describe('groupByStatus', () => {
  it('has one column per board status in board order, each in the input (server) order', () => {
    const cols = groupByStatus(tasks);
    expect(Object.keys(cols)).toEqual([...BOARD_STATUSES]);
    expect(cols).toEqual({ todo: ['t1', 't2'], in_progress: ['p1'], blocked: ['b1'], done: ['d1'] });
  });

  it('keeps every column (empty) without tasks', () => {
    expect(groupByStatus([])).toEqual({ todo: [], in_progress: [], blocked: [], done: [] });
  });

  it('is the column lookup of columnOf', () => {
    const cols = groupByStatus(tasks);
    expect(columnOf(cols, 'b1')).toBe('blocked');
    expect(columnOf(cols, 'nope')).toBeNull();
  });
});

describe('COLUMN_TONES', () => {
  it('maps every board status to its header square tone', () => {
    expect(BOARD_STATUSES.map((s) => COLUMN_TONES[s])).toEqual(['todo', 'accent', 'amber', 'green']);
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
    expect(keyboardMove(cols, 'p1', 'ArrowRight')).toEqual({ status: 'blocked', beforeId: null });
    expect(keyboardMove(cols, 'p1', 'ArrowLeft')).toEqual({ status: 'todo', beforeId: null });
    expect(keyboardMove(cols, 't1', 'ArrowLeft')).toBeNull();
    expect(keyboardMove(cols, 'd1', 'ArrowRight')).toBeNull();
  });

  it('Up / Down swap with the neighbour within the column, null at the ends', () => {
    expect(keyboardMove(cols, 't2', 'ArrowUp')).toEqual({ beforeId: 't1' });
    expect(keyboardMove(cols, 't1', 'ArrowDown')).toEqual({ beforeId: null });
    expect(keyboardMove(cols, 't1', 'ArrowUp')).toBeNull();
    expect(keyboardMove(cols, 't2', 'ArrowDown')).toBeNull();
  });
});
