import { describe, expect, it } from 'vitest';
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  parseFilters,
  taskFilterQueryString,
  toApiQuery,
  toPageFilter,
  toSearchParams,
} from './taskFilters';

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

describe('taskFilters: paged list', () => {
  it('sends orphaned / needs input to the server with the other filters', () => {
    const f = parseFilters(new URLSearchParams('orphaned=1&needsInput=1&agent=none&archived=1'));
    expect(toPageFilter(f)).toEqual({ agent: 'none', includeArchived: true, orphaned: true, needsInput: true });
    expect(toPageFilter(EMPTY_FILTERS)).toEqual({});
    expect(toPageFilter({ ...EMPTY_FILTERS, status: 'blocked' })).toEqual({ status: ['blocked'] });
  });

  it('writes every list filter as a query param (deleted too)', () => {
    expect(taskFilterQueryString(undefined)).toBe('');
    expect(taskFilterQueryString({ includeArchived: true, deleted: true, q: 'a b' })).toBe(
      '?q=a+b&includeArchived=true&deleted=true',
    );
  });
});
