import type { Agent } from '@awm/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { keys } from './keys';
import { installAgentPatching, patchAgentCaches, patchAgentsIn, patchTimelineLanes } from './patchAgents';

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  name: 'agent',
  projectId: 'p',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:10.000Z',
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
  ...over,
});
const fresh = agent({ lastSeenAt: '2026-01-01T00:05:00.000Z' });
const byId = (...a: Agent[]) => new Map(a.map((x) => [x.id, x]));
const row = (id: string, a: Agent | null, over: Record<string, unknown> = {}) => ({
  id,
  status: 'in_progress',
  assignedAgent: a,
  orphaned: false,
  ...over,
});
type Row = ReturnType<typeof row>;

describe('patchAgentsIn', () => {
  it('patches the assignee of an array of rows and keeps untouched rows by reference', () => {
    const other = row('t2', agent({ id: 'a2' }));
    const rows = [row('t1', agent()), other, row('t3', null)];
    const out = patchAgentsIn(rows, byId(fresh));
    expect(out[0]!.assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    expect(out[1]).toBe(other);
    expect(out[2]).toBe(rows[2]);
  });

  it('returns the same reference when nothing changed', () => {
    const data = { items: [row('t1', agent())], nextCursor: null };
    expect(patchAgentsIn(data, byId(agent()))).toBe(data);
    expect(patchAgentsIn(data, byId(agent({ id: 'zzz', lastSeenAt: '2030-01-01T00:00:00.000Z' })))).toBe(data);
  });

  it('handles paged items, infinite pages, a single task, the overview and workers', () => {
    const paged = { items: [row('t1', agent())] };
    expect(patchAgentsIn(paged, byId(fresh)).items[0]!.assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    const infinite = { pages: [paged, { items: [row('t2', agent())] }], pageParams: [null, 'c'] };
    const inf = patchAgentsIn(infinite, byId(fresh));
    expect(inf.pages[1]!.items[0]!.assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    expect(inf.pageParams).toBe(infinite.pageParams);
    expect(patchAgentsIn(row('t1', agent()), byId(fresh)).assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    const overview = { agents: [{ ...agent(), projectName: 'P' }], tasks: [row('t1', agent())], throughput: [] };
    const ov = patchAgentsIn(overview, byId(fresh));
    expect(ov.agents[0]!.lastSeenAt).toBe(fresh.lastSeenAt);
    expect(ov.agents[0]!.projectName).toBe('P');
    expect(ov.tasks[0]!.assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    expect(ov.throughput).toBe(overview.throughput);
    const workers = [{ agent: agent(), host: 'h' }];
    expect(patchAgentsIn(workers, byId(fresh))[0]!.agent.lastSeenAt).toBe(fresh.lastSeenAt);
  });

  it('copies staleAt / pause / stop fields and recomputes orphaned', () => {
    const stale = agent({
      staleAt: '2026-01-01T00:20:00.000Z',
      pausedAt: '2026-01-01T00:21:00.000Z',
      pauseReason: 'x',
      stopRequestedAt: '2026-01-01T00:22:00.000Z',
    });
    const out = patchAgentsIn(row('t1', agent()), byId(stale));
    expect(out.assignedAgent).toMatchObject({
      staleAt: stale.staleAt,
      pausedAt: stale.pausedAt,
      pauseReason: 'x',
      stopRequestedAt: stale.stopRequestedAt,
    });
    expect(out.orphaned).toBe(true);
    const back = patchAgentsIn(out, byId(fresh));
    expect(back.assignedAgent!.staleAt).toBeNull();
    expect(back.orphaned).toBe(false);
  });

  it('patches a slim view=card assignee (TaskAgentRef) and keeps its shape', () => {
    const slim = { id: 'a1', name: 'agent', lastSeenAt: '2026-01-01T00:00:10.000Z', staleAt: null };
    const rows = [{ id: 't1', status: 'in_progress', assignedAgent: slim, orphaned: false }];
    const stale = agent({
      lastSeenAt: '2026-01-01T00:05:00.000Z',
      staleAt: '2026-01-01T00:20:00.000Z',
      pausedAt: '2026-01-01T00:04:00.000Z',
    });
    const next = patchAgentsIn(rows, byId(stale));
    expect(next[0]!.assignedAgent).toEqual({ ...slim, lastSeenAt: stale.lastSeenAt, staleAt: stale.staleAt });
    expect(next[0]!.orphaned).toBe(true);
  });

  it('does not roll a newer heartbeat back to an older list', () => {
    const rows = [row('t1', agent({ lastSeenAt: '2026-01-01T01:00:00.000Z' }))];
    expect(patchAgentsIn(rows, byId(fresh))).toBe(rows);
  });
});

describe('patchTimelineLanes', () => {
  const lane = (agentId: string | null, lastSeenAt: string | null) => ({
    agentId,
    name: 'x',
    live: true,
    lastSeenAt,
    staleAt: null,
    eventCount: 1,
    sessions: [],
    markers: [],
  });

  it('copies a newer lastSeenAt / staleAt into the agent lanes, never rolls back, keeps the rest', () => {
    const tl = { from: 'f', lanes: [lane(fresh.id, agent().lastSeenAt), lane(null, null), lane('other', null)] };
    const out = patchTimelineLanes(tl, byId(fresh));
    expect(out.lanes[0]).toMatchObject({ lastSeenAt: fresh.lastSeenAt, staleAt: fresh.staleAt });
    expect(out.lanes[1]).toBe(tl.lanes[1]);
    expect(out.lanes[2]).toBe(tl.lanes[2]);
    expect(out.from).toBe('f');
    expect(patchTimelineLanes(out, byId(fresh))).toBe(out);
    const newer = { lanes: [lane(fresh.id, '2999-01-01T00:00:00.000Z')] };
    expect(patchTimelineLanes(newer, byId(fresh))).toBe(newer);
  });
});

describe('patchAgentCaches', () => {
  it('patches every embedding family, skips the index, keeps dataUpdatedAt', () => {
    const qc = new QueryClient();
    const pagesKey = keys.taskPages('p', { limit: 10 } as never);
    qc.setQueryData(keys.tasks('p'), [row('t1', agent())]);
    qc.setQueryData(pagesKey, { pages: [{ items: [row('t1', agent())] }], pageParams: [null] });
    qc.setQueryData(keys.sprintPlan('p', 's', 'todo'), [row('t1', agent())]);
    qc.setQueryData(keys.milestoneTasks('p', 'm'), { pages: [{ items: [row('t1', agent())] }], pageParams: [null] });
    qc.setQueryData(keys.task('t1'), row('t1', agent()));
    qc.setQueryData(keys.overview(), { agents: [], tasks: [row('t1', agent())], throughput: [] });
    qc.setQueryData(keys.workers('p'), [{ agent: agent() }]);
    qc.setQueryData(keys.taskIndex('p', false), [{ id: 't1', assignedAgent: agent() }]);
    qc.setQueryData(keys.timelineFor('p', 'today'), {
      lanes: [{ agentId: fresh.id, lastSeenAt: agent().lastSeenAt, staleAt: null, sessions: [] }],
    });
    const before = qc.getQueryState(keys.tasks('p'))!.dataUpdatedAt;
    patchAgentCaches(qc, [fresh]);
    const seen = (k: readonly unknown[]) => JSON.stringify(qc.getQueryData(k)).includes(fresh.lastSeenAt);
    for (const k of [
      keys.tasks('p'),
      pagesKey,
      keys.sprintPlan('p', 's', 'todo'),
      keys.milestoneTasks('p', 'm'),
      keys.task('t1'),
      keys.overview(),
      keys.workers('p'),
      keys.timelineFor('p', 'today'),
    ]) {
      expect(seen(k), JSON.stringify(k)).toBe(true);
    }
    expect(seen(keys.taskIndex('p', false))).toBe(false);
    expect(qc.getQueryState(keys.tasks('p'))!.dataUpdatedAt).toBe(before);
  });

  it('is driven by a successful fetch of an agent list, until unsubscribed', async () => {
    const qc = new QueryClient();
    const stop = installAgentPatching(qc);
    qc.setQueryData(keys.tasks('p'), [row('t1', agent())]);
    await qc.fetchQuery({ queryKey: keys.agentsFor('p'), queryFn: async () => [fresh] });
    expect((qc.getQueryData(keys.tasks('p')) as Row[])[0]!.assignedAgent!.lastSeenAt).toBe(fresh.lastSeenAt);
    stop();
    qc.setQueryData(keys.tasks('p'), [row('t1', agent())]);
    await qc.fetchQuery({ queryKey: keys.agentsFor('q'), queryFn: async () => [fresh] });
    expect((qc.getQueryData(keys.tasks('p')) as Row[])[0]!.assignedAgent!.lastSeenAt).toBe(agent().lastSeenAt);
  });
});
