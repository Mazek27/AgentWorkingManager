import type { MilestoneWithCounts, Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { milestoneTasksHref } from '@/lib/nav/hrefs';
import { MilestonesPage } from './MilestonesPage';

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
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const ctx: ProjectOutletContext = { project, agents: [], tab: 'milestones' };

const withProviders = (client: QueryClient, url: string, ui: ReactNode) => (
  <QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
  </QueryClientProvider>
);

const milestone: MilestoneWithCounts = {
  id: 'm1',
  projectId: 'p1',
  name: 'v1.0',
  description: 'First release',
  dueDate: '2026-12-01',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  taskCounts: { total: 8, todo: 4, in_progress: 2, in_review: 0, blocked: 1, done: 1 },
};

describe('MilestonesPage', () => {
  const page = (client: QueryClient) =>
    renderToStaticMarkup(
      withProviders(
        client,
        '/projects/p1/milestones',
        <Routes>
          <Route element={<Outlet context={ctx} />}>
            <Route path="/projects/:projectId/milestones" element={<MilestonesPage />} />
          </Route>
        </Routes>,
      ),
    );

  it('renders the Milestones card with the New milestone action (list still loading)', () => {
    const html = page(new QueryClient());
    expect(html).toContain('>Milestones</h2>');
    expect(html).toContain('>New milestone</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty state for a project without milestones', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [], total: 0 });
    expect(page(client)).toContain('No milestones yet.');
  });

  it('lists milestones with flag, due date, stacked bar, caption and a collapsed Show tasks toggle', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [milestone], total: 1 });
    const html = page(client);
    expect(html).toContain('v1.0');
    expect(html).toContain('1 of 8 done');
    expect(html).toMatch(/due (Dec 1|Dec 1, 2026)/);
    expect(html).toContain('data-status="done"');
    expect(html).toContain('First release');
    expect(milestoneTasksHref('p1', 'm1')).toBe('/projects/p1/list?milestone=m1');
    // Collapsed Show tasks toggle (the panel with the List link mounts only when open); full-bleed list; pager shows "Page 1 of 1" with both buttons disabled.
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>Show tasks<');
    expect(html).not.toContain('Tasks (8)');
    expect(html).toContain('Group tasks by outcome; sprints are time boxes.');
    expect(html).toContain('<ul class="divide-y divide-divider border-t border-divider">');
    expect(html).toContain('Page 1 of 1');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Previous<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Next<\/button>/);
  });

  it('shows Previous / Next and "Page X of Y" when there is more than one page', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [milestone], total: 25 });
    const html = page(client);
    expect(html).toContain('aria-label="Milestones pages"');
    expect(html).toContain('Page 1 of 3');
    expect(html).toContain('justify-center');
    expect(html).toContain('border-t border-divider');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Previous<\/button>/);
    expect(html).toMatch(/<button[^>]*>Next<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Next<\/button>/);
  });
});
