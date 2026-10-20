import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintList } from './SprintList';

const sprint = (over: Partial<SprintWithStats>): SprintWithStats => ({
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 7',
  goal: null,
  startDate: '2026-10-13',
  endDate: '2026-10-26',
  state: 'planned',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  stats: { total: 3, done: 0, open: 3, estimatedMinutes: 180, doneMinutes: 0, unestimated: 0 },
  completedStats: null,
  ...over,
});

describe('SprintList', () => {
  it('planned rows: Start enabled without an active sprint, Edit and Delete', () => {
    const html = renderStatic(
      <SprintList projectId="p1" kind="planned" sprints={[sprint({})]} hasActive={false} onEdit={() => {}} />,
    );
    expect(html).toContain('Sprint 7');
    expect(html).toContain('3 tasks');
    expect(html).toContain('3h estimated');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Start<\/button>/);
    expect(html).toContain('>Edit</button>');
    expect(html).toContain('>Delete</button>');
  });

  it('planned rows: Start is disabled with a tip while a sprint is active', () => {
    const html = renderStatic(
      <SprintList projectId="p1" kind="planned" sprints={[sprint({})]} hasActive onEdit={() => {}} />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Start<\/button>/);
    expect(html).toContain('data-tip="Complete the active sprint first');
  });

  it('completed rows are read-only with the frozen stats and a Show tasks link', () => {
    const html = renderStatic(
      <SprintList
        projectId="p1"
        kind="completed"
        hasActive={false}
        onEdit={() => {}}
        sprints={[
          sprint({
            id: 'c1',
            state: 'completed',
            completedStats: {
              total: 5,
              done: 4,
              open: 1,
              estimatedMinutes: 300,
              doneMinutes: 240,
              unestimated: 0,
              carriedOver: 1,
              openTasks: 'backlog',
              toSprintId: null,
            },
          }),
        ]}
      />,
    );
    expect(html).toContain('4 of 5 done');
    expect(html).toContain('4h / 5h');
    expect(html).toContain('1 carried over');
    expect(html).toContain('href="/projects/p1/list?sprint=c1"');
    expect(html).not.toContain('>Delete</button>');
    expect(html).not.toContain('>Start</button>');
  });

  it('compact rows hide the goal line', () => {
    const list = [sprint({ goal: 'Ship it' })];
    expect(
      renderStatic(<SprintList projectId="p1" kind="planned" sprints={list} hasActive={false} onEdit={() => {}} />),
    ).toContain('Ship it');
    const html = renderStatic(
      <SprintList compact projectId="p1" kind="planned" sprints={list} hasActive={false} onEdit={() => {}} />,
    );
    expect(html).not.toContain('Ship it');
    expect(html).toContain('>Edit</button>');
  });
});
