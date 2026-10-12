import { describe, expect, it } from 'vitest';
import { shouldDecide } from './useDefaultViewRedirect';

describe('shouldDecide', () => {
  it('waits until the views are loaded', () => {
    expect(shouldDecide(null, 'p1', undefined)).toBe(false);
  });

  it('decides once per project entry, then not again for the same project', () => {
    expect(shouldDecide(null, 'p1', [])).toBe(true);
    expect(shouldDecide('p1', 'p1', [])).toBe(false);
  });

  it('decides again when another project is entered', () => {
    expect(shouldDecide('p1', 'p2', [])).toBe(true);
  });
});
