import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintHeader } from './SprintHeader';

const sprint = (stats: SprintWithStats['stats']): SprintWithStats => ({
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 7',
  goal: null,
  startDate: '2026-10-13',
  endDate: '2026-10-26',
  state: 'active',
  startedAt: '2026-10-13T00:00:00.000Z',
  completedAt: null,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  stats,
  completedStats: null,
});

describe('SprintHeader', () => {
  it('shows range, days left, progress and the unestimated tip', () => {
    const html = renderStatic(
      <SprintHeader
        sprint={sprint({ total: 5, done: 2, open: 3, estimatedMinutes: 600, doneMinutes: 150, unestimated: 2 })}
        today="2026-10-20"
        onComplete={() => {}}
        onEdit={() => {}}
      />,
    );
    expect(html).toContain('Oct 13 - Oct 26, 2026');
    expect(html).toContain('6 days left');
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuemax="5"');
    expect(html).toContain('2h30 / 10h estimated (25%)');
    expect(html).toContain('data-tip="Tasks without an estimate');
    expect(html).toContain('>Edit</button>');
    expect(html).toContain('Complete sprint');
  });

  it('says so when the sprint is over and empty', () => {
    const html = renderStatic(
      <SprintHeader
        sprint={sprint({ total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 })}
        today="2026-10-30"
        onComplete={() => {}}
        onEdit={() => {}}
      />,
    );
    expect(html).toContain('ended 4 days ago');
    expect(html).toContain('No tasks in this sprint yet.');
    expect(html).not.toContain('role="progressbar"');
  });
});
