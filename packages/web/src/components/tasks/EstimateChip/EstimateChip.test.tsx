import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EstimateChip } from './EstimateChip';

describe('EstimateChip', () => {
  it('renders estimate · actual with the ratio in its tooltip, amber when overrun', () => {
    const html = renderStatic(<EstimateChip estimate="S" actualMinutes={20} />);
    expect(html).toContain('est S · 20m');
    expect(html).toContain('data-tip="Estimate S (30m), actual 20m (0.67× the estimate)"');
    expect(html).not.toContain('bg-amber-chip');
    expect(renderStatic(<EstimateChip estimate="S" actualMinutes={60} />)).toContain('bg-amber-chip');
  });

  it('renders nothing without an estimate', () => {
    expect(renderStatic(<EstimateChip estimate={null} actualMinutes={60} />)).toBe('');
  });
});
