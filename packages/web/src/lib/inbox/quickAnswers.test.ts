import { describe, expect, it } from 'vitest';
import { FOLD_DELAY_MS, needInputText, nextAfterFold, quickAnswers } from './quickAnswers';

const q = (kind: 'approval' | 'decision' | 'info' | 'blocker' | null, options: string[] | null, status = 'open') =>
  ({ kind, options, status }) as Parameters<typeof quickAnswers>[0];

describe('quickAnswers', () => {
  it('approval is Yes / No', () => {
    expect(quickAnswers(q('approval', null))).toEqual(['Yes', 'No']);
  });
  it('every option is offered', () => {
    const six = ['A', 'B', 'C', 'D', 'E', 'F'];
    expect(quickAnswers(q(null, six))).toEqual(six);
    expect(quickAnswers(q('decision', ['A']))).toEqual(['A']);
  });
  it('free text, empty options and answered questions have none', () => {
    expect(quickAnswers(q('info', null))).toEqual([]);
    expect(quickAnswers(q('blocker', []))).toEqual([]);
    expect(quickAnswers(q('decision', ['A', 'B'], 'answered'))).toEqual([]);
  });
});

describe('nextAfterFold', () => {
  const ids = ['a', 'b', 'c', 'd'];
  it('takes the next id, skipping gone ones', () => {
    expect(nextAfterFold(ids, 'a')).toBe('b');
    expect(nextAfterFold(ids, 'a', ['b'])).toBe('c');
  });
  it('falls back to the previous one at the end', () => {
    expect(nextAfterFold(ids, 'd')).toBe('c');
    expect(nextAfterFold(ids, 'd', new Set(['c']))).toBe('b');
  });
  it('null when nothing is left', () => {
    expect(nextAfterFold(['a'], 'a')).toBeNull();
    expect(nextAfterFold([], null)).toBeNull();
  });
  it('unknown current: first free id', () => {
    expect(nextAfterFold(ids, 'zz', ['a'])).toBe('b');
  });
});

describe('needInputText', () => {
  it('counts or says all caught up', () => {
    expect(needInputText(3)).toBe('3 need your input');
    expect(needInputText(0)).toBe('All caught up');
  });
  it('the fold delay is about 1.1 s', () => expect(FOLD_DELAY_MS).toBe(1100));
});
