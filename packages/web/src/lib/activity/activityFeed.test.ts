import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { ACTIVITY_PAGE, activityPageQuery, flattenActivity, nextActivityCursor } from './activityFeed';

const entries = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `a${from + i}` }) as Activity);

describe('activity feed paging', () => {
  it('pages by 5', () => {
    expect(ACTIVITY_PAGE).toBe(5);
  });

  it('continues from the id of the last entry while the page is full', () => {
    expect(nextActivityCursor(entries(5))).toBe('a4');
    expect(nextActivityCursor(entries(4))).toBeUndefined();
    expect(nextActivityCursor([])).toBeUndefined();
    expect(nextActivityCursor(entries(10), 10)).toBe('a9');
  });

  it('flattens the loaded pages in order', () => {
    expect(flattenActivity(undefined)).toEqual([]);
    expect(flattenActivity([entries(2), entries(2, 2)]).map((a) => a.id)).toEqual(['a0', 'a1', 'a2', 'a3']);
  });

  it('builds the page query string', () => {
    expect(activityPageQuery(undefined)).toBe('?limit=5');
    expect(activityPageQuery('a4')).toBe('?limit=5&before=a4');
    expect(activityPageQuery(undefined, 5, '&includeDeleted=true')).toBe('?limit=5&includeDeleted=true');
  });
});
