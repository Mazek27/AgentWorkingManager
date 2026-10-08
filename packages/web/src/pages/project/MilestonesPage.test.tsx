import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { MilestoneWithCounts, Project, TaskWithCounts } from '@awm/shared';
import { keys } from '../../api/keys';
import { MilestoneForm, milestoneProgressText } from '../../components/milestones/MilestoneForm';
import { MilestoneTasks, milestoneTasksHref } from '../../components/milestones/MilestonesPanel';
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
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [], total: 0 });
    expect(page(client)).toContain('No milestones yet.');
  });

  it('lists milestones with progress, due date and a Show tasks link to the filtered List tab', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [milestone], total: 1 });
    const html = page(client);
    expect(html).toContain('v1.0');
    expect(html).toContain('1 of 8 done');
    expect(html).toContain('due 2026-12-01');
    expect(html).toContain('First release');
    expect(html).toContain('href="/projects/p1/list?milestone=m1"');
    expect(milestoneTasksHref('p1', 'm1')).toBe('/projects/p1/list?milestone=m1');
    // Collapsed expand toggle with the task count; no pager for a single page.
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Tasks (8)');
    expect(html).not.toContain('Milestones pages');
  });

  it('shows Previous / Next and "Page X of Y" when there is more than one page', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestonesPage('p1', 1), { items: [milestone], total: 25 });
    const html = page(client);
    expect(html).toContain('aria-label="Milestones pages"');
    expect(html).toContain('Page 1 of 3');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Previous<\/button>/);
    expect(html).toMatch(/<button[^>]*>Next<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Next<\/button>/);
  });
});

describe('MilestoneTasks', () => {
  const task = (i: number): TaskWithCounts =>
    ({ id: `t${i}`, projectId: 'p1', title: `Task ${i}`, status: 'in_progress', openQuestions: 0 }) as TaskWithCounts;
  const render = (client: QueryClient, defaultOpen: boolean) =>
    renderToStaticMarkup(
      withProviders(client, '/', <MilestoneTasks projectId="p1" milestone={milestone} defaultOpen={defaultOpen} />),
    );

  it('does not fetch or render tasks while collapsed', () => {
    const client = new QueryClient();
    const html = render(client, false);
    expect(html).toContain('Tasks (8)');
    expect(html).not.toContain('Loading...');
    expect(client.isFetching()).toBe(0);
  });

  it('lists the tasks with status badge and link, and Load more while there is a next cursor', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [{ items: [task(1), task(2)], nextCursor: 'c1', total: 8 }],
      pageParams: [undefined],
    });
    const html = render(client, true);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Task 1');
    expect(html).toContain('href="/projects/p1/tasks/t2"');
    expect(html).toContain('>In progress<');
    expect(html).toContain('>Load more<');
  });

  it('marks archived tasks and shows a row seen on two pages once', () => {
    const client = new QueryClient();
    const archived = { ...task(3), archivedAt: '2026-10-01T00:00:00.000Z' } as TaskWithCounts;
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [
        { items: [task(1), archived], nextCursor: 'c1', total: 3 },
        { items: [archived, task(4)], nextCursor: null, total: 3 },
      ],
      pageParams: [undefined, 'c1'],
    });
    const html = render(client, true);
    expect(html.match(/Task 3</g)).toHaveLength(1);
    expect(html).toContain('>archived<');
    expect(html).toContain('Task 4');
  });

  it('hides Load more on the last page', () => {
    const client = new QueryClient();
    client.setQueryData(keys.milestoneTasks('p1', 'm1'), {
      pages: [{ items: [task(1)], nextCursor: null, total: 1 }],
      pageParams: [undefined],
    });
    expect(render(client, true)).not.toContain('Load more');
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
