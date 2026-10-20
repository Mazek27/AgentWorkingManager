import { describe, expect, it } from 'vitest';
import { BADGE_RING_CLASSES } from '@/lib/common/tones';
import { renderStatic } from '@/test/renderStatic';
import { EstimateChip } from './EstimateChip';

describe('EstimateChip', () => {
  it('renders estimate · actual with the ratio in its tooltip, amber when overrun', () => {
    const html = renderStatic(<EstimateChip estimate="S" actualMinutes={20} />);
    expect(html).toContain('est S · 20m');
    expect(html).toContain('data-tip="Estimate S (30m), actual 20m (0.67× the estimate)"');
    expect(html).toContain(BADGE_RING_CLASSES.neutral);
    expect(html).toContain('bg-transparent');
    expect(html).not.toContain('bg-amber-chip');
    expect(html).not.toContain('font-semibold');
    const over = renderStatic(<EstimateChip estimate="S" actualMinutes={60} />);
    expect(over).toContain('bg-amber-chip');
    expect(over).toContain(BADGE_RING_CLASSES.amber);
    expect(over).not.toContain('bg-transparent');
  });

  it('renders nothing without an estimate', () => {
    expect(renderStatic(<EstimateChip estimate={null} actualMinutes={60} />)).toBe('');
  });
});

describe('EstimateChip short', () => {
  it('drops the `est ` prefix and keeps the ring (V18)', () => {
    const html = renderStatic(<EstimateChip estimate="S" actualMinutes={20} short />);
    expect(html).toContain('S · 20m');
    expect(html).not.toContain('est S');
    expect(html).toContain(BADGE_RING_CLASSES.neutral);
  });
});
