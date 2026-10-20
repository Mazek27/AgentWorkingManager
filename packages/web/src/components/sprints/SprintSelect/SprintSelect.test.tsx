import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintSelect, sprintAssignOptions, sprintFilterOptions } from './SprintSelect';

const stats = { total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 };
const sprint = (id: string, name: string, state: SprintWithStats['state']): SprintWithStats => ({
  id,
  projectId: 'p1',
  name,
  goal: null,
  startDate: '2026-10-01',
  endDate: '2026-10-14',
  state,
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  stats,
  completedStats: null,
});
const sprints = [sprint('a', 'S2', 'active'), sprint('p', 'S3', 'planned'), sprint('c', 'S1', 'completed')];

describe('SprintSelect', () => {
  it('filter options: All, Active, Backlog, open sprints, then every completed one', () => {
    expect(sprintFilterOptions(sprints, '').map((o) => o.label)).toEqual([
      'All sprints',
      'Active sprint',
      'Backlog (no sprint)',
      'S2 (active)',
      'S3 (planned)',
      'S1 (completed)',
    ]);
    expect(sprintFilterOptions(sprints, 'gone').at(-1)).toEqual({ value: 'gone', label: 'Unknown sprint' });
  });

  it('assign options: Backlog, open sprints; a completed sprint only as the disabled current value', () => {
    expect(sprintAssignOptions(sprints, '').map((o) => o.value)).toEqual(['', 'a', 'p']);
    expect(sprintAssignOptions(sprints, 'c').at(-1)).toEqual({ value: 'c', label: 'S1 (completed)', disabled: true });
  });

  it('shows the selected label', () => {
    expect(
      renderStatic(<SprintSelect mode="filter" sprints={sprints} value="active" onValueChange={() => {}} />),
    ).toMatch(/Active sprint/);
    expect(renderStatic(<SprintSelect mode="assign" sprints={sprints} value="p" onValueChange={() => {}} />)).toMatch(
      /S3 \(planned\)/,
    );
  });
});
