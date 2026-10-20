import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_PRICES, effortCostUsd, normalizeModelId, priceForModel } from './index.js';

describe('priceForModel', () => {
  it('matches by prefix and the longest key wins', () => {
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'claude-opus-4-1-20250805')?.key).toBe('claude-opus-4');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'claude-opus-4-5-20251101')?.key).toBe('claude-opus-4-5');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'claude-sonnet-5-5')?.price).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
    });
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'claude-fable-5-1-x')?.key).toBe('claude-fable-5-1');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'claude-fable-5')?.key).toBe('claude-fable-5');
  });

  it('normalizes case, whitespace, [1m] suffix and provider prefixes', () => {
    expect(normalizeModelId('  Claude-Sonnet-4-5[1m] ')).toBe('claude-sonnet-4-5');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'anthropic.claude-haiku-4-5-v1:0')?.key).toBe('claude-haiku-4-5');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'us.anthropic.claude-3-5-haiku-20241022')?.key).toBe('claude-3-5-haiku');
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'CLAUDE-OPUS-5[1M]')?.key).toBe('claude-opus-5');
  });

  it('returns null for unknown or missing models', () => {
    expect(priceForModel(DEFAULT_MODEL_PRICES, 'gpt-5')).toBeNull();
    expect(priceForModel(DEFAULT_MODEL_PRICES, '')).toBeNull();
    expect(priceForModel(DEFAULT_MODEL_PRICES, null)).toBeNull();
    expect(priceForModel(DEFAULT_MODEL_PRICES, undefined)).toBeNull();
  });

  it('defaults are deep-frozen', () => {
    expect(Object.isFrozen(DEFAULT_MODEL_PRICES)).toBe(true);
    expect(Object.isFrozen(DEFAULT_MODEL_PRICES['claude-opus-5'])).toBe(true);
  });
});

describe('effortCostUsd', () => {
  it('prices input, output and cache reads per 1M tokens', () => {
    expect(
      effortCostUsd(
        { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000 },
        { input: 2, output: 10, cacheRead: 0.2 },
      ),
    ).toBeCloseTo(3.2, 10);
  });
  it('cacheRead absent = 0.1 x input; missing counts are 0', () => {
    expect(effortCostUsd({ cacheReadTokens: 1_000_000 }, { input: 5, output: 25 })).toBeCloseTo(0.5, 10);
    expect(effortCostUsd({}, { input: 5, output: 25 })).toBe(0);
  });
});
