import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { averageVelocity, simpleVelocitySeries, truncateName, velocityGeometry, velocitySeries } from './velocity';

const sprint = (n: number, est: number, done: number, extra: Partial<SprintWithStats> = {}): SprintWithStats =>
  ({
    id: `s${n}`,
    name: `Sprint ${n}`,
    state: 'completed',
    completedAt: `2026-0${n}-01T00:00:00.000Z`,
    completedStats: {
      total: 4,
      done: 3,
      open: 1,
      estimatedMinutes: est,
      doneMinutes: done,
      unestimated: 0,
      carriedOver: 1,
      openTasks: [],
      toSprintId: null,
    },
    ...extra,
  }) as unknown as SprintWithStats;

describe('velocity', () => {
  it('keeps completed sprints oldest first', () => {
    const s = velocitySeries([
      sprint(2, 120, 60),
      sprint(1, 180, 120),
      sprint(3, 0, 0, { state: 'active', completedStats: null }),
    ]);
    expect(s.map((p) => p.name)).toEqual(['Sprint 1', 'Sprint 2']);
    expect(s[0]).toMatchObject({ plannedHours: 3, doneHours: 2, plannedCount: 4, doneCount: 3 });
  });

  it('keeps only the last 10', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      sprint(1, 60, 60, { id: `x${i}`, completedAt: `2026-01-${String(i + 10)}T00:00:00Z` }),
    );
    const s = velocitySeries(many);
    expect(s).toHaveLength(10);
    expect(s[9]!.id).toBe('x11');
  });

  it('averages the last 3', () => {
    const s = velocitySeries([sprint(1, 60, 60), sprint(2, 60, 120), sprint(3, 60, 180), sprint(4, 60, 240)]);
    expect(averageVelocity(s)).toBe(3);
    expect(averageVelocity([])).toBeNull();
  });

  it('lays out two bars per sprint on nice hour ticks', () => {
    const g = velocityGeometry(velocitySeries([sprint(1, 600, 300), sprint(2, 600, 480)]));
    expect(g.yMax).toBe(10);
    expect(g.yTicks.map((t) => t.value)).toEqual([0, 5, 10]);
    expect(g.groups).toHaveLength(2);
    expect(g.groups[0]!.planned.height).toBeGreaterThan(g.groups[0]!.done.height);
    expect(g.averageY).not.toBeNull();
  });

  it('truncates long names', () => {
    expect(truncateName('Sprint 12 big')).toHaveLength(8);
    expect(truncateName('S1')).toBe('S1');
  });

  it('simpleVelocitySeries: completed oldest first, active last with live hours', () => {
    const active = sprint(9, 0, 0, {
      state: 'active',
      completedAt: null,
      completedStats: null,
      stats: { total: 6, done: 5, open: 1, estimatedMinutes: 1800, doneMinutes: 1680, unestimated: 0 },
    } as Partial<SprintWithStats>);
    const s = simpleVelocitySeries([active, sprint(2, 120, 60), sprint(1, 180, 120)]);
    expect(s.map((p) => p.name)).toEqual(['Sprint 1', 'Sprint 2', 'Sprint 9']);
    expect(s.map((p) => p.active)).toEqual([false, false, true]);
    expect(s[2]).toMatchObject({ doneHours: 28, plannedHours: 30, doneCount: 5, plannedCount: 6 });
  });

  it('simpleVelocitySeries: caps at 10 and works with a single sprint', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      sprint(1, 60, 60, { id: `x${i}`, completedAt: `2026-01-${String(i + 10)}T00:00:00Z` }),
    );
    expect(simpleVelocitySeries(many)).toHaveLength(10);
    expect(simpleVelocitySeries([sprint(1, 60, 60)])).toHaveLength(1);
    expect(simpleVelocitySeries([])).toEqual([]);
  });
});
