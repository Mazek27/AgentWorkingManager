import { describe, expect, it } from 'vitest';
import { beforeIdForDrop, dropMove } from './reorder';

describe('beforeIdForDrop', () => {
  it('names the next item in the new order, null for the end, undefined when nothing moves', () => {
    expect(beforeIdForDrop(['a', 'b', 'c'], 'c', 0)).toBe('a');
    expect(beforeIdForDrop(['a', 'b', 'c'], 'a', 2)).toBeNull();
    expect(beforeIdForDrop(['a', 'b', 'c'], 'b', 1)).toBeUndefined();
  });
});

describe('dropMove', () => {
  const ids = ['a', 'b', 'c', 'd'];

  it('is the plain move-before for a complete list', () => {
    expect(dropMove(ids, 'a', 3)).toEqual({ id: 'a', beforeId: null });
    expect(dropMove(ids, 'd', 0)).toEqual({ id: 'd', beforeId: 'a' });
    expect(dropMove(ids, 'b', 1)).toBeUndefined();
  });

  it('never sends the real end (null) while more rows follow the loaded ones', () => {
    expect(dropMove(ids, 'a', 2, false)).toEqual({ id: 'a', beforeId: 'd' });
    // Right before the last loaded row: that row moves up instead.
    expect(dropMove(ids, 'c', 3, false)).toEqual({ id: 'd', beforeId: 'c' });
    // Further up: the next page has to load first.
    expect(dropMove(ids, 'a', 3, false)).toBe('load-more');
  });
});
