import { DEFAULT_PROJECT_GATES, type Project, type SprintWithStats, type TaskWithCounts } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { resetViewPrefMemory, writeViewPref } from '@/lib/nav/viewPrefs';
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
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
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

const task = (id: string, title: string, over: Partial<TaskWithCounts> = {}): TaskWithCounts =>
  ({
    id,
    projectId: 'p1',
    key: `AWM-${id}`,
    title,
    status: 'todo',
    priority: 'p2',
    position: 1,
    estimate: null,
    actualMinutes: null,
    openQuestions: 0,
    labels: [],
    subtaskCounts: { total: 0, done: 0 },
    isReady: true,
    ...over,
  }) as unknown as TaskWithCounts;

const seeded = (list: SprintWithStats[], tasks?: { sprintId: string; list: TaskWithCounts[] }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(keys.sprints('p1'), list);
  if (tasks) client.setQueryData([...keys.sprintPlan('p1', tasks.sprintId, ''), 'card'], tasks.list);
  return client;
};

describe('SprintsPage', () => {
  it('shows the hint while loading', () => {
    const html = page(new QueryClient());
    expect(html).toContain('Sprints are time boxes; tasks carry over to the next sprint when you complete this one.');
    expect(html).toContain('Loading...');
  });

  it('shows the active sprint header with progress, planned rows and completed rows', () => {
    const html = page(
      seeded(
        [
          sprint({ id: 'a', name: 'Active one', state: 'active' }),
          sprint({
            id: 'p',
            name: 'Next one',
            state: 'planned',
            stats: { ...stats, total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 },
          }),
          sprint({
            id: 'c',
            name: 'Old one',
            state: 'completed',
            completedStats: { ...stats, carriedOver: 3, openTasks: 'backlog', toSprintId: null },
          }),
        ],
        {
          sprintId: 'a',
          list: [
            task('1', 'Open thing'),
            task('2', 'Estimated thing', { estimate: 'S' }),
            task('3', 'Finished thing', { status: 'done' }),
          ],
        },
      ),
    );
    expect(html).toContain('Active one');
    expect(html).toContain('Complete sprint');
    expect(html).toContain('Other sprints');
    expect(html).toContain('Open thing');
    expect(html).toContain('Finished thing');
    expect(html).not.toContain('Nothing left');
    expect(html).toContain('Planned:');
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
    expect(html).not.toContain('Other sprints');
    expect(html).toContain('Velocity');
  });

  it('renders the planning view (backlog and sprint panels) in planning mode', () => {
    const html = page(seeded([]), '/projects/p1/sprints?mode=planning');
    expect(html).toContain('Backlog');
    expect(html).not.toContain('No active sprint');
  });
});

describe('SprintsPage remembered mode (scope sprints)', () => {
  afterEach(resetViewPrefMemory);

  it('opens in the remembered mode without ?mode=', () => {
    writeViewPref('sprints', 'mode', 'planning');
    const html = page(seeded([]));
    expect(html).toContain('Backlog');
    expect(html).not.toContain('No active sprint');
  });

  it('lets a param in the URL win over the remembered mode', () => {
    writeViewPref('sprints', 'mode', 'planning');
    const html = page(seeded([]), '/projects/p1/sprints?mode=overview');
    expect(html).toContain('No active sprint');
    expect(html).not.toContain('Backlog');
  });
});
