import { describe, expect, it } from 'vitest';
import {
  normalizePathPattern,
  pathMatchesPattern,
  pathPatternsOverlap,
  ReleasePathsInputSchema,
  ReservePathsInputSchema,
} from './index.js';

describe('normalizePathPattern', () => {
  it.each([
    ['./src/a.ts', 'src/a.ts'],
    ['.\\src\\a.ts', 'src/a.ts'],
    ['src//web/', 'src/web'],
    ['  src/./a.ts ', 'src/a.ts'],
    ['./', ''],
  ])('%s -> %s', (raw, want) => {
    expect(normalizePathPattern(raw)).toBe(want);
  });
});

describe('pathMatchesPattern', () => {
  it.each([
    // literal = itself and everything below it
    ['src/a.ts', 'src/a.ts', true],
    ['src/web/a.ts', 'src/web', true],
    ['src/web/a.ts', './src/web/', true],
    ['src\\web\\a.ts', 'src/web', true],
    ['src/webx/a.ts', 'src/web', false],
    ['src', 'src/web', false],
    // * and ? stay within one segment
    ['src/a.ts', 'src/*.ts', true],
    ['src/web/a.ts', 'src/*.ts', false],
    ['src/a.ts', 'src/?.ts', true],
    ['src/ab.ts', 'src/?.ts', false],
    // ** spans segments, including none
    ['src/a.ts', 'src/**/*.ts', true],
    ['src/web/deep/a.ts', 'src/**/*.ts', true],
    ['src/web/a.tsx', 'src/**/*.ts', false],
    ['src/web/a.tsx', 'src/**', true],
    ['README.md', '**/*.md', true],
    ['docs/x/y.md', '**/*.md', true],
    // a glob matches only what it describes, not what is below it
    ['src/web/a.ts', 'src/*', false],
    ['src/web', 'src/*', true],
    // regex specials are literal
    ['a+b/(x).ts', 'a+b/(x).ts', true],
    ['a+b/x.ts', 'a+b/*.ts', true],
    ['aab/x.ts', 'a+b/*.ts', false],
  ])('%s under %s -> %s', (path, pattern, want) => {
    expect(pathMatchesPattern(path, pattern)).toBe(want);
  });
});

describe('pathPatternsOverlap', () => {
  it.each([
    ['src/a.ts', './src/a.ts', true],
    ['src', 'src/web/a.ts', true],
    ['src/web', 'src/api', false],
    ['src/a.ts', 'src/b.ts', false],
    ['src/**', 'src/web/*.tsx', true],
    ['src/web', 'src/**/*.ts', true],
    ['docs', 'src/**/*.ts', false],
    ['*.md', 'src/**', false],
    ['**/*.md', 'src/*.ts', false],
    ['**/*.md', 'docs/a.md', true],
    ['src/*/foo.ts', 'src/web/*.ts', true],
    ['src/**/*.ts', 'src/web/*.tsx', false],
    ['packages/*/src', 'packages/server', true],
    ['packages/*/src', 'packages/server/test', false],
    ['', 'anything/at/all', true],
  ])('%s vs %s -> %s', (a, b, want) => {
    expect(pathPatternsOverlap(a, b)).toBe(want);
    expect(pathPatternsOverlap(b, a)).toBe(want);
  });

  it('stays fast on many ** segments', () => {
    const a = Array(40).fill('**').join('/');
    const b = `${Array(40).fill('**').join('/')}/x`;
    expect(pathPatternsOverlap(`${a}/y`, b)).toBe(false);
  });
});

describe('path reservation inputs', () => {
  it('trims patterns and bounds the list', () => {
    expect(ReservePathsInputSchema.parse({ paths: ['  src/a.ts '] }).paths).toEqual(['src/a.ts']);
    expect(ReservePathsInputSchema.safeParse({ paths: [] }).success).toBe(false);
    expect(ReservePathsInputSchema.safeParse({ paths: ['   '] }).success).toBe(false);
    expect(ReservePathsInputSchema.safeParse({ paths: Array(51).fill('a') }).success).toBe(false);
    expect(ReservePathsInputSchema.safeParse({ paths: ['a'.repeat(501)] }).success).toBe(false);
    expect(ReleasePathsInputSchema.parse({})).toEqual({});
  });
});
