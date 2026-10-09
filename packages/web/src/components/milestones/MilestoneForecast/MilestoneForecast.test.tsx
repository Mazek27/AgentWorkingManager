import { describe, expect, it } from 'vitest';
import type { MilestoneWithCounts } from '@awm/shared';
import { keys } from '@/api/keys';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneBurnDown, MilestoneRiskChip } from './MilestoneForecast';

const milestone = (over: Partial<MilestoneWithCounts> = {}): MilestoneWithCounts => ({
  id: 'm1',
  projectId: 'p1',
  name: 'v1',
  description: null,
  dueDate: '2026-10-11',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  taskCounts: { total: 4, todo: 1, in_progress: 0, in_review: 0, blocked: 0, done: 3 },
  ...over,
});

describe('MilestoneRiskChip', () => {
  it('shows the risk of the cached forecast, with a ? when uncertain', () => {
    const data = [[keys.milestoneForecast('p1', 'm1'), forecast({ risk: 'late', uncertain: true })]] as const;
    const html = renderStatic(<MilestoneRiskChip projectId="p1" milestone={milestone()} />, { data });
    expect(html).toContain('data-risk="late"');
    expect(html).toContain('Late ?');
  });

  it('renders nothing without a forecast yet, a due date, or open work', () => {
    const data = [[keys.milestoneForecast('p1', 'm1'), forecast()]] as const;
    expect(renderStatic(<MilestoneRiskChip projectId="p1" milestone={milestone()} />)).toBe('');
    expect(renderStatic(<MilestoneRiskChip projectId="p1" milestone={milestone({ dueDate: null })} />, { data })).toBe('');
    const allDone = milestone({ taskCounts: { total: 3, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 3 } });
    expect(renderStatic(<MilestoneRiskChip projectId="p1" milestone={allDone} />, { data })).toBe('');
  });
});

describe('MilestoneBurnDown', () => {
  it('is collapsed by default and shows the chart when open', () => {
    const data = [[keys.milestoneForecast('p1', 'm1'), forecast()]] as const;
    const closed = renderStatic(<MilestoneBurnDown projectId="p1" milestone={milestone()} />, { data });
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('<svg');
    const open = renderStatic(<MilestoneBurnDown projectId="p1" milestone={milestone()} defaultOpen />, { data });
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('data-series="open"');
  });
});
