import { QUESTION_KINDS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { QUESTION_KIND_LABELS, QUESTION_KIND_TONES, questionKind } from './kind';

describe('questionKind', () => {
  it('has a label and a tone for every kind', () => {
    for (const k of QUESTION_KINDS) {
      expect(QUESTION_KIND_LABELS[k]).toBeTruthy();
      expect(QUESTION_KIND_TONES[k]).toBeTruthy();
    }
  });
  it('returns the stored kind', () => {
    expect(questionKind({ kind: 'blocker', options: ['a'] })).toBe('blocker');
  });
  it('falls back to decision when options exist', () => {
    expect(questionKind({ kind: null, options: ['a', 'b'] })).toBe('decision');
  });
  it('is null without kind and options', () => {
    expect(questionKind({ kind: null, options: null })).toBeNull();
    expect(questionKind({ kind: null, options: [] })).toBeNull();
  });
});
