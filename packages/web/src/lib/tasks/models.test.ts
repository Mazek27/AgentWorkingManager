import { describe, expect, it } from 'vitest';
import { isSubtaskModel, modelTier } from './models';

describe('isSubtaskModel', () => {
  it('accepts the model tiers only', () => {
    for (const m of ['fable', 'opus', 'sonnet', 'haiku']) expect(isSubtaskModel(m)).toBe(true);
    for (const v of ['Opus', 'gpt-4o', '', null, undefined, 3]) expect(isSubtaskModel(v)).toBe(false);
  });
});

describe('modelTier', () => {
  it('finds the tier in a full model id, case-insensitively', () => {
    expect(modelTier('claude-sonnet-4-5')).toBe('sonnet');
    expect(modelTier('claude-opus-4-1-20250805')).toBe('opus');
    expect(modelTier('us.anthropic.claude-3-5-haiku')).toBe('haiku');
    expect(modelTier('Claude-OPUS-4')).toBe('opus');
    expect(modelTier('claude-fable-5-2')).toBe('fable');
  });
  it('null for unknown, empty or missing ids', () => {
    expect(modelTier('gpt-4o')).toBeNull();
    expect(modelTier('')).toBeNull();
    expect(modelTier(null)).toBeNull();
    expect(modelTier(undefined)).toBeNull();
  });
});
