import type { ReactElement } from 'react';
import type { OverviewAgent, OverviewTask } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { OverviewTaskList } from './OverviewTaskList';

const NOW = Date.parse('2026-10-08T12:00:00Z');

const MIN = 60_000;

const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function agent(over: Partial<OverviewAgent> = {}): OverviewAgent {
  return {
    id: 'a1',
    name: 'worktree-ui',
    projectId: 'p1',
    sessionLabel: null,
    role: null,
    registeredAt: at(60 * MIN),
    lastSeenAt: at(5_000),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    projectName: 'AgentWorkingManager',
    ...over,
  };
}

function task(over: Partial<OverviewTask> = {}): OverviewTask {
  return {
    id: 't1',
    projectId: 'p1',
    projectName: 'AgentWorkingManager',
    title: 'GitHub import: map labels to templates',
    status: 'in_progress',
    openQuestions: 0,
    labels: [],
    assignedAgentId: 'a1',
    assignedAgent: agent(),
    subtaskCounts: { total: 5, todo: 2, in_progress: 0, done: 3, blocked: 0 },
    blockedBy: [],
    isReady: true,
    orphaned: false,
    updatedAt: at(4 * MIN),
    ...over,
  } as OverviewTask;
}

const question = {
  id: 'q1',
  question: 'Should unmapped labels be skipped?',
  askedByName: 'worktree-ui',
  askedByAgentId: 'a1',
  createdAt: at(4 * MIN),
};

const render = (node: ReactElement) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

describe('OverviewTaskList', () => {
  it('renders the coloured heading with the count and the section anchor, nothing when empty', () => {
    const html = render(
      <OverviewTaskList group="blocked" tasks={[task({ status: 'blocked' }), task({ id: 't2', status: 'blocked' })]} now={NOW} />,
    );
    expect(html).toContain('id="blocked"');
    expect(html).toContain('Blocked · 2');
    expect(html).toContain('text-amber-text');
    expect(render(<OverviewTaskList group="in_progress" tasks={[]} now={NOW} />)).toBe('');
  });

  it('resolves the asker of a needs-input row among the overview agents', () => {
    const questions = new Map([['t1', question]]);
    const agents = new Map([['a1', agent({ name: 'asker', lastSeenAt: at(40 * MIN) })]]);
    const html = render(
      <OverviewTaskList group="needs_input" tasks={[task({ openQuestions: 1 })]} questions={questions} agentsById={agents} now={NOW} />,
    );
    expect(html).toContain('id="needs-input"');
    expect(html).toContain('Needs input · 1');
    expect(html).toContain('asker · 4m');
    expect(html).toContain('aria-label="Idle"');
  });
});
