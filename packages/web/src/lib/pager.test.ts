import { describe, expect, it } from 'vitest';
import { clampPage, pageCount } from './pager';

describe('pager', () => {
  it('counts pages, at least one', () => {
    expect(pageCount(0, 10)).toBe(1);
    expect(pageCount(10, 10)).toBe(1);
    expect(pageCount(11, 10)).toBe(2);
    expect(pageCount(35, 10)).toBe(4);
  });

  it('clamps the page into range', () => {
    expect(clampPage(3, 21, 10)).toBe(3);
    expect(clampPage(3, 20, 10)).toBe(2);
    expect(clampPage(2, 0, 10)).toBe(1);
    expect(clampPage(0, 50, 10)).toBe(1);
  });
});
