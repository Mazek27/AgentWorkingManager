import { describe, expect, it } from 'vitest';
import { countLabel, plural, shortId, splitLines, truncate } from './text';

describe('splitLines', () => {
  it('trims lines and drops empty ones (CRLF too)', () => {
    expect(splitLines(' a \r\n\n  b\n   \nc')).toEqual(['a', 'b', 'c']);
    expect(splitLines('')).toEqual([]);
  });
});

describe('truncate', () => {
  it('cuts after n characters with "..."', () => {
    expect(truncate('abcdef', 3)).toBe('abc...');
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('x'.repeat(121))).toBe(`${'x'.repeat(120)}...`);
  });
});

describe('shortId', () => {
  it('keeps the first 8 characters', () => {
    expect(shortId('DOkmCGmkk_41')).toBe('DOkmCGmk');
    expect(shortId('abc')).toBe('abc');
  });
});

describe('plural / countLabel', () => {
  it('uses the singular for exactly one', () => {
    expect(plural(1, 'task')).toBe('task');
    expect(plural(0, 'task')).toBe('tasks');
    expect(plural(2, 'dependency', 'dependencies')).toBe('dependencies');
    expect(countLabel(1, 'task')).toBe('1 task');
    expect(countLabel(3, 'task')).toBe('3 tasks');
    expect(countLabel(2, 'dependency', 'dependencies')).toBe('2 dependencies');
  });
});
