import type { EstimateErrorGroup } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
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
const estimates = {
  total: group({
    key: null,
    name: 'All',
    count: 3,
    medianRatio: 1,
    estimateMinutes: 210,
    actualMinutes: 280,
    buckets: [1, 0, 1, 0, 1],
  }),
  templates: [group({}), group({ key: null, name: 'No template', count: 1, buckets: [1, 0, 0, 0, 0] })],
  agents: [group({ key: 'a1', name: 'alice' })],
};
const task = (i: number, over: Record<string, unknown> = {}) => ({
  id: `t${i}`,
  key: `AWM-${i}`,
  title: `Task ${i}`,
  estimate: 'M',
  actualMinutes: 215,
  updatedAt: `2026-01-${String(10 + i).padStart(2, '0')}T12:00:00.000Z`,
  ...over,
});
const seed = (items: unknown[]) => [[[...keys.tasks('p1'), { status: ['done'], view: 'card' }], items]] as const;

describe('EstimateAccuracyCard', () => {
  it('renders the one-line summary and the distribution tables behind a disclosure', () => {
    const html = renderStatic(<EstimateAccuracyCard projectId="p1" estimates={estimates} />);
    expect(html).toContain('Estimate accuracy');
    expect(html).toMatch(/3<\/span> tasks · median <span[^>]*>1×<\/span> · estimated 3h30, actual 4h40/);
    expect(html).toContain('data-slot="collapsible"');
    expect(html).toContain('aria-label="&lt; 0.5×: 1, 0.8–1.25×: 1, ≥ 2×: 1"');
    expect(html).toContain('Per template');
    expect(html).toContain('No template');
    expect(html).toContain('alice');
    expect(html).toContain('1.5×');
  });

  it('lists the 5 most recent estimated done tasks with an actual time and offers Show all', () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map((i) => task(i));
    items.push(task(8, { estimate: null }), task(9, { actualMinutes: 0 }));
    const html = renderStatic(<EstimateAccuracyCard projectId="p1" estimates={estimates} />, { data: seed(items) });
    expect(html).toContain('Task 7');
    expect(html).toContain('Task 3');
    expect(html).not.toContain('Task 2<');
    expect(html).not.toContain('Task 8');
    expect(html).not.toContain('Task 9');
    expect(html).toContain('Show all');
  });

  it('shows an empty state without estimated completions', () => {
    const empty = group({
      key: null,
      name: 'All',
      count: 0,
      medianRatio: 0,
      estimateMinutes: 0,
      actualMinutes: 0,
      buckets: [0, 0, 0, 0, 0],
    });
    expect(
      renderStatic(<EstimateAccuracyCard projectId="p1" estimates={{ total: empty, templates: [], agents: [] }} />),
    ).toContain('No estimated tasks completed in this window');
  });
});
