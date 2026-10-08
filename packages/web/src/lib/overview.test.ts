import { describe, expect, it } from 'vitest';
import type { Overview } from '@awm/shared';
import {
  agentLine,
  currentTaskByAgent,
  groupOverviewTasks,
  overviewTileCounts,
  shortAgo,
  tileLabels,
  visibleAgents,
} from './overview';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (seenAgo: number, staleAt: string | null = null) => ({ lastSeenAt: at(seenAgo), staleAt });

describe('agentLine', () => {
  const task = { title: 'GitHub import: label mapping' };

  it('says the agent is waiting whenever it has an open question', () => {
    expect(agentLine(agent(5_000), task, true, NOW)).toBe('Waiting on your answer');
    expect(agentLine(agent(40 * MIN), task, 1, NOW)).toBe('Waiting on your answer');
    expect(agentLine(agent(40 * MIN), null, [{ id: 'q' }], NOW)).toBe('Waiting on your answer');
  });

  it('shows the task title for a live agent and the idle time for an idle one', () => {
    expect(agentLine(agent(5_000), task, false, NOW)).toBe('GitHub import: label mapping');
    expect(agentLine(agent(38 * MIN), task, 0, NOW)).toBe('Idle 38m · GitHub import: label mapping');
    expect(agentLine(agent(5_000), null, false, NOW)).toBe('');
    expect(agentLine(agent(3 * MIN), undefined, false, NOW)).toBe('Idle 3m');
  });

  it('marks a stale agent since its stale mark and never as waiting', () => {
    const stale = agent(3 * 24 * 60 * MIN, at(2 * 24 * 60 * MIN));
    expect(agentLine(stale, task, true, NOW)).toBe('Stale 2d 00h · GitHub import: label mapping');
    expect(agentLine(stale, null, false, NOW)).toBe('Stale 2d 00h');
  });
});

describe('overviewTileCounts', () => {
  const task = (status: 'todo' | 'in_progress' | 'blocked' | 'done', openQuestions: number) => ({ status, openQuestions });

  it('counts tasks by overview group and agents by live state', () => {
    const overview = {
      tasks: [
        task('in_progress', 2),
        task('blocked', 1),
        task('blocked', 0),
        task('in_progress', 0),
        task('in_progress', 0),
        task('todo', 0),
      ],
      agents: [agent(5_000), agent(30_000), agent(10 * MIN), agent(5_000, at(MIN))],
    } as unknown as Pick<Overview, 'tasks' | 'agents'>;
    expect(overviewTileCounts(overview, NOW)).toEqual({ needsInput: 2, blocked: 1, inProgress: 2, agentsLive: 2 });
  });

  it('is all zeros for an empty overview', () => {
    expect(overviewTileCounts({ tasks: [], agents: [] }, NOW)).toEqual({ needsInput: 0, blocked: 0, inProgress: 0, agentsLive: 0 });
  });
});

describe('tileLabels', () => {
  it('agrees in number with the counts', () => {
    expect(tileLabels({ needsInput: 3, blocked: 1, inProgress: 3, agentsLive: 2 })).toEqual({
      needsInput: 'need your input',
      blocked: 'blocked',
      inProgress: 'in progress',
      agentsLive: 'agents live',
    });
    expect(tileLabels({ needsInput: 1, blocked: 0, inProgress: 0, agentsLive: 1 })).toMatchObject({
      needsInput: 'needs your input',
      agentsLive: 'agent live',
    });
    expect(tileLabels({ needsInput: 0, blocked: 0, inProgress: 0, agentsLive: 0 })).toMatchObject({
      needsInput: 'need your input',
      agentsLive: 'agents live',
    });
  });
});

describe('shortAgo', () => {
  it('is "now" under a minute, then the compact age without " ago"', () => {
    expect(shortAgo(at(5_000), NOW)).toBe('now');
    expect(shortAgo(at(59_000), NOW)).toBe('now');
    expect(shortAgo(at(4 * MIN), NOW)).toBe('4m');
    expect(shortAgo(at(38 * MIN), NOW)).toBe('38m');
    expect(shortAgo(at(3 * 60 * MIN), NOW)).toBe('3h');
    expect(shortAgo(at(2 * 24 * 60 * MIN), NOW)).toBe('2d');
    expect(shortAgo('garbage', NOW)).toBe('');
  });
});

describe('groupOverviewTasks', () => {
  it('buckets tasks into every group in display order, open questions first', () => {
    const tasks = [
      { id: 'a', status: 'blocked', openQuestions: 1 },
      { id: 'b', status: 'in_progress', openQuestions: 0 },
      { id: 'c', status: 'blocked', openQuestions: 0 },
      { id: 'd', status: 'todo', openQuestions: 0 },
      { id: 'e', status: 'done', openQuestions: 0 },
    ] as const;
    const groups = groupOverviewTasks(tasks);
    expect([...groups.keys()]).toEqual(['needs_input', 'blocked', 'in_progress']);
    expect(groups.get('needs_input')!.map((t) => t.id)).toEqual(['a']);
    expect(groups.get('blocked')!.map((t) => t.id)).toEqual(['c']);
    expect(groups.get('in_progress')!.map((t) => t.id)).toEqual(['b']);
  });

  it('keeps every group, empty, for no tasks', () => {
    expect([...groupOverviewTasks([]).values()]).toEqual([[], [], []]);
  });
});

describe('currentTaskByAgent', () => {
  it('prefers an in-progress task over an earlier blocked one and skips unassigned tasks', () => {
    const tasks = [
      { id: 'blocked', status: 'blocked', assignedAgentId: 'a1' },
      { id: 'running', status: 'in_progress', assignedAgentId: 'a1' },
      { id: 'later', status: 'in_progress', assignedAgentId: 'a1' },
      { id: 'other', status: 'blocked', assignedAgentId: 'a2' },
      { id: 'free', status: 'in_progress', assignedAgentId: null },
    ] as const;
    const taskOf = currentTaskByAgent(tasks);
    expect(taskOf.get('a1')?.id).toBe('running');
    expect(taskOf.get('a2')?.id).toBe('other');
    expect(taskOf.size).toBe(2);
  });
});

describe('visibleAgents', () => {
  it('keeps live agents and task holders, fading idle or stale agents without a task', () => {
    const agents = [
      { id: 'live', ...agent(5_000) },
      { id: 'idle-with-task', ...agent(40 * MIN) },
      { id: 'idle-free', ...agent(40 * MIN) },
      { id: 'stale-with-task', ...agent(60 * MIN, at(30 * MIN)) },
      { id: 'stale-free', ...agent(60 * MIN, at(30 * MIN)) },
    ];
    const taskOf = new Map([
      ['idle-with-task', {}],
      ['stale-with-task', {}],
    ]);
    expect(visibleAgents(agents, taskOf, NOW).map((a) => a.id)).toEqual(['live', 'idle-with-task', 'stale-with-task']);
  });
});
