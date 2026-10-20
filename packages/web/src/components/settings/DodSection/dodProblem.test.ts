import { DOD_ITEM_TEXT_MAX, MAX_DOD_ITEMS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { dodProblem } from './dodProblem';

describe('dodProblem', () => {
  it('accepts a valid list', () => {
    expect(dodProblem(['Tests pass', 'Docs updated'])).toBeNull();
  });
  it('rejects too many items', () => {
    const items = Array.from({ length: MAX_DOD_ITEMS + 1 }, (_, i) => `item ${i}`);
    expect(dodProblem(items)).toContain('At most');
  });
  it('rejects an over-long item', () => {
    expect(dodProblem(['x'.repeat(DOD_ITEM_TEXT_MAX + 1)])).toContain('at most');
  });
  it('rejects duplicates, case-insensitively', () => {
    expect(dodProblem(['Tests pass', 'tests PASS'])).toContain('Duplicate item');
  });
});
