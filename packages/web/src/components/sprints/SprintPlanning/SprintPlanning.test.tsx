import type { SprintWithStats, TaskWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { BACKLOG_STATUSES } from '@/lib/sprints/planning';
import { renderStatic } from '@/test/renderStatic';
import { SprintPlanning } from './SprintPlanning';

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
  stats: { total: 1, done: 0, open: 1, estimatedMinutes: 120, doneMinutes: 0, unestimated: 0 },
  completedStats: null,
  ...over,
});

const task = (id: string, title: string, over: Partial<TaskWithCounts> = {}): TaskWithCounts =>
  ({
    id,
    projectId: 'p1',
    title,
    status: 'todo',
    priority: 'p2',
    position: 1,
    estimate: null,
    actualMinutes: null,
    openQuestions: 0,
    labels: [],
    ...over,
  }) as unknown as TaskWithCounts;

const planKey = (sprintId: string, statuses: readonly string[]) =>
  [...keys.sprintPlan('p1', sprintId, statuses.join(',')), 'card'] as const;

describe('SprintPlanning', () => {
  it('renders both panels with +/- buttons and disabled bulk buttons', () => {
    const html = renderStatic(<SprintPlanning projectId="p1" sprints={[sprint({})]} />, {
      data: [
        [planKey('none', BACKLOG_STATUSES), [task('t1', 'Write docs', { estimate: 'M' })]],
        [planKey('s1', []), [task('t2', 'Fix login', { estimate: 'S' }), task('t3', 'Ship it')]],
      ],
    });
    expect(html).toContain('Backlog');
    expect(html).toContain('Sprint 7');
    expect(html).not.toContain('Sprint Sprint 7');
    expect(html).toContain('Write docs');
    expect(html).toContain('aria-label="Add to sprint: Write docs"');
    expect(html).toContain('aria-label="Move to backlog: Fix login"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add selected \(0\)<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Remove selected \(0\)<\/button>/);
    // 30 + 0 minutes estimated (S) over a 14 day sprint, one task unestimated
    expect(html).toContain('2 tasks');
    expect(html).toContain('in 14 days');
    // footer: Planned as a Data ring, the unestimated count as an amber Data ring
    expect(html).toContain('Planned: 30m');
    expect(html).toContain('--color-amber-ring');
    expect(html).toContain('1 unestimated');
    // the row without an estimate gets the Alert chip, the others do not
    expect(html.match(/>unestimated</g)).toHaveLength(1);
    expect(html).toContain('est S');
  });

  it('shows the capacity next to the planned hours, amber when exceeded', () => {
    const data = (est: 'S' | 'XL') => ({
      data: [
        [planKey('none', BACKLOG_STATUSES), []],
        [planKey('s1', []), [task('t2', 'Fix login', { estimate: est })]],
      ] as never,
    });
    const ok = renderStatic(<SprintPlanning projectId="p1" sprints={[sprint({ capacityHours: 40 })]} />, data('S'));
    expect(ok).toContain('Planned: 30m of 40h');
    expect(ok).not.toContain('--color-amber-ring');
    const over = renderStatic(<SprintPlanning projectId="p1" sprints={[sprint({ capacityHours: 1 })]} />, data('XL'));
    expect(over).toContain(' of 1h');
    expect(over).toContain('--color-amber-ring');
    const none = renderStatic(<SprintPlanning projectId="p1" sprints={[sprint({ capacityHours: null })]} />, data('S'));
    expect(none).toContain('Planned: 30m');
    expect(none).not.toContain(' of ');
  });

  it('without a sprint the add buttons are disabled and a hint is shown', () => {
    const html = renderStatic(<SprintPlanning projectId="p1" sprints={[sprint({ state: 'completed' })]} />, {
      data: [[planKey('none', BACKLOG_STATUSES), [task('t1', 'Write docs')]]],
    });
    expect(html).toContain('Create a sprint first');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Add to sprint: Write docs"|<button[^>]*aria-label="Add to sprint: Write docs"[^>]*disabled=""/,
    );
  });
});
