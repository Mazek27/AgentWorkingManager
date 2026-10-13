import { describe, expect, it } from 'vitest';
import { boardGroupKey, readBoardGroup, writeBoardGroup, type GroupStorage } from './boardGroupPref';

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
    expect(readBoardGroup('p1', fake({ [boardGroupKey('p1')]: 'sprint' }))).toBeNull();
  });

  it('survives blocked storage', () => {
    expect(readBoardGroup('p1', throwing)).toBeNull();
    expect(writeBoardGroup('p1', 'agent', throwing)).toBe(false);
  });
});
