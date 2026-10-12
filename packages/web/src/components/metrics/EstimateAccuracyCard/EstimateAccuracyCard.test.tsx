import type { EstimateErrorGroup } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EstimateAccuracyCard } from './EstimateAccuracyCard';

const group = (over: Partial<EstimateErrorGroup>): EstimateErrorGroup => ({
  key: 'bug',
  name: 'bug',
  count: 2,
  medianRatio: 1.5,
  estimateMinutes: 150,
  actualMinutes: 270,
  buckets: [0, 0, 1, 0, 1],
  ...over,
});

describe('EstimateAccuracyCard', () => {
  it('renders the totals, the bucket bar with legend and the per-template / per-agent tables', () => {
    const html = renderStatic(
      <EstimateAccuracyCard
        estimates={{
          total: group({ key: null, name: 'All', count: 3, medianRatio: 1, estimateMinutes: 210, actualMinutes: 280, buckets: [1, 0, 1, 0, 1] }),
          templates: [group({}), group({ key: null, name: 'No template', count: 1, buckets: [1, 0, 0, 0, 0] })],
          agents: [group({ key: 'a1', name: 'alice' })],
        }}
      />,
    );
    expect(html).toContain('Estimate accuracy');
    expect(html).toMatch(/3<\/span> tasks · median <span[^>]*>1×<\/span> · estimated 3h30, actual 4h40/);
    expect(html).toContain('aria-label="&lt; 0.5×: 1, 0.8–1.25×: 1, ≥ 2×: 1"');
    expect(html).toContain('Per template');
    expect(html).toContain('No template');
    expect(html).toContain('alice');
    expect(html).toContain('1.5×');
  });

  it('shows an empty state without estimated completions', () => {
    const empty = group({ key: null, name: 'All', count: 0, medianRatio: 0, estimateMinutes: 0, actualMinutes: 0, buckets: [0, 0, 0, 0, 0] });
    expect(renderStatic(<EstimateAccuracyCard estimates={{ total: empty, templates: [], agents: [] }} />)).toContain(
      'No estimated tasks completed in this window',
    );
  });
});
