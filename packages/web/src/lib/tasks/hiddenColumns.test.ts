import { describe, expect, it } from 'vitest';
import { type ColumnStorage, hiddenColumnsKey, readHiddenColumns, writeHiddenColumns } from './hiddenColumns';

const fake = (initial: Record<string, string> = {}): ColumnStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};
const throwing: ColumnStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('hidden board columns', () => {
  it('reads none hidden when nothing is stored', () => {
    expect(readHiddenColumns('p1', fake())).toEqual([]);
  });

  it('round-trips per project, in board order', () => {
    const s = fake();
    expect(writeHiddenColumns('p1', ['done', 'todo'], s)).toBe(true);
    expect(readHiddenColumns('p1', s)).toEqual(['todo', 'done']);
    expect(readHiddenColumns('p2', s)).toEqual([]);
  });

  it('ignores garbage and unknown statuses', () => {
    expect(readHiddenColumns('p1', fake({ [hiddenColumnsKey('p1')]: 'nope' }))).toEqual([]);
    expect(readHiddenColumns('p1', fake({ [hiddenColumnsKey('p1')]: '{"a":1}' }))).toEqual([]);
    expect(readHiddenColumns('p1', fake({ [hiddenColumnsKey('p1')]: '["done","x"]' }))).toEqual(['done']);
  });

  it('survives blocked storage', () => {
    expect(readHiddenColumns('p1', throwing)).toEqual([]);
    expect(writeHiddenColumns('p1', ['done'], throwing)).toBe(false);
  });
});
