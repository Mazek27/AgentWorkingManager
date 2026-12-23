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

  it('draws on a canvas and lists every node for keyboards and screen readers', () => {
    expect(html).toContain('aria-label="Agent flow map"');
    expect(html).toContain('<canvas');
    expect(html).toContain('aria-label="Agents on the map"');
    for (const n of ['orchestrator', 'sub-aaa', 'sub-bbb', 'AWM']) expect(html).toContain(n);
    expect(count(html, /data-node="agent"/g)).toBe(3);
    expect(count(html, /data-node="project"/g)).toBe(1);
  });

  it('lists what an agent says it is doing, and its task title until it says so', () => {
    const task = { id: 't', key: 'AWM-1', title: 'The task title', projectId: 'p1', status: 'todo' };
    const withText = rowOf(agent('m', 'lead', null, 3_600_000, { description: 'Moves the map to a canvas.' }));
    const without = { ...rowOf(agent('w', 'other', null, 3_600_000)), task } as unknown as AgentRowData;
    const out = renderStatic(<AgentFlowMap rows={[withText, without]} {...props} />);
    expect(out).toContain('Moves the map to a canvas.');
    expect(out).toContain('The task title');
  });

  it('has zoom controls', () => {
    for (const label of ['Zoom in', 'Zoom out']) expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain('>Fit<');
    expect(html).toContain('>100%<');
  });

  it('marks a stale node from the data alone', () => {
    const stale = [
      rowOf(agent('m', 'orchestrator', null, 3_600_000)),
      rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000, { staleAt: at(1_000) }), 'stale'),
      rowOf(agent('c2', 'orchestrator/sub-bbb', 'm', 900_000)),
    ];
    const out = renderStatic(<AgentFlowMap rows={stale} {...props} />);
    expect(count(out, /data-stale="true"/g)).toBe(1);
    expect(html).not.toContain('data-stale');
  });

  it('has no tile for a project without agents', () => {
    expect(html).not.toContain('Empty project');
    expect(html).not.toContain('no agents');
  });

  it('has no tile for a project whose agents are all hidden, and says so when none is left', () => {
    const gone = [rowOf({ ...agent('m', 'orchestrator', null, 1000), removedAt: at(0) })];
    const isShown = (a: { removedAt: string | null }) => a.removedAt === null;
    const empty = renderStatic(<AgentFlowMap rows={gone} {...props} isShown={isShown} />);
    expect(empty).not.toContain('AWM');
    expect(empty).toContain('No agents right now.');
    expect(renderStatic(<AgentFlowMap rows={gone} {...props} />)).toContain('AWM');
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

  it('shows how many finished agents a node has folded away', () => {
    const gone = [rows[0]!, rowOf(agent('c1', 'orchestrator/sub-aaa', 'm', 1_800_000, { removedAt: at(0) }))];
    const out = renderStatic(<AgentFlowMap rows={gone} {...props} isShown={(a) => a.removedAt === null} />);
    expect(out).toContain('1 finished');
  });

  it('folds a project tile (project:<id> in ?folded=)', () => {
    const f = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?folded=project:p1' });
    expect(f).not.toContain('sub-aaa');
    expect(f).toContain('AWM');
  });

  describe('?open=', () => {
    const HINT = /This project does not record tool calls/g;
    const expanded = (html: string) =>
      (html.match(/<button[^>]*aria-controls="[^"]*"[^>]*>/g) ?? []).filter((b) => b.includes('aria-expanded="true"'));

    it('opens no node by default', () => {
      expect(expanded(html)).toEqual([]);
      expect(count(html, HINT)).toBe(0);
    });

    it('opens the one named node: its button is expanded and only it has a preview', () => {
      const open = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?open=c1' });
      expect(expanded(open)).toHaveLength(1);
      expect(expanded(open)[0]).toContain('aria-label="Preview sub-aaa"');
      // The preview's trace section, here its off hint, appears once: the closed nodes mount no preview.
      expect(count(open, HINT)).toBe(1);
    });

    it('offers every agent node a control, closed ones too, but no project tile', () => {
      const controls = html.match(/<button[^>]*aria-controls="[^"]*"[^>]*>/g) ?? [];
      expect(controls).toHaveLength(3);
      const tile = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?open=project:p1' });
      expect(expanded(tile)).toEqual([]);
      expect(count(tile, HINT)).toBe(0);
    });

    it('opens nothing for an unknown agent or one hidden in a folded branch', () => {
      const unknown = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?open=nope' });
      expect(expanded(unknown)).toEqual([]);
      const hidden = renderStatic(<AgentFlowMap rows={rows} {...props} />, { route: '/agents?open=c1&folded=m' });
      expect(expanded(hidden)).toEqual([]);
      expect(count(hidden, HINT)).toBe(0);
    });

    it('lists the children of an open orchestrator, costliest first', () => {
      const costs: Record<string, number> = { m: 1, c1: 0.2, c2: 0.5 };
      const open = renderStatic(<AgentFlowMap rows={rows} {...props} costOf={(id) => costs[id]} />, {
        route: '/agents?open=m',
      });
      const panel = open.slice(open.indexOf('id="flow-node-panel"'));
      expect(panel).toContain('Branch');
      expect(panel.indexOf('Preview sub-bbb')).toBeLessThan(panel.indexOf('Preview sub-aaa'));
    });

    it('takes the trace setting from the project of the open agent', () => {
      const route = { route: '/agents?open=c1' };
      const on = [{ id: 'p1', name: 'AWM', toolTrace: true }];
      expect(count(renderStatic(<AgentFlowMap rows={rows} {...props} projects={on} />, route), HINT)).toBe(0);
      const off = [{ id: 'p1', name: 'AWM', toolTrace: false }];
      expect(count(renderStatic(<AgentFlowMap rows={rows} {...props} projects={off} />, route), HINT)).toBe(1);
      // Not listed (yet): no hint to turn on something that may be on.
      expect(count(renderStatic(<AgentFlowMap rows={rows} {...props} projects={[]} />, route), HINT)).toBe(0);
    });
  });

  it('names the running tool calls of a traced project in the agent list', () => {
    const data = [
      [keys.projects(), [{ id: 'p1', name: 'AWM', toolTrace: true }]],
      [
        keys.agentToolCalls('m'),
        {
          agentId: 'm',
          enabled: true,
          calls: [],
          running: [{ toolUseId: 'u1', tool: 'Bash', summary: 'pnpm test', at: at(1000) }],
        },
      ],
    ] as const;
    const out = renderStatic(<AgentFlowMap rows={rows} {...props} />, { data: [...data] });
    expect(out).toContain('data-running-tool="Bash"');
    expect(out).toContain('pnpm test');
    expect(html).not.toContain('data-running-tool');
  });

  it('says so with no agents, whatever projects exist', () => {
    expect(renderStatic(<AgentFlowMap rows={[]} {...props} />)).toContain('No agents right now.');
  });
});
