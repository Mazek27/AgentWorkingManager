import { describe, expect, it } from 'vitest';
import {
  boardGroupKey,
  boardGroupRestoreHref,
  type GroupStorage,
  readBoardGroup,
  writeBoardGroup,
} from './boardGroupPref';

const fake = (initial: Record<string, string> = {}): GroupStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};
const throwing: GroupStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('board group preference', () => {
  it('reads null when nothing is stored', () => {
    expect(readBoardGroup('p1', fake())).toBeNull();
  });

  it('round-trips per project, none stored explicitly', () => {
    const s = fake();
    expect(writeBoardGroup('p1', 'priority', s)).toBe(true);
    expect(readBoardGroup('p1', s)).toBe('priority');
    expect(readBoardGroup('p2', s)).toBeNull();
    writeBoardGroup('p1', 'none', s);
    expect(s.data[boardGroupKey('p1')]).toBe('none');
    expect(readBoardGroup('p1', s)).toBe('none');
  });

  it('ignores unknown values', () => {
    expect(readBoardGroup('p1', fake({ [boardGroupKey('p1')]: 'epic' }))).toBeNull();
    expect(readBoardGroup('p1', fake({ [boardGroupKey('p1')]: 'field:' }))).toBeNull();
  });

  it('remembers and restores a field grouping', () => {
    const s = fake();
    expect(writeBoardGroup('p1', 'field:f1', s)).toBe(true);
    expect(readBoardGroup('p1', s)).toBe('field:f1');
    expect(boardGroupRestoreHref('p1', false, { tab: 'board', search: '' }, 'field:f1')).toBe(
      '/projects/p1?group=field:f1',
    );
  });

  it('remembers and restores the sprint grouping', () => {
    const s = fake();
    expect(writeBoardGroup('p1', 'sprint', s)).toBe(true);
    expect(readBoardGroup('p1', s)).toBe('sprint');
    expect(boardGroupRestoreHref('p1', false, { tab: 'board', search: '' }, 'sprint')).toBe(
      '/projects/p1?group=sprint',
    );
  });

  it('restores the saved grouping only on a bare Board without a default view', () => {
    const board = { tab: 'board' as const, search: '' };
    expect(boardGroupRestoreHref('p1', false, board, 'priority')).toBe('/projects/p1?group=priority');
    expect(boardGroupRestoreHref('p1', true, board, 'priority')).toBeNull();
    expect(boardGroupRestoreHref('p1', false, { tab: 'board', search: '?agent=a1' }, 'priority')).toBeNull();
    expect(boardGroupRestoreHref('p1', false, { tab: 'list', search: '' }, 'priority')).toBeNull();
    expect(boardGroupRestoreHref('p1', false, board, 'none')).toBeNull();
    expect(boardGroupRestoreHref('p1', false, board, null)).toBeNull();
  });

  it('survives blocked storage', () => {
    expect(readBoardGroup('p1', throwing)).toBeNull();
    expect(writeBoardGroup('p1', 'agent', throwing)).toBe(false);
  });
});
