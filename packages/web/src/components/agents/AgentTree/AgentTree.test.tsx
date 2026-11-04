import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { agentRowState } from '@/lib/agents/agents';
import { renderStatic } from '@/test/renderStatic';
import { AgentTree } from './AgentTree';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (id: string, name: string, parent: string | null, regAgo: number, over: Partial<Agent> = {}): Agent =>
  ({
    id,
    name,
    projectId: 'p1',
    sessionLabel: null,
    role: null,
    registeredAt: at(regAgo),
    lastSeenAt: at(5_000),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    parentAgentId: parent,
    ...over,
  }) as Agent;

const rowOf = (a: Agent, task: AgentRowData['task'] = null): AgentRowData => ({
  agent: a,
  projectName: 'AWM',
  state: agentRowState(a, null, NOW),
  task,
  question: null,
});

const rows = [
  rowOf(agent('m', 'orchestrator', null, 3_600_000, { role: 'planner' })),
  rowOf(agent('c1', 'impl-1', 'm', 1_800_000)),
  rowOf(agent('c2', 'impl-2', 'm', 900_000)),
  rowOf(agent('g1', 'helper', 'c1', 100_000)),
  rowOf(agent('solo', 'other-session', null, 7_200_000)),
];
const cost = new Map([
  ['m', 1],
  ['c1', 0.25],
  ['c2', 0.5],
  ['g1', 0.25],
]);

describe('AgentTree', () => {
  const html = renderStatic(<AgentTree rows={rows} costOf={(id) => cost.get(id)} now={NOW} />);

  it('renders the roots and nests the children with the labelled groups', () => {
    expect(html).toContain('aria-label="Agent tree"');
    for (const n of ['orchestrator', 'impl-1', 'impl-2', 'helper', 'other-session']) expect(html).toContain(n);
    expect(html).toContain('aria-label="Agents started by orchestrator"');
    expect(html).toContain('aria-label="Agents started by impl-1"');
    // The oldest root first, children in registration order.
    expect(html.indexOf('other-session')).toBeLessThan(html.indexOf('orchestrator'));
    expect(html.indexOf('impl-1')).toBeLessThan(html.indexOf('impl-2'));
  });

  it('shows the roll-up of each branch in its fold control (cost = sum of the branch)', () => {
    expect(html).toContain('4 agents · $2.00');
    expect(html).toContain('2 agents · $0.50');
    expect(html).toContain('aria-label="Fold the branch of orchestrator: 4 agents · $2.00"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('>planner<');
  });

  it('a leaf has no fold control', () => {
    expect(html).not.toContain('the branch of helper');
    expect(html).not.toContain('the branch of other-session');
  });

  it('says so when there is nothing to show', () => {
    expect(renderStatic(<AgentTree rows={[]} costOf={() => 0} now={NOW} />)).toContain('No agents right now.');
  });

  it('starts with the branches named in ?folded= folded (a reload keeps the view)', () => {
    const folded = renderStatic(<AgentTree rows={rows} costOf={(id) => cost.get(id)} now={NOW} />, {
      route: '/agents?view=tree&folded=m',
    });
    expect(folded).toContain('aria-label="Expand the branch of orchestrator');
    expect(folded).toContain('aria-label="Fold the branch of impl-1');
  });
});
