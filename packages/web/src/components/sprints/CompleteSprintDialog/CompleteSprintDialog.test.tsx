import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CompleteSprintDialog } from './CompleteSprintDialog';

const sprint = (over: Partial<SprintWithStats>): SprintWithStats => ({
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 7',
  goal: null,
  startDate: '2026-10-13',
  endDate: '2026-10-26',
  state: 'active',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  stats: { total: 5, done: 2, open: 3, estimatedMinutes: 300, doneMinutes: 120, unestimated: 0 },
  completedStats: null,
  ...over,
});

// Radix dialog content is portalled and never in static markup: only the closed / inline state is asserted.
describe('CompleteSprintDialog', () => {
  it('renders nothing while closed', () => {
    const html = renderStatic(<CompleteSprintDialog sprint={null} planned={[]} onClose={() => {}} />);
    expect(html).toBe('');
  });

  it('renders no inline content when open (portalled)', () => {
    const html = renderStatic(
      <CompleteSprintDialog sprint={sprint({})} planned={[sprint({ id: 'p', state: 'planned' })]} onClose={() => {}} />,
    );
    expect(html).not.toContain('Sprint 7');
  });
});
