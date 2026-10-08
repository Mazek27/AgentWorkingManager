import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { OverviewAgent, OverviewTask } from '@awm/shared';
import { AgentsAside } from './AgentsAside';
import { StatTiles } from './StatTiles';
import { TaskRow } from './TaskRow';
import { TaskRowList } from './TaskRowList';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function agent(over: Partial<OverviewAgent> = {}): OverviewAgent {
  return {
    id: 'a1',
    name: 'worktree-ui',
    projectId: 'p1',
    sessionLabel: null,
    registeredAt: at(60 * MIN),
    lastSeenAt: at(5_000),
    staleAt: null,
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

describe('TaskRow', () => {
  it('quotes the question and links "Answer" to the Inbox only on needs-input rows', () => {
    const html = render(<TaskRow task={task({ openQuestions: 1 })} group="needs_input" question={question} now={NOW} />);
    expect(html).toContain('“Should unmapped labels be skipped?”');
    expect(html).toContain('href="/inbox?question=q1"');
    expect(html).toContain('>Answer<');
    expect(html).toContain('href="/projects/p1/tasks/t1?focus=question"');
    expect(html).toContain('worktree-ui · 4m');
    expect(html).not.toContain('role="progressbar"');
  });

  it('shows a 140px progress bar and the assignee age on in-progress rows, no Answer button', () => {
    const html = render(<TaskRow task={task()} group="in_progress" now={NOW} />);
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
      <TaskRow task={task({ status: 'blocked', assignedAgent: idle, subtaskCounts: { total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 } })} group="blocked" now={NOW} />,
    );
    expect(html).toContain('agent idle');
    expect(html).toContain('bg-amber-chip');
    expect(html).toContain('reviewer · 38m');
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('Answer');
  });

  it('names an unknown asker without a dot and keeps the orphaned chip', () => {
    const html = render(
      <TaskRow
        task={task({ openQuestions: 1, orphaned: true })}
        group="needs_input"
        question={{ ...question, askedByName: 'ghost' }}
        agent={null}
        now={NOW}
      />,
    );
    expect(html).toContain('ghost · 4m');
    expect(html).not.toContain('title="Live"');
    expect(html).toContain('orphaned');
  });
});

describe('TaskRowList', () => {
  it('renders the coloured heading with the count and the section anchor, nothing when empty', () => {
    const html = render(
      <TaskRowList group="blocked" tasks={[task({ status: 'blocked' }), task({ id: 't2', status: 'blocked' })]} now={NOW} />,
    );
    expect(html).toContain('id="blocked"');
    expect(html).toContain('Blocked · 2');
    expect(html).toContain('text-amber-text');
    expect(render(<TaskRowList group="in_progress" tasks={[]} now={NOW} />)).toBe('');
  });

  it('resolves the asker of a needs-input row among the overview agents', () => {
    const questions = new Map([['t1', question]]);
    const agents = new Map([['a1', agent({ name: 'asker', lastSeenAt: at(40 * MIN) })]]);
    const html = render(
      <TaskRowList group="needs_input" tasks={[task({ openQuestions: 1 })]} questions={questions} agentsById={agents} now={NOW} />,
    );
    expect(html).toContain('id="needs-input"');
    expect(html).toContain('Needs input · 1');
    expect(html).toContain('asker · 4m');
    expect(html).toContain('title="Idle"');
  });
});

describe('StatTiles', () => {
  it('links the four tiles to the Inbox, the anchors and the Agents page', () => {
    const html = render(<StatTiles counts={{ needsInput: 3, blocked: 1, inProgress: 3, agentsLive: 1 }} />);
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('href="/#blocked"');
    expect(html).toContain('href="/#progress"');
    expect(html).toContain('href="/agents"');
    expect(html).toContain('need your input');
    expect(html).toContain('agent live');
  });
});

describe('AgentsAside', () => {
  it('lists agents with their project, current task or waiting state, and the All agents link', () => {
    const live = agent();
    const waiting = agent({ id: 'a2', name: 'reviewer' });
    const idle = agent({ id: 'a3', name: 'docs-writer', projectName: 'docs-site', lastSeenAt: at(22 * MIN) });
    const taskOf = new Map([
      ['a1', task()],
      ['a3', task({ id: 't3', title: 'Document webhook signing' })],
    ]);
    const html = render(
      <AgentsAside agents={[live, waiting, idle]} taskOf={taskOf} questionsByAgent={new Map([['a2', [question]]])} now={NOW} />,
    );
    expect(html).toContain('href="/agents"');
    expect(html).toContain('All agents');
    expect(html).toContain('docs-site');
    expect(html).toContain('GitHub import: map labels to templates');
    expect(html).toContain('Waiting on your answer');
    expect(html).toContain('text-purple-text');
    expect(html).toContain('Idle 22m · Document webhook signing');
    expect(html).toContain('bg-amber');
  });

  it('says so when no agent is connected', () => {
    expect(render(<AgentsAside agents={[]} taskOf={new Map()} now={NOW} />)).toContain('No agents connected.');
  });
});
