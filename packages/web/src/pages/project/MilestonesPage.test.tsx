import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { MilestoneWithCounts, Project } from '@awm/shared';
import { MilestoneForm, milestoneProgressText } from '../../components/milestones/MilestoneForm';
import { milestoneTasksHref } from '../../components/milestones/MilestonesPanel';
import type { ProjectOutletContext } from '../../components/shell/ProjectLayout';
import { MilestonesPage } from './MilestonesPage';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  repoUrl: null,
  githubRepo: null,
  description: null,
  definitionOfDone: [],
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const ctx: ProjectOutletContext = { project, agents: [], tab: 'milestones', openNewTask: () => {} };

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
  taskCounts: { total: 8, todo: 4, in_progress: 2, blocked: 1, done: 1 },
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
    client.setQueryData(['milestones', 'p1'], []);
    expect(page(client)).toContain('No milestones yet.');
  });

  it('lists milestones with progress, due date and a Show tasks link to the filtered List tab', () => {
    const client = new QueryClient();
    client.setQueryData(['milestones', 'p1'], [milestone]);
    const html = page(client);
    expect(html).toContain('v1.0');
    expect(html).toContain('1 of 8 done');
    expect(html).toContain('due 2026-12-01');
    expect(html).toContain('First release');
    expect(html).toContain('href="/projects/p1/list?milestone=m1"');
    expect(milestoneTasksHref('p1', 'm1')).toBe('/projects/p1/list?milestone=m1');
  });
});

describe('milestone form', () => {
  it('summarises progress with only the non-zero parts', () => {
    expect(milestoneProgressText({ total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 })).toBe('no tasks');
    expect(milestoneProgressText(milestone.taskCounts)).toBe('1 of 8 done · 2 in progress · 1 blocked');
    expect(milestoneProgressText({ total: 2, todo: 0, in_progress: 0, blocked: 0, done: 2 })).toBe('2 of 2 done');
  });

  it('create form has no Delete, the edit form is prefilled and has Delete', () => {
    const create = renderToStaticMarkup(
      withProviders(new QueryClient(), '/', <MilestoneForm projectId="p1" milestone={null} onDone={() => {}} />),
    );
    expect(create).toContain('Create milestone');
    expect(create).not.toContain('>Delete<');
    const edit = renderToStaticMarkup(
      withProviders(new QueryClient(), '/', <MilestoneForm projectId="p1" milestone={milestone} onDone={() => {}} />),
    );
    expect(edit).toContain('value="v1.0"');
    expect(edit).toContain('>Delete<');
  });
});
