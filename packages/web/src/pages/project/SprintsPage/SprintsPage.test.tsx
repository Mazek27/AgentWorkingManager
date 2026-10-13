import type { ReactNode } from 'react';
import { DEFAULT_PROJECT_GATES, type Project, type SprintWithStats } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { SprintsPage } from './SprintsPage';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  visibility: 'open',
  prMergeAction: 'none',
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};
const ctx: ProjectOutletContext = { project, agents: [], tab: 'sprints' };

const stats = { total: 4, done: 1, open: 3, estimatedMinutes: 480, doneMinutes: 120, unestimated: 1 };
const sprint = (over: Partial<SprintWithStats>): SprintWithStats => ({
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 1',
  goal: 'Ship sprints',
  startDate: '2026-10-13',
  endDate: '2026-10-26',
  state: 'planned',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  stats,
  completedStats: null,
  ...over,
});

function page(client: QueryClient, url = '/projects/p1/sprints'): string {
  const wrap = (ui: ReactNode) => (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return renderToStaticMarkup(
    wrap(
      <Routes>
        <Route element={<Outlet context={ctx} />}>
          <Route path="/projects/:projectId/sprints" element={<SprintsPage />} />
        </Route>
      </Routes>,
    ),
  );
}

const seeded = (list: SprintWithStats[]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(keys.sprints('p1'), list);
  return client;
};

describe('SprintsPage', () => {
  it('shows the hint while loading', () => {
    const html = page(new QueryClient());
    expect(html).toContain('Sprints are time boxes; milestones group tasks by outcome.');
    expect(html).toContain('Loading...');
  });

  it('shows the active sprint header with progress, planned rows and completed rows', () => {
    const html = page(
      seeded([
        sprint({ id: 'a', name: 'Active one', state: 'active' }),
        sprint({ id: 'p', name: 'Next one', state: 'planned', stats: { ...stats, total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 } }),
        sprint({
          id: 'c',
          name: 'Old one',
          state: 'completed',
          completedStats: { ...stats, carriedOver: 3, openTasks: 'backlog', toSprintId: null },
        }),
      ]),
    );
    expect(html).toContain('Active one');
    expect(html).toContain('Complete sprint');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('2h / 8h estimated (25%)');
    expect(html).toContain('1 unestimated');
    expect(html).toContain('Next one');
    expect(html).toContain('>Start</button>');
    expect(html).toContain('disabled=""'); // Start is disabled while a sprint is active
    expect(html).toContain('Old one');
    expect(html).toContain('3 carried over');
    expect(html).toContain('href="/projects/p1/list?sprint=c"');
  });

  it('shows the empty states without sprints', () => {
    const html = page(seeded([]));
    expect(html).toContain('No active sprint');
    expect(html).toContain('No planned sprints.');
    expect(html).toContain('No completed sprints yet.');
    expect(html).toContain('Velocity appears after 2 completed sprints');
  });

  it('renders the planning view (backlog and sprint panels) in planning mode', () => {
    const html = page(seeded([]), '/projects/p1/sprints?mode=planning');
    expect(html).toContain('Backlog');
    expect(html).not.toContain('No active sprint');
  });
});
