import { describe, expect, it } from 'vitest';
import { ACTIVITY_MAX, ACTIVITY_PAGE, hasEarlierActivity, nextActivityLimit } from './activityFeed';

describe('activity feed paging', () => {
  it('grows the limit a page at a time up to the route maximum', () => {
    expect(nextActivityLimit(ACTIVITY_PAGE)).toBe(2 * ACTIVITY_PAGE);
    expect(nextActivityLimit(ACTIVITY_MAX - 10)).toBe(ACTIVITY_MAX);
    expect(nextActivityLimit(ACTIVITY_MAX)).toBe(ACTIVITY_MAX);
  });

  it('offers "Earlier activity" only while the feed is full and can still grow', () => {
    expect(hasEarlierActivity(50, 50)).toBe(true);
    expect(hasEarlierActivity(49, 50)).toBe(false);
    expect(hasEarlierActivity(0, 50)).toBe(false);
    expect(hasEarlierActivity(ACTIVITY_MAX, ACTIVITY_MAX)).toBe(false);
  });
});