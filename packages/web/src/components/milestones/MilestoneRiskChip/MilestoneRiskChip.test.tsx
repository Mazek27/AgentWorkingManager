import type { MilestoneWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneRiskChip } from './MilestoneRiskChip';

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
  it('shows the risk of the passed forecast, with a ? when uncertain', () => {
    const html = renderStatic(
      <MilestoneRiskChip milestone={milestone()} forecast={forecast({ risk: 'late', uncertain: true })} />,
    );
    expect(html).toContain('data-risk="late"');
    expect(html).toContain('Late<span class="opacity-60"> ?</span>');
    expect(html).toContain('font-semibold');
    expect(html).toContain('size-1.5 shrink-0 rounded-full bg-red');
  });

  it('renders nothing without a forecast yet, a due date, or open work', () => {
    const f = forecast();
    expect(renderStatic(<MilestoneRiskChip milestone={milestone()} />)).toBe('');
    expect(renderStatic(<MilestoneRiskChip milestone={milestone({ dueDate: null })} forecast={f} />)).toBe('');
    const allDone = milestone({ taskCounts: { total: 3, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 3 } });
    expect(renderStatic(<MilestoneRiskChip milestone={allDone} forecast={f} />)).toBe('');
  });
});
