import { describe, expect, it } from 'vitest';
import { EMPTY_GHOST_TRACKER, FLOW_GHOST_MS, stepGhosts } from './flowGhosts';

const set = (...ids: string[]) => new Set(ids);
const removed = (id: string) => id === 'done';

describe('stepGhosts', () => {
  const first = stepGhosts(EMPTY_GHOST_TRACKER, set('a', 'done', 'hidden'), removed, 0);

  it('keeps a finished agent that leaves the map, not a filtered one', () => {
    expect(first.ghosts.size).toBe(0);
    expect([...stepGhosts(first, set('a'), removed, 10).ghosts]).toEqual([['done', 10]]);
  });

  it('holds the ghost for the fade, then drops it for good', () => {
    const left = stepGhosts(first, set('a'), removed, 10);
    const during = stepGhosts(left, set('a'), removed, 10 + FLOW_GHOST_MS - 1);
    expect([...during.ghosts]).toEqual([['done', 10]]);
    const after = stepGhosts(during, set('a'), removed, 10 + FLOW_GHOST_MS);
    expect(after.ghosts.size).toBe(0);
    expect(stepGhosts(after, set('a'), removed, 10_000).ghosts.size).toBe(0);
  });

  it('drops a ghost that comes back', () => {
    const left = stepGhosts(first, set('a'), removed, 10);
    expect(stepGhosts(left, set('a', 'done'), removed, 20).ghosts.size).toBe(0);
  });
});
