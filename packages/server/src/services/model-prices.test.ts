import { DEFAULT_MODEL_PRICES } from '@awm/shared';
import { describe, expect, it, vi } from 'vitest';
import { parseModelPrices } from './model-prices.js';

describe('parseModelPrices', () => {
  it('empty / unset = defaults, no warning', () => {
    const warn = vi.fn();
    expect(parseModelPrices(undefined, warn)).toEqual({ prices: DEFAULT_MODEL_PRICES, source: 'default' });
    expect(parseModelPrices('  ', warn).source).toBe('default');
    expect(warn).not.toHaveBeenCalled();
  });

  it('merges valid entries over the defaults (override and add), keys lower-cased', () => {
    const r = parseModelPrices(
      '{"claude-opus-5":{"input":1,"output":2},"My-Model":{"input":3,"output":4,"cacheRead":0.5}}',
    );
    expect(r.source).toBe('env');
    expect(r.prices['claude-opus-5']).toEqual({ input: 1, output: 2 });
    expect(r.prices['my-model']).toEqual({ input: 3, output: 4, cacheRead: 0.5 });
    expect(r.prices['claude-sonnet-5']).toEqual(DEFAULT_MODEL_PRICES['claude-sonnet-5']);
    expect(DEFAULT_MODEL_PRICES['claude-opus-5']).toEqual({ input: 5, output: 25, cacheRead: 0.5 });
  });

  it('invalid JSON or schema = one warning and the defaults', () => {
    const warn = vi.fn();
    expect(parseModelPrices('{nope', warn).source).toBe('default');
    expect(parseModelPrices('{"x":{"input":-1,"output":1}}', warn).source).toBe('default');
    expect(parseModelPrices('{"x":{"input":"a"}}', warn).prices).toBe(DEFAULT_MODEL_PRICES);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
