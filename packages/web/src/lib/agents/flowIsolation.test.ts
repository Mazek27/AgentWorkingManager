import { describe, expect, it } from 'vitest';
import { isolationSet } from './flowIsolation';

const nodes = [
  { id: 'p', parentId: null },
  { id: 'a', parentId: 'p' },
  { id: 'a1', parentId: 'a' },
  { id: 'a1x', parentId: 'a1' },
  { id: 'a2', parentId: 'a' },
  { id: 'b', parentId: 'p' },
];

describe('isolationSet', () => {
  it('keeps the node, its sub-tree and its ancestors, not siblings or their branches', () => {
    expect([...isolationSet(nodes, 'a1')].sort()).toEqual(['a', 'a1', 'a1x', 'p']);
  });
  it('is empty for an unknown id', () => {
    expect(isolationSet(nodes, 'zz').size).toBe(0);
  });
});
