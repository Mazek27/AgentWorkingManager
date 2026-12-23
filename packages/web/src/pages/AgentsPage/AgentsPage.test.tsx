import type { Agent, OverviewSummary, ProjectWithCounts, Question, Worker } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { resetViewPrefMemory, writeViewPref } from '@/lib/nav/viewPrefs';
import { AgentsPage } from './AgentsPage';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (id: string, name: string, lastSeenMsAgo: number, staleAt: string | null = null): Agent => ({
  id,
  name,
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: iso(2 * 60 * 60_000),
  lastSeenAt: iso(lastSeenMsAgo),
  staleAt,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
});

const live = agent('a1', 'main', 5_000);
const waiting = agent('a2', 'worktree-ui', 20_000);
const idle = agent('a3', 'docs-writer', 40 * 60_000);
const stale = agent('a4', 'ci-fixer', 2 * 24 * 60 * 60_000, iso(2 * 24 * 60 * 60_000));

const task = (id: string, title: string, assignedAgent: Agent, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: 'p1',
  projectName: 'AgentWorkingManager',
  title,
  status: 'in_progress',
  assignedAgentId: assignedAgent.id,
  assignedAgent,
  subtaskCounts: { total: 5, done: 3, todo: 2, in_progress: 0, blocked: 0 },
  orphaned: false,
  openQuestions: 0,
  ...extra,
});

const question: Question = {
  id: 'q1',
  projectId: 'p1',
  taskId: 't2',
  subtaskId: null,
  askedByAgentId: 'a2',
  askedByName: 'worktree-ui',
  question: 'Skip unmapped labels?',
  options: null,
  kind: null,
  status: 'open',
  answer: null,
  answeredByAgentId: null,
  toUserId: null,
  toUserName: null,
  answeredByUserId: null,
  answeredByUserName: null,
  answeredAt: null,
  cancelReason: null,
  recommended: null,
  ifNoAnswer: null,
  provisional: null,
  topic: null,
  createdAt: iso(60_000),
  updatedAt: iso(60_000),
};

function seeded() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.projects(), [
    { id: 'p1', name: 'AgentWorkingManager', openQuestions: 1 } as unknown as ProjectWithCounts,
  ]);
  qc.setQueryData(keys.questionsAcross('open'), [{ ...question, projectName: 'AgentWorkingManager' }]);
  qc.setQueryData(keys.agents(), [live, waiting, idle, stale]);
  qc.setQueryData(keys.agentsWithRelatives(), [live, waiting, idle, stale]);
  qc.setQueryData(keys.overviewSummary(), {
    agents: [],
    tasks: [
      task('t1', 'Session timeline: zoom to range', live),
      task('t2', 'GitHub import: map labels to templates', waiting, { openQuestions: 1 }),
      task('t3', 'SSE reconnect drops events', idle, { status: 'blocked' }),
      task('t4', 'Flaky notify test on Windows', stale, { orphaned: true }),
    ],
  } as unknown as OverviewSummary);
  return qc;
}

const render = (url: string) =>
  renderToStaticMarkup(
    <QueryClientProvider client={seeded()}>
      <MemoryRouter initialEntries={[url]}>
        <AgentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('AgentsPage', () => {
  it('renders the filter counts, the orphaned banner and one row per agent with its state', () => {
    const html = render('/agents');
    expect(html).toContain('All · 4');
    expect(html).not.toMatch(/(Live|Idle|Stale|Paused) · \d/);
    for (const label of ['>Live<', '>Idle<', '>Stale<', '>Paused<']) expect(html).toContain(label);
    expect(html).toContain('1 task lost its agent · claim it or reassign');
    expect(html).toContain(
      'An agent is live for 2 minutes after its last call, idle until 15 minutes, then stale and its tasks become orphaned.',
    );
    // Rows: waiting first, then live, idle, stale; each links somewhere sensible.
    const rows = [...html.matchAll(/<a [^>]*>/g)]
      .map((m) => m[0])
      .filter((tag) => tag.includes('class="absolute inset-0"'))
      .map((tag) => /href="([^"]+)"/.exec(tag)?.[1]);
    expect(rows).toEqual([
      '/inbox?question=q1',
      '/projects/p1/tasks/t1',
      '/projects/p1/tasks/t3',
      '/projects/p1/tasks/t4',
    ]);
    expect(html).toContain('Waiting on you');
    expect(html).toContain('Asked: Skip unmapped labels?');
    expect(html).toContain('3 / 5');
    expect(html).toContain('>blocked<');
    expect(html).toContain('Unassign tasks');
    expect(html).toContain('ended');
    expect(html).toContain('2d ago');
  });

  it('switches between the list and the tree through ?view=tree (default list)', () => {
    const list = render('/agents');
    expect(list).toContain('aria-label="View"');
    expect(list).toMatch(/aria-selected="true"[^>]*>List</);
    expect(list).not.toContain('aria-label="Agent tree"');
    const tree = render('/agents?view=tree');
    expect(tree).toMatch(/aria-selected="true"[^>]*>Tree</);
    expect(tree).toContain('aria-label="Agent tree"');
    expect(tree).not.toContain('class="absolute inset-0"');
    for (const name of ['main', 'worktree-ui', 'docs-writer', 'ci-fixer']) expect(tree).toContain(name);
  });

  it('shows each agent role as an editable select (badge for a role, "no role" otherwise)', () => {
    const qc = seeded();
    qc.setQueryData(keys.agents(), [{ ...live, role: 'reviewer' }, idle]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/agents']}>
          <AgentsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Role of main"');
    expect(html).toMatch(/aria-label="Role of main"[\s\S]*?>reviewer</);
    expect(html).toMatch(/aria-label="Role of docs-writer"[\s\S]*?>no role</);
  });

  it('filters rows by ?state=', () => {
    const html = render('/agents?state=stale');
    expect(html).toContain('ci-fixer');
    expect(html).not.toContain('docs-writer');
    expect(html).toContain('aria-selected="true"');
  });

  it('has a Show removed toggle (off by default); with ?removed=1 removed agents get a dimmed row and a removed badge', () => {
    const off = render('/agents');
    expect(off).toMatch(/aria-pressed="false"[^>]*>Show removed</);
    expect(off).not.toContain('>removed<');

    const qc = seeded();
    const gone: Agent = { ...agent('a5', 'old-session', 3 * 60 * 60_000), removedAt: iso(60_000) };
    qc.setQueryData(keys.agentsWithRemoved(), [live, gone]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/agents?removed=1']}>
          <AgentsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show removed</);
    expect(html).toContain('old-session');
    expect(html).toContain('>removed<');
    expect(html).toContain('data-tip="Removed from the list 1m ago"');
    expect(html).toContain('opacity-60');
  });

  it('shows the Workers section below the agents table only when a worker exists', () => {
    expect(render('/agents')).not.toContain('Workers');
    const qc = seeded();
    const slot = { ...live, id: 'w1', name: 'worker-box-1' };
    const w = {
      agent: slot,
      projectId: 'p1',
      host: 'box',
      slot: 1,
      pid: 1,
      version: '0.47.0',
      labelId: null,
      labelName: null,
      config: {},
      startedAt: iso(60_000),
      stoppedAt: null,
      currentRun: null,
      recentRuns: [],
    } satisfies Worker;
    qc.setQueryData(keys.workers(undefined, true), [w]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/agents']}>
          <AgentsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Workers');
    expect(html).toContain('worker-box-1');
    expect(html.indexOf('workers-heading')).toBeGreaterThan(html.indexOf('aria-label="Open ci-fixer"'));
  });
});

describe('AgentsPage remembered view settings (scope agents)', () => {
  afterEach(resetViewPrefMemory);

  it('opens in the tree view chosen earlier, without ?view=tree', () => {
    writeViewPref('agents', 'view', 'tree');
    const html = render('/agents');
    expect(html).toMatch(/aria-selected="true"[^>]*>Tree</);
    expect(html).toContain('aria-label="Agent tree"');
  });

  it('opens with the remembered state filter and removed toggle', () => {
    writeViewPref('agents', 'state', 'stale');
    writeViewPref('agents', 'removed', '1');
    const html = render('/agents');
    expect(html).toMatch(/aria-selected="true"[^>]*>Stale</);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show removed</);
  });

  it('lets a param in the URL win over the remembered one', () => {
    writeViewPref('agents', 'view', 'tree');
    const html = render('/agents?view=list');
    expect(html).toMatch(/aria-selected="true"[^>]*>List</);
    expect(html).not.toContain('aria-label="Agent tree"');
  });
});
