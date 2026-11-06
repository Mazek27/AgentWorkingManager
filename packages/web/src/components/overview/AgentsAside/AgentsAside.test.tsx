import type { OverviewAgent, OverviewTask } from '@awm/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AgentsAside } from './AgentsAside';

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

describe('AgentsAside', () => {
  it('lists agents with state word, name and task key, the live count and the All agents link', () => {
    const live = agent();
    const waiting = agent({ id: 'a2', name: 'reviewer' });
    const idle = agent({ id: 'a3', name: 'docs-writer', lastSeenAt: at(22 * MIN) });
    const taskOf = new Map([
      ['a1', task({ number: 12, key: 'AWM-12' })],
      ['a3', task({ id: 't3', number: 7, key: 'AWM-7', title: 'Document webhook signing' })],
    ]);
    const html = render(
      <AgentsAside
        agents={[live, waiting, idle]}
        taskOf={taskOf}
        questionsByAgent={new Map([['a2', [question]]])}
        now={NOW}
      />,
    );
    expect(html).toContain('href="/agents"');
    expect(html).toContain('All agents');
    expect(html).toContain('1 live');
    expect(html).toContain('Live');
    expect(html).toContain('Idle');
    expect(html).toContain('Waiting on you');
    expect(html).toContain('text-purple-text');
    expect(html).toContain('text-amber-text');
    expect(html).toContain('AWM-12');
    expect(html).toContain('AWM-7');
    expect(html).not.toContain('AgentWorkingManager');
  });

  it('falls back to #N without a task key and mutes a stale name', () => {
    const stale = agent({ staleAt: at(60 * MIN), lastSeenAt: at(90 * MIN) });
    const html = render(<AgentsAside agents={[stale]} taskOf={new Map([['a1', task({ number: 3 })]])} now={NOW} />);
    expect(html).toContain('#3');
    expect(html).toContain('Stale');
    expect(html).toContain('0 live');
    expect(html).toContain('text-muted');
  });

  it('says so when no agent is connected', () => {
    expect(render(<AgentsAside agents={[]} taskOf={new Map()} now={NOW} />)).toContain('No agents connected.');
  });
});
