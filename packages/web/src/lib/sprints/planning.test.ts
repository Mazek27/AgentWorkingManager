import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  dropMove,
  filterPlanningTasks,
  pickPlanningSprint,
  planningLoad,
  selectableSprints,
  selectedIds,
  sortPlanningTasks,
  toggleSelected,
} from './planning';

const sprint = (id: string, state: SprintWithStats['state'], startDate = '2026-10-13'): SprintWithStats =>
  ({ id, name: id, state, startDate }) as SprintWithStats;

describe('planning helpers', () => {
  it('sorts by priority then position', () => {
    const out = sortPlanningTasks([
      { id: 'a', priority: 'p2' as const, position: 1 },
      { id: 'b', priority: 'p0' as const, position: 5 },
      { id: 'c', priority: 'p2' as const, position: 0 },
    ]);
    expect(out.map((t) => t.id)).toEqual(['b', 'c', 'a']);
  });

  it('filters by title', () => {
    const tasks = [{ title: 'Fix Login' }, { title: 'Docs' }];
    expect(filterPlanningTasks(tasks, ' login ')).toEqual([{ title: 'Fix Login' }]);
    expect(filterPlanningTasks(tasks, '')).toHaveLength(2);
  });

  it('picks the requested, else active, else first planned sprint', () => {
    const list = [
      sprint('p2', 'planned', '2026-11-01'),
      sprint('p1', 'planned'),
      sprint('a', 'active'),
      sprint('c', 'completed'),
    ];
    expect(selectableSprints(list).map((s) => s.id)).toEqual(['a', 'p1', 'p2']);
    expect(pickPlanningSprint(list, 'p2')).toBe('p2');
    expect(pickPlanningSprint(list, 'c')).toBe('a');
    expect(pickPlanningSprint(list, null)).toBe('a');
    expect(
      pickPlanningSprint(
        list.filter((s) => s.state !== 'active'),
        null,
      ),
    ).toBe('p1');
    expect(pickPlanningSprint([sprint('c', 'completed')], null)).toBe('');
  });

  it('sums estimates and counts unestimated tasks', () => {
    expect(planningLoad([{ estimate: 'S' }, { estimate: 90 }, { estimate: null }])).toEqual({
      count: 3,
      estimatedMinutes: 120,
      unestimated: 1,
    });
  });

  it('toggles and prunes the selection', () => {
    const s = toggleSelected(toggleSelected(new Set<string>(), 'a'), 'b');
    expect([...toggleSelected(s, 'a')]).toEqual(['b']);
    expect(selectedIds(s, [{ id: 'b' }, { id: 'x' }, { id: 'a' }])).toEqual(['b', 'a']);
  });

  it('turns a drop into a move', () => {
    expect(dropMove('backlog', 'sprint', 's1')).toEqual({ to: 'sprint', sprintId: 's1' });
    expect(dropMove('sprint', 'backlog', 's1')).toEqual({ to: 'backlog', sprintId: null });
    expect(dropMove('sprint', 'sprint', 's1')).toBeNull();
    expect(dropMove('backlog', null, 's1')).toBeNull();
    expect(dropMove('backlog', 'sprint', '')).toBeNull();
  });
});
