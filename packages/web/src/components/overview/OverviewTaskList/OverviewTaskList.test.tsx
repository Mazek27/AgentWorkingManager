import type { OverviewAgent, OverviewTask } from '@awm/shared';
import type { ReactElement } from 'react';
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
    description: null,
    registeredAt: at(60 * MIN),
    lastSeenAt: at(5_000),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    parentAgentId: null,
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
  it('renders the heading with the count and the section anchor, nothing when empty', () => {
    const html = render(
      <OverviewTaskList
        group="blocked"
        tasks={[task({ status: 'blocked' }), task({ id: 't2', status: 'blocked' })]}
        now={NOW}
      />,
    );
    expect(html).toContain('id="blocked"');
    expect(html).toContain('Blocked · 2');
    expect(html).toContain('text-base');
    expect(html).not.toContain('text-purple-text');
    expect(render(<OverviewTaskList group="in_progress" tasks={[]} now={NOW} />)).toBe('');
  });

  it('colours the needs-input heading purple and links the chip to the question', () => {
    const questions = new Map([['t1', question]]);
    const html = render(
      <OverviewTaskList group="needs_input" tasks={[task({ openQuestions: 1 })]} questions={questions} now={NOW} />,
    );
    expect(html).toContain('id="needs-input"');
    expect(html).toContain('Needs input · 1');
    expect(html).toContain('text-purple-text');
    expect(html).toContain('href="/inbox?question=q1"');
  });
});
