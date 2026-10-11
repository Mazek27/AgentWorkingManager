import { describe, expect, it } from 'vitest';
import type { MilestoneWithCounts } from '@awm/shared';
import { keys } from '@/api/keys';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneBurnDown } from './MilestoneBurnDown';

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
