import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { agentRowState } from '@/lib/agents/agents';
import { renderStatic } from '@/test/renderStatic';
import { AgentFlowMap } from './AgentFlowMap';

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

const rowOf = (a: Agent, state?: AgentRowData['state']): AgentRowData => ({
  agent: a,
  projectName: 'AWM',
  state: state ?? agentRowState(a, null, NOW),
  task: null,
  question: null,
});

const projects = [
  { id: 'p1', name: 'AWM' },
  { id: 'p2', name: 'Empty project' },
];
const props = { projects, costOf: () => 0.1, now: NOW };
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

describe('AgentFlowMap', () => {
  const rows = [
    rowOf(agent('m', 'orchestrator', null, 3_600_000)),
    rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000)),
    rowOf(agent('c2', 'orchestrator/sub-bbb', 'm', 900_000)),
  ];
  const html = renderStatic(<AgentFlowMap rows={rows} {...props} />);

  it('connects an orchestrator with its subagents under the project tile', () => {
    expect(html).toContain('aria-label="Agent flow map"');
    for (const n of ['orchestrator', 'sub-aaa', 'sub-bbb', 'AWM']) expect(html).toContain(n);
    // project tile -> orchestrator, orchestrator -> 2 subagents (the empty project has no link)
    expect(count(html, /<path /g)).toBe(3);
  });

  it('dims a stale node and dashes its link from the data alone, with no animation class on first render', () => {
    const stale = [
      rowOf(agent('m', 'orchestrator', null, 3_600_000)),
      rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000, { staleAt: at(1_000) }), 'stale'),
      rowOf(agent('c2', 'orchestrator/sub-bbb', 'm', 900_000)),
    ];
    const out = renderStatic(<AgentFlowMap rows={stale} {...props} />);
    expect(count(out, /stroke-dasharray="5 4"/g)).toBe(1);
    expect(count(out, /data-stale="true"/g)).toBe(1);
    expect(out).toContain('opacity-60');
    expect(out).not.toContain('awm-node-in');
    expect(out).not.toContain('awm-node-fail');
    expect(html).not.toContain('stroke-dasharray');
  });

  it('shows a tile for a project without agents', () => {
    expect(html).toContain('Empty project');
    expect(html).toContain('no agents');
  });

  it('scrolls inside its frame', () => {
    expect(html).toMatch(/role="region"[^>]*class="[^"]*overflow-auto/);
    expect(html).toContain('min-w-0');
  });

  it('keeps the waiting count of a folded branch on its ancestor and the project tile', () => {
    const withWaiting = [
      rowOf(agent('m', 'orchestrator', null, 3_600_000)),
      rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000)),
      rowOf(agent('g1', 'orchestrator/sub-ggg', 'c1', 900_000), 'waiting'),
    ];
    const open = renderStatic(<AgentFlowMap rows={withWaiting} {...props} />);
    expect(open).toContain('sub-ggg');
    const folded = renderStatic(<AgentFlowMap rows={withWaiting} {...props} />, {
      route: '/agents?view=tree&folded=c1',
    });
    expect(folded).not.toContain('sub-ggg');
    // the folded sub-aaa, its ancestor orchestrator and the project tile
    expect(count(folded, /1 waiting/g)).toBe(3);
  });

  it('folds a project tile (project:<id> in ?folded=)', () => {
    const f = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?folded=project:p1' });
    expect(f).not.toContain('sub-aaa');
    expect(f).toContain('AWM');
  });

  it('says so with no projects and no agents', () => {
    expect(renderStatic(<AgentFlowMap rows={[]} projects={[]} costOf={() => 0} now={NOW} />)).toContain(
      'No agents right now.',
    );
  });

  describe('activity strips', () => {
    const rs = [
      rowOf(agent('m', 'orchestrator', null, 3_600_000)),
      rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000)),
      rowOf(agent('r1', 'orchestrator/sub-rrr', 'm', 900_000, { removedAt: '2026-11-03T11:00:00.000Z' })),
    ];
    const projectsData = (toolTrace: boolean) => [keys.projects(), [{ id: 'p1', name: 'AWM', toolTrace }]] as const;
    const strips = (html: string) => count(html, /data-activity-strip/g);

    it('shows one strip per live node when the project traces, none for removed agents', () => {
      const html = renderStatic(<AgentFlowMap rows={rs} {...props} />, { data: [projectsData(true)] });
      expect(strips(html)).toBe(2);
    });

    it('shows none with toolTrace off, and none on a folded node', () => {
      expect(strips(renderStatic(<AgentFlowMap rows={rs} {...props} />, { data: [projectsData(false)] }))).toBe(0);
      const folded = renderStatic(<AgentFlowMap rows={rs} {...props} />, {
        route: '/agents?view=tree&folded=m',
        data: [projectsData(true)],
      });
      expect(strips(folded)).toBe(0);
    });
  });
});
