import { describe, expect, it } from 'vitest';
import { EMPTY_FILTERS, hasActiveFilters, parseFilters, taskFilterQueryString, toApiQuery, toSearchParams } from './taskFilters';

describe('taskFilters: milestone', () => {
  it('round-trips the milestone id / none through the URL and the API query', () => {
    const f = parseFilters(new URLSearchParams('milestone=m1&status=todo'));
    expect(f).toEqual({ ...EMPTY_FILTERS, milestone: 'm1', status: 'todo' });
    expect(hasActiveFilters({ ...EMPTY_FILTERS, milestone: 'none' })).toBe(true);
    expect(toSearchParams({ ...EMPTY_FILTERS, milestone: 'none' }).toString()).toBe('milestone=none');
    expect(toSearchParams(EMPTY_FILTERS).toString()).toBe('');
    expect(toApiQuery({ ...EMPTY_FILTERS, milestone: 'm1' })).toEqual({ milestone: 'm1' });
    expect(toApiQuery(EMPTY_FILTERS)).toBeUndefined();
    expect(taskFilterQueryString({ milestone: 'none', status: ['todo'] })).toBe('?status=todo&milestone=none');
  });
});
