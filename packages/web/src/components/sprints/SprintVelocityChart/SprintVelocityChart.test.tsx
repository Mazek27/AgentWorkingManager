import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintVelocityChart } from './SprintVelocityChart';

const sprint = (n: number, est: number, done: number, completed = true): SprintWithStats =>
  ({
    id: `s${n}`,
    name: `Sprint ${n}`,
    state: completed ? 'completed' : 'active',
    completedAt: completed ? `2026-0${n}-01T00:00:00.000Z` : null,
    completedStats: completed
      ? {
          total: 4,
          done: 3,
          open: 1,
          estimatedMinutes: est,
          doneMinutes: done,
          unestimated: 0,
          carriedOver: 1,
          openTasks: [],
          toSprintId: null,
        }
      : null,
  }) as unknown as SprintWithStats;

describe('SprintVelocityChart', () => {
  it('shows the empty state with fewer than 2 completed sprints', () => {
    expect(renderStatic(<SprintVelocityChart sprints={[]} />)).toContain('Velocity appears after 2 completed sprints');
    expect(renderStatic(<SprintVelocityChart sprints={[sprint(1, 60, 60), sprint(2, 0, 0, false)]} />)).toContain(
      'Velocity appears after 2 completed sprints',
    );
  });

  it('draws planned and done bars, the average and the numbers in the label', () => {
    const html = renderStatic(<SprintVelocityChart sprints={[sprint(1, 600, 300), sprint(2, 480, 420)]} />);
    expect(html).toContain('role="img"');
    expect(html).toContain('Sprint 1: 5h done of 10h planned, 3 of 4 tasks');
    expect(html.match(/data-series="done"/g)).toHaveLength(2);
    expect(html.match(/data-series="planned"/g)).toHaveLength(2);
    expect(html).toContain('data-series="average"');
    expect(html).toContain('Average velocity: 6h per sprint (last 3)');
  });

  it('simple variant: one solid bar per sprint, hours above, active marked, no threshold', () => {
    const active = {
      id: 's9',
      name: 'Sprint 9',
      state: 'active',
      completedAt: null,
      completedStats: null,
      stats: { total: 6, done: 5, open: 1, estimatedMinutes: 1800, doneMinutes: 1680, unestimated: 0 },
    } as unknown as SprintWithStats;
    const html = renderStatic(<SprintVelocityChart variant="simple" sprints={[sprint(1, 600, 300), active]} />);
    expect(html.match(/data-series="done"/g)).toHaveLength(2);
    expect(html).not.toContain('data-series="planned"');
    expect(html).not.toContain('data-series="average"');
    expect(html).toContain('>5h<');
    expect(html).toContain('>28h<');
    expect(html).toContain('Sprint 9 (active): 28h done of 30h planned, 5 of 6 tasks');
    expect(html).toContain('role="img"');
    expect(renderStatic(<SprintVelocityChart variant="simple" sprints={[sprint(1, 600, 300)]} />)).toContain(
      'data-series="done"',
    );
  });

  it('simple variant: empty text', () => {
    expect(renderStatic(<SprintVelocityChart variant="simple" sprints={[]} />)).toContain(
      'Velocity appears after the first sprint',
    );
  });
});
