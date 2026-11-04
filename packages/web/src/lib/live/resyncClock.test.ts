import { describe, expect, it } from 'vitest';
import { markResync, resyncedAt } from './resyncClock';

describe('resyncClock', () => {
  it('remembers the last resync', () => {
    markResync(1_000);
    markResync(2_500);
    expect(resyncedAt()).toBe(2_500);
  });
});
