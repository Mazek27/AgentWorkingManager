import type { Agent, Question, ToolCall } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { AgentRowData } from '@/components/agents/AgentRow';
import type { AgentRowState } from '@/lib/agents/agents';
import { renderStatic } from '@/test/renderStatic';
import { AgentPreview, type AgentPreviewProps } from './AgentPreview';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = {
  id: 'a1',
  name: 'claude-code-d1c33c',
  projectId: 'p1',
  sessionLabel: null,
  role: 'planner',
  registeredAt: at(22 * 60_000),
  lastSeenAt: at(3_000),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
} as Agent;

const rowOf = (state: AgentRowState, over: Partial<Agent> = {}): AgentRowData => ({
  agent: { ...agent, ...over },
  projectName: 'AWM',
  state,
  task: null,
  question: null,
});

const task = {
  key: 'AWM-633',
  title: 'Orchestrate view-preference persistence',
  steps: ['Plan', 'Build', 'Run the subagents', 'Review', 'Ship'],
  current: 2,
};
const calls = [
  { id: 'c1', tool: 'Bash', summary: 'pnpm', ms: 1200, status: 'ok', at: at(1000) },
  { id: 'c2', tool: 'Edit', summary: 'tools.ts', ms: 40, status: 'ok', at: at(2000) },
] as ToolCall[];

const render = (props: Partial<AgentPreviewProps> & Pick<AgentPreviewProps, 'row'>) =>
  renderStatic(<AgentPreview now={NOW} traceOn {...props} />);

describe('AgentPreview hideHeader', () => {
  it('leaves out the name and role line but keeps the actions row', () => {
    const html = render({ row: rowOf('live'), task, onOpenTask: () => {}, hideHeader: true });
    expect(html).not.toContain('claude-code-d1c33c');
    expect(html).not.toContain('planner');
    expect(html).toContain('Open task');
    expect(render({ row: rowOf('live'), task })).toContain('planner');
  });
});

describe('AgentPreview', () => {
  it('shows what the agent says it is doing', () => {
    const html = renderStatic(
      <AgentPreview row={rowOf('live', { description: 'Moves the map to a canvas.' })} now={NOW} traceOn />,
    );
    expect(html).toContain('Moves the map to a canvas.');
  });

  it('live: task, step bar, current step, calls, Open task, controls, up and seen', () => {
    const html = render({
      row: rowOf('live'),
      task,
      toolCalls: calls,
      toolCount: 18,
      onOpenTask: () => {},
      controls: <button type="button">Pause</button>,
    });
    expect(html).toContain('AWM-633');
    expect(html).toContain('Orchestrate view-preference persistence');
    expect(html).toContain('aria-label="Step 3 of 5"');
    expect(html).toContain('step 3/5: Run the subagents');
    expect(html).toContain('Bash');
    expect(html).toContain('Used 18 tools');
    expect(html).toContain('Open task');
    expect(html).toContain('Pause');
    expect(html).toContain('up 22m');
    expect(html).toContain('seen');
  });

  it('idle: no session length (never `up ended`), only when it was last seen', () => {
    const html = render({ row: rowOf('idle', { lastSeenAt: at(5 * 60_000) }), task });
    expect(html).not.toContain('up ');
    expect(html).toContain('seen');
  });

  it('waiting: the open question with its options as buttons', () => {
    const question = {
      id: 'q1',
      question: 'Which sort should win?',
      options: ['URL param', 'Stored sort'],
    } as Question;
    const html = render({
      row: rowOf('waiting'),
      task,
      question,
      onAnswer: () => {},
      answerHref: '/inbox?question=q1',
    });
    expect(html).toContain('Which sort should win?');
    expect(html).toContain('URL param');
    expect(html).toContain('Stored sort');
    expect(html).toContain('href="/inbox?question=q1"');
  });

  it('orchestrator: children by cost with the branch total', () => {
    const html = render({
      row: rowOf('live'),
      task,
      branchCostUsd: 1.82,
      branch: [
        { id: 'k1', name: 'sub-ac956dfa', state: 'waiting', costUsd: 0.57 },
        { id: 'k2', name: 'sub-a94127c5', state: 'live', costUsd: 0.42 },
        { id: 'k3', name: 'sub-7f20bd31', state: 'idle', finished: true, costUsd: 0.1 },
      ],
    });
    expect(html).toContain('Branch');
    expect(html).toContain('4 agents · $1.82');
    expect(html).toContain('aria-label="Preview sub-ac956dfa, waiting on you"');
    expect(html).toContain('aria-label="Preview sub-7f20bd31, finished"');
    expect(html).toContain('$0.57');
  });

  it('stale: orphaned chip, stopped step and the Unassign button', () => {
    const html = render({
      row: rowOf('stale', { lastSeenAt: at(18 * 60_000) }),
      task: { ...task, current: 1, steps: ['A', 'Trim descriptions', 'C'], orphaned: true },
      toolCalls: calls,
      onOpenTask: () => {},
      onUnassign: () => {},
    });
    expect(html).toContain('orphaned');
    expect(html).toContain('Stopped at step 2/3: Trim descriptions');
    expect(html).toContain('Unassign the task');
    expect(html).toContain('Last calls');
  });

  it('running calls come first, newest first, and count as used', () => {
    const run = (toolUseId: string, summary: string) => ({ toolUseId, tool: 'Bash', summary, at: at(1_000) });
    const html = render({
      row: rowOf('live'),
      toolCalls: calls,
      running: [run('r1', 'older run'), run('r2', 'newer run')],
    });
    expect(html.indexOf('newer run')).toBeLessThan(html.indexOf('older run'));
    expect(html.indexOf('older run')).toBeLessThan(html.indexOf('data-status="ok"'));
    expect(html).toContain('data-status="running"');
    expect(html).toContain(`Used ${calls.length + 2} tools`);
  });

  it('trace off: a hint with a link to the project settings', () => {
    const html = render({ row: rowOf('live'), task, traceOn: false, toolCalls: calls });
    expect(html).toContain('does not record tool calls');
    expect(html).toContain('href="/projects/p1/settings"');
    expect(html).not.toContain('Bash');
  });

  it('finished: removed badge, handoff text, full bar and ran time', () => {
    const html = render({
      row: rowOf('idle', { removedAt: at(0), registeredAt: at(9 * 60_000 + 40_000) }),
      task,
      handoff: 'Inbox show/for and the List sort are remembered per browser.',
      ownCostUsd: 0.47,
      branchCostUsd: 0.57,
      branch: [{ id: 'k3', name: 'sub-7f20bd31', state: 'idle', finished: true, costUsd: 0.1 }],
    });
    expect(html).toContain('removed');
    expect(html).toContain('Handoff');
    expect(html).toContain('remembered per browser');
    expect(html).toContain('aria-label="All 5 steps done"');
    expect(html).toContain('ran 9m');
    expect(html).toContain('$0.47 own · $0.57 branch');
  });

  it('finished without a handoff: the task is not labelled as one', () => {
    const html = render({ row: rowOf('idle', { removedAt: at(0) }), task, handoff: null });
    expect(html).not.toContain('Handoff');
    expect(html).toContain('>Task</p>');
  });

  it('removed with an unfinished task: the stale view, no handoff, no controls', () => {
    const html = render({
      row: rowOf('stale', { removedAt: at(0) }),
      task: { ...task, current: 1, steps: ['A', 'B', 'C'], unfinished: true },
      handoff: 'Old text',
      onUnassign: () => {},
      controls: <span>controls-here</span>,
    });
    expect(html).not.toContain('Handoff');
    expect(html).not.toContain('Old text');
    expect(html).not.toContain('controls-here');
    expect(html).toContain('removed');
    expect(html).toContain('Stopped at step 2/3: B');
    expect(html).toContain('Unassign the task');
  });

  it('branch bars: own/branch split, no fill at zero cost; trace rows carry a result icon', () => {
    const html = render({
      row: rowOf('live'),
      task,
      ownCostUsd: 0.3,
      branchCostUsd: 1.2,
      toolCalls: [{ ...calls[0], status: 'error' }] as ToolCall[],
      branch: [
        { id: 'k1', name: 'sub-a', state: 'live', costUsd: 0.9 },
        { id: 'k2', name: 'sub-b', state: 'idle', costUsd: 0 },
      ],
    });
    expect(html).toContain('($0.30 own · $0.90 branch)');
    expect(html.match(/width:\d+%/g)).toEqual(['width:100%']);
    expect(html).toContain('aria-label="failed"');
  });
});
