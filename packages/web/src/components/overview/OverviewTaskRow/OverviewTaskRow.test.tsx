import type { OverviewAgent, OverviewTask } from '@awm/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { OverviewTaskRow } from './OverviewTaskRow';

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

describe('OverviewTaskRow', () => {
  it('shows key, linked title and bar; the needs-input chip links to the question; no project, quote or Answer', () => {
    const html = render(
      <OverviewTaskRow
        task={task({ key: 'AWM-12', openQuestions: 1 })}
        group="needs_input"
        question={question}
        now={NOW}
      />,
    );
    expect(html).toContain('AWM-12');
    expect(html).toContain('font-mono');
    expect(html).toContain('href="/projects/p1/tasks/t1?focus=question"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('w-[120px]');
    expect(html).toMatch(/<a [^>]*href="\/inbox\?question=q1"[^>]*>[\s\S]*needs input/);
    expect(html).not.toContain('Answer');
    expect(html).not.toContain('Should unmapped');
    expect(html).not.toContain('AgentWorkingManager');
    expect(html).not.toContain('worktree-ui');
  });

  it('omits the key when missing and the bar when there are no subtasks; plain chip without a question', () => {
    const html = render(
      <OverviewTaskRow
        task={task({ openQuestions: 1, subtaskCounts: { total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 } })}
        group="needs_input"
        now={NOW}
      />,
    );
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('role="progressbar"');
    expect(html).toContain('needs input');
    expect(html).not.toContain('/inbox');
  });

  it('shows the bar on every group', () => {
    for (const group of ['in_progress', 'in_review', 'blocked'] as const) {
      const html = render(<OverviewTaskRow task={task()} group={group} now={NOW} />);
      expect(html).toContain('3 / 5');
      expect(html).not.toContain('agent idle');
    }
  });

  it('flags an idle assignee with the amber "agent idle" chip on blocked rows only', () => {
    const idle = agent({ name: 'reviewer', lastSeenAt: at(38 * MIN) });
    const html = render(
      <OverviewTaskRow task={task({ status: 'blocked', assignedAgent: idle })} group="blocked" now={NOW} />,
    );
    expect(html).toMatch(
      /<span class="[^"]*bg-amber-chip[^"]*font-semibold[^"]*"[^>]*data-tip="reviewer has not called the server for 38m"[^>]*><svg/,
    );
    expect(
      render(<OverviewTaskRow task={task({ assignedAgent: idle })} group="in_progress" now={NOW} />),
    ).not.toContain('agent idle');
  });

  it('shows at most one Alert per row: orphaned beats needs input beats agent idle, then the PR rollup chip', () => {
    const both = render(
      <OverviewTaskRow
        task={task({ openQuestions: 1, orphaned: true })}
        group="needs_input"
        question={question}
        now={NOW}
      />,
    );
    expect(both).toContain('orphaned');
    expect(both).not.toContain('needs input');
    const input = render(
      <OverviewTaskRow task={task({ openQuestions: 1 })} group="needs_input" question={question} now={NOW} />,
    );
    expect(input).toContain('needs input');
    expect(input).not.toContain('orphaned');
    const idle = agent({ lastSeenAt: at(38 * MIN) });
    const blocked = render(
      <OverviewTaskRow
        task={task({ status: 'blocked', orphaned: true, assignedAgent: idle })}
        group="blocked"
        now={NOW}
      />,
    );
    expect(blocked).toContain('orphaned');
    expect(blocked).not.toContain('agent idle');
    const pr = render(
      <OverviewTaskRow task={task({ prCount: 1, prState: 'open', prChecks: null })} group="in_progress" now={NOW} />,
    );
    expect(pr).toContain('open');
  });
});
