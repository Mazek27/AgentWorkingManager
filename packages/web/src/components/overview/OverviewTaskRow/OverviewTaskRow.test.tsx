import type { ReactElement } from 'react';
import type { OverviewAgent, OverviewTask } from '@awm/shared';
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


describe('OverviewTaskRow', () => {
  it('quotes the question and links "Answer" to the Inbox only on needs-input rows', () => {
    const html = render(<OverviewTaskRow task={task({ openQuestions: 1 })} group="needs_input" question={question} now={NOW} />);
    expect(html).toContain('“Should unmapped labels be skipped?”');
    expect(html).toContain('href="/inbox?question=q1"');
    expect(html).toContain('>Answer<');
    expect(html).toContain('href="/projects/p1/tasks/t1?focus=question"');
    expect(html).toContain('worktree-ui · 4m');
    expect(html).not.toContain('role="progressbar"');
  });

  it('shows a 140px progress bar and the assignee age on in-progress rows, no Answer button', () => {
    const html = render(<OverviewTaskRow task={task()} group="in_progress" now={NOW} />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('w-[140px]');
    expect(html).toContain('3 / 5');
    expect(html).toContain('worktree-ui · now');
    expect(html).not.toContain('Answer');
    expect(html).not.toContain('agent idle');
  });

  it('flags an idle assignee with the amber "agent idle" chip on blocked rows', () => {
    const idle = agent({ name: 'reviewer', lastSeenAt: at(38 * MIN) });
    const html = render(
      <OverviewTaskRow task={task({ status: 'blocked', assignedAgent: idle, subtaskCounts: { total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 } })} group="blocked" now={NOW} />,
    );
    expect(html).toContain('agent idle');
    // The shared AgentIdleBadge (Alert family: amber tint, 600, pause icon).
    expect(html).toMatch(/<span class="[^"]*bg-amber-chip[^"]*font-semibold[^"]*"[^>]*data-tip="reviewer has not called the server for 38m"[^>]*><svg/);
    expect(html).toContain('reviewer · 38m');
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('Answer');
  });

  it('names an unknown asker without a dot and keeps the orphaned chip', () => {
    const html = render(
      <OverviewTaskRow
        task={task({ openQuestions: 1, orphaned: true })}
        group="needs_input"
        question={{ ...question, askedByName: 'ghost' }}
        agent={null}
        now={NOW}
      />,
    );
    expect(html).toContain('ghost · 4m');
    expect(html).not.toContain('aria-label="Live"');
    // The shared OrphanedPill (Alert family: red tint, 600, dashed-circle icon), named after the assignee.
    expect(html).toMatch(/<span class="[^"]*bg-red-bg[^"]*font-semibold[^"]*"[^>]*data-tip="worktree-ui stopped responding; another agent may claim this task."[^>]*><svg[^]*?<\/svg>orphaned</);
    expect(render(<OverviewTaskRow task={task()} group="in_progress" now={NOW} />)).not.toContain('orphaned');
  });

  it('shows at most one Alert per row: orphaned beats needs input beats agent idle, then the PR rollup chip', () => {
    const both = render(<OverviewTaskRow task={task({ openQuestions: 1, orphaned: true })} group="needs_input" question={question} now={NOW} />);
    expect(both).toContain('orphaned');
    expect(both).not.toContain('needs input');
    const input = render(<OverviewTaskRow task={task({ openQuestions: 1 })} group="needs_input" question={question} now={NOW} />);
    expect(input).toContain('needs input');
    expect(input).not.toContain('orphaned');
    const idle = agent({ lastSeenAt: at(38 * MIN) });
    const blocked = render(<OverviewTaskRow task={task({ status: 'blocked', orphaned: true, assignedAgent: idle })} group="blocked" now={NOW} />);
    expect(blocked).toContain('orphaned');
    expect(blocked).not.toContain('agent idle');
    const pr = render(<OverviewTaskRow task={task({ prCount: 1, prState: 'open', prChecks: null })} group="in_progress" now={NOW} />);
    expect(pr).toContain('open');
  });
});
