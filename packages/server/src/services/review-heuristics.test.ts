import { describe, expect, it } from 'vitest';
import { findDuplicates, normaliseTitle, titleSimilarity, titleTokens } from './review-heuristics.js';

describe('normaliseTitle', () => {
  it('lowercases, strips punctuation and collapses spaces', () => {
    expect(normaliseTitle('  Add   Login-Page!! ')).toBe('add login page');
  });
  it('strips conventional prefixes', () => {
    expect(normaliseTitle('feat: Add login')).toBe('add login');
    expect(normaliseTitle('fix(web): Broken button')).toBe('broken button');
    expect(normaliseTitle('#abc123 Broken button')).toBe('broken button');
    expect(normaliseTitle('proposal: Add login')).toBe('add login');
    expect(normaliseTitle('feat(api)!: fix(x): Thing')).toBe('thing');
  });
  it('strips accents and keeps non-latin letters', () => {
    expect(normaliseTitle('Zażółć gęślą jaźń café')).toBe('zazołc gesla jazn cafe');
    expect(normaliseTitle('日本語 テスト')).toBe('日本語 テスト');
  });
  it('drops stop words but keeps verbs', () => {
    expect(normaliseTitle('Add the tests to a module')).toBe('add tests module');
    expect(titleTokens('Remove the cache')).toEqual(['remove', 'cache']);
  });
  it('returns empty for empty-ish titles', () => {
    expect(normaliseTitle('feat:')).toBe('');
    expect(normaliseTitle('!!! the of')).toBe('');
  });
});

describe('titleSimilarity', () => {
  it('is 1 for identical and case/punctuation variants', () => {
    expect(titleSimilarity('Add login page', 'Add login page')).toBe(1);
    expect(titleSimilarity('Add login page', 'add LOGIN-page!')).toBe(1);
    expect(titleSimilarity('feat: Add login page', 'Add login page')).toBe(1);
  });
  it('uses containment for "Add X" vs "Add X to Y"', () => {
    expect(titleSimilarity('Add review heuristics', 'Add review heuristics to the digest module')).toBe(1);
  });
  it('keeps unrelated titles below 0.8', () => {
    expect(titleSimilarity('Add login page', 'Refactor database migrations')).toBeLessThan(0.8);
  });
  it('does not merge opposite verbs', () => {
    expect(titleSimilarity('Add cache', 'Remove cache')).toBeLessThan(0.8);
  });
  it('is 0 for empty titles', () => {
    expect(titleSimilarity('', '')).toBe(0);
    expect(titleSimilarity('feat:', 'feat:')).toBe(0);
  });
  it('treats accent variants as equal', () => {
    expect(titleSimilarity('Café menu', 'cafe menu')).toBe(1);
  });
});

describe('findDuplicates', () => {
  const t = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();

  it('reports each pair once, newer as taskId', () => {
    const r = findDuplicates(
      [
        { id: 'old', title: 'Add login page', createdAt: t(1) },
        { id: 'new', title: 'add login page.', createdAt: t(2) },
        { id: 'other', title: 'Refactor migrations', createdAt: t(3) },
      ],
      0.8,
      1000,
    );
    expect(r).toEqual([{ taskId: 'new', otherTaskId: 'old', score: 1 }]);
  });

  it('sorts by score desc then taskId', () => {
    const r = findDuplicates(
      [
        { id: 'a', title: 'Implement websocket reconnect backoff', createdAt: t(1) },
        { id: 'b', title: 'Implement websocket reconnect backoff logic', createdAt: t(2) },
        { id: 'c', title: 'Write docs for plugin install', createdAt: t(3) },
        { id: 'd', title: 'Write docs for plugin install', createdAt: t(4) },
      ],
      0.8,
      1000,
    );
    expect(r.map((p) => `${p.taskId}:${p.otherTaskId}`)).toEqual(['b:a', 'd:c']);
    expect(r.every((p) => p.score >= 0.8)).toBe(true);
  });

  it('never matches empty normalised titles', () => {
    const r = findDuplicates(
      [
        { id: 'a', title: 'feat:', createdAt: t(1) },
        { id: 'b', title: '!!!', createdAt: t(2) },
      ],
      0.5,
      10,
    );
    expect(r).toEqual([]);
  });

  it('keeps only the newest maxTasks', () => {
    const items = [
      { id: 'oldest', title: 'Same title here', createdAt: t(1) },
      { id: 'mid', title: 'Same title here', createdAt: t(2) },
      { id: 'newest', title: 'Same title here', createdAt: t(3) },
    ];
    expect(findDuplicates(items, 0.8, 2)).toEqual([{ taskId: 'newest', otherTaskId: 'mid', score: 1 }]);
    expect(findDuplicates(items, 0.8, 1)).toEqual([]);
    expect(findDuplicates(items, 0.8, 0)).toEqual([]);
  });

  it('handles 1000 items quickly', () => {
    const words = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma', 'kappa', 'theta', 'zeta', 'lambda'];
    const items = Array.from({ length: 1000 }, (_, i) => ({
      id: `t${i}`,
      title: `Task ${words[i % 10]} ${words[(i * 7) % 10]} number ${i} ${words[(i * 3) % 10]}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    }));
    const start = performance.now();
    const r = findDuplicates(items, 0.8, 1000);
    // A guard against a quadratic blow-up, not a benchmark: unloaded this takes well under 1 s, but under a CPU hog
    // (load ~50, AWM-536) it took 2.5-3.1 s and failed a 1 s budget every time.
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(Array.isArray(r)).toBe(true);
  });
});
