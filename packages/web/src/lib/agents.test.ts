import { describe, expect, it } from 'vitest';
import {
  AGENT_FILTERS,
  agentRowState,
  agentsLine,
  agentsSummary,
  filterAgents,
  filterCounts,
  groupByProject,
  lastActiveAt,
  sessionDuration,
  sortAgentRows,
  staleLast,
  sessionDurationMs,
} from './agents';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (name: string, seenAgo: number, extra: Partial<{ staleAt: string | null; registeredAt: string; projectId: string }> = {}) => ({
  id: `id-${name}`,
  name,
  projectId: 'p1',
  sessionLabel: null,
  registeredAt: at(2 * 60 * MIN),
  lastSeenAt: at(seenAgo),
  staleAt: null as string | null,
  ...extra,
});

const live = agent('main', 10_000);
const idle = agent('reviewer', 38 * MIN);
const stale = agent('ci-fixer', 2 * 24 * 60 * MIN, { staleAt: at(2 * 24 * 60 * MIN - 15 * MIN) });

describe('agentRowState', () => {
  it('derives live / idle / stale like the dot and lets waiting beat idle and live', () => {
    expect(agentRowState(live, false, NOW)).toBe('live');
    expect(agentRowState(idle, false, NOW)).toBe('idle');
    expect(agentRowState(stale, false, NOW)).toBe('stale');
    expect(agentRowState(idle, true, NOW)).toBe('waiting');
    expect(agentRowState(live, true, NOW)).toBe('waiting');
  });

  it('never turns a stale agent into waiting and accepts counts or question lists', () => {
    expect(agentRowState(stale, true, NOW)).toBe('stale');
    expect(agentRowState(idle, 2, NOW)).toBe('waiting');
    expect(agentRowState(idle, 0, NOW)).toBe('idle');
    expect(agentRowState(idle, [{ id: 'q' }], NOW)).toBe('waiting');
    expect(agentRowState(idle, [], NOW)).toBe('idle');
    expect(agentRowState(idle, null, NOW)).toBe('idle');
  });
});

describe('sessionDuration', () => {
  it('runs since registration while live and reads ended otherwise', () => {
    expect(sessionDurationMs(live, NOW)).toBe(2 * 60 * MIN);
    expect(sessionDuration(live, NOW)).toBe('2h 00m');
    expect(sessionDuration({ ...live, registeredAt: at(72 * MIN) }, NOW)).toBe('1h 12m');
    expect(sessionDurationMs(idle, NOW)).toBeNull();
    expect(sessionDuration(idle, NOW)).toBe('ended');
    expect(sessionDuration(stale, NOW)).toBe('ended');
  });

  it('never goes negative and treats an unparseable registration as ended', () => {
    expect(sessionDurationMs({ ...live, registeredAt: at(-5 * MIN) }, NOW)).toBe(0);
    expect(sessionDuration({ ...live, registeredAt: 'nope' }, NOW)).toBe('ended');
  });
});

describe('filterCounts / filterAgents', () => {
  const all = [live, idle, stale, agent('worktree-ui', 30_000), agent('docs-writer', 5 * MIN)];

  it('counts per filter, live + idle + stale summing to all', () => {
    expect(filterCounts(all, NOW)).toEqual({ all: 5, live: 2, idle: 2, stale: 1 });
    expect(filterCounts([], NOW)).toEqual({ all: 0, live: 0, idle: 0, stale: 0 });
    expect(AGENT_FILTERS.map((f) => f.id)).toEqual(['all', 'live', 'idle', 'stale']);
  });

  it('filters by the same rule', () => {
    expect(filterAgents(all, 'all', NOW)).toHaveLength(5);
    expect(filterAgents(all, 'live', NOW).map((a) => a.name)).toEqual(['main', 'worktree-ui']);
    expect(filterAgents(all, 'idle', NOW).map((a) => a.name)).toEqual(['reviewer', 'docs-writer']);
    expect(filterAgents(all, 'stale', NOW).map((a) => a.name)).toEqual(['ci-fixer']);
  });
});

describe('groupByProject', () => {
  it('groups agents by projectId keeping input order', () => {
    const grouped = groupByProject([live, agent('b', 0, { projectId: 'p2' }), idle]);
    expect([...grouped.keys()]).toEqual(['p1', 'p2']);
    expect(grouped.get('p1')?.map((a) => a.name)).toEqual(['main', 'reviewer']);
    expect(grouped.get('p2')?.map((a) => a.name)).toEqual(['b']);
    expect(groupByProject([]).size).toBe(0);
  });
});

describe('lastActiveAt', () => {
  it('is the later of the project update and the agents last seen', () => {
    const project = { updatedAt: at(60 * MIN) };
    expect(lastActiveAt(project, [idle, live])).toBe(live.lastSeenAt);
    expect(lastActiveAt(project, [idle])).toBe(idle.lastSeenAt);
    expect(lastActiveAt({ updatedAt: at(0) }, [idle, live])).toBe(at(0));
    expect(lastActiveAt(project, [])).toBe(project.updatedAt);
  });

  it('ignores unparseable agent timestamps', () => {
    const project = { updatedAt: at(60 * MIN) };
    expect(lastActiveAt(project, [{ lastSeenAt: 'nope' }])).toBe(project.updatedAt);
    expect(lastActiveAt({ updatedAt: 'nope' }, [idle])).toBe(idle.lastSeenAt);
  });
});

describe('agentsLine', () => {
  it('lists live agents, else idle agents, else says nobody is connected', () => {
    expect(agentsLine([live, agent('worktree-ui', 20_000), idle], NOW)).toBe('main, worktree-ui live');
    expect(agentsLine([idle, stale], NOW)).toBe('reviewer idle');
    expect(agentsLine([stale], NOW)).toBe('No agents connected');
    expect(agentsLine([], NOW)).toBe('No agents connected');
  });

  it('exposes the state and names for the dot colour', () => {
    expect(agentsSummary([live, idle], NOW)).toEqual({ state: 'live', names: ['main'], text: 'main live' });
    expect(agentsSummary([idle], NOW)).toEqual({ state: 'idle', names: ['reviewer'], text: 'reviewer idle' });
    expect(agentsSummary([], NOW)).toEqual({ state: 'none', names: [], text: 'No agents connected' });
  });
});

describe('staleLast', () => {
  it('moves stale agents to the end and keeps the order otherwise', () => {
    const list = [
      { id: 'a', staleAt: '2026-10-08T10:00:00Z' },
      { id: 'b', staleAt: null },
      { id: 'c', staleAt: '2026-10-08T11:00:00Z' },
      { id: 'd', staleAt: null },
    ];
    expect(staleLast(list).map((a) => a.id)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('sortAgentRows', () => {
  const row = (name: string, state: 'waiting' | 'live' | 'idle' | 'stale', lastSeenAt: string) => ({ state, agent: { name, lastSeenAt } });
  it('orders waiting, live, idle, stale; newest seen first, then by name', () => {
    const rows = [
      row('z', 'stale', '2026-10-08T12:00:00Z'),
      row('b', 'live', '2026-10-08T10:00:00Z'),
      row('a', 'live', '2026-10-08T10:00:00Z'),
      row('c', 'live', '2026-10-08T11:00:00Z'),
      row('w', 'waiting', '2026-10-08T01:00:00Z'),
      row('i', 'idle', '2026-10-08T09:00:00Z'),
    ];
    expect(sortAgentRows(rows).map((r) => r.agent.name)).toEqual(['w', 'c', 'a', 'b', 'i', 'z']);
  });
});
