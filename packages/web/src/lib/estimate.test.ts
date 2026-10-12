import { describe, expect, it } from 'vitest';
import { estimateChip, estimateOptions, estimateValue, parseEstimateValue } from './estimate';

describe('estimate helpers', () => {
  it('round-trips select values', () => {
    for (const e of [null, 'S', 'XL', 90] as const) expect(parseEstimateValue(estimateValue(e))).toBe(e);
    expect(parseEstimateValue('XXL')).toBeNull();
  });

  it('offers None, the sizes and the current minutes', () => {
    expect(estimateOptions(null).map((o) => o.label)).toEqual(['None', 'S ~30m', 'M ~2h', 'L ~8h', 'XL ~24h']);
    expect(estimateOptions(75).at(-1)).toEqual({ value: '75', label: '1h15', textValue: '1h15' });
  });

  it('chip text: estimate · actual, over when beyond 1.25x', () => {
    expect(estimateChip('S', null)).toMatchObject({ text: 'est S', over: false });
    expect(estimateChip('M', 132)).toMatchObject({ text: 'est M · 2h12', over: false });
    expect(estimateChip('M', 151)).toMatchObject({ over: true });
    expect(estimateChip(45, 30).text).toBe('est 45m · 30m');
    expect(estimateChip('M', 132).tip).toContain('1.10× the estimate');
  });
});
