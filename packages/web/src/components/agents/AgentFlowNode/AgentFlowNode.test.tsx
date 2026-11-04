import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { AgentRowData } from '@/components/agents/AgentRow';
import type { AgentRowState } from '@/lib/agents/agents';
import { renderStatic } from '@/test/renderStatic';
import { AgentFlowNode, FLOW_NODE_HEIGHT, flowNodeHeight, flowNodePanelId, ProjectFlowTile } from './AgentFlowNode';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = {
  id: 'a1',
  name: 'orchestrator',
  projectId: 'p1',
  sessionLabel: null,
  role: 'planner',
  registeredAt: at(3_600_000),
  lastSeenAt: at(5_000),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
} as Agent;

const rowOf = (state: AgentRowState, a: Agent = agent): AgentRowData => ({
  agent: a,
  projectName: 'AWM',
  state,
  task: null,
  question: null,
});
const rollup = { agents: 3, live: 2, costUsd: 0.42, startedAt: agent.registeredAt, lastSeenAt: agent.lastSeenAt };
const none = { waiting: 0, stale: 0 };

describe('AgentFlowNode', () => {
  it.each([
    ['live', 'Live'],
    ['waiting', 'Waiting on you'],
    ['idle', 'Idle'],
    ['stale', 'Stale'],
  ] as const)('shows the %s state', (state, label) => {
    const html = renderStatic(<AgentFlowNode row={rowOf(state)} ownCostUsd={0.1} now={NOW} />);
    expect(html).toContain(`data-state="${state}"`);
    expect(html).toContain(label);
    expect(html).toContain('orchestrator');
    expect(html).toContain('>planner<');
  });

  it('loops a ring on the node of an agent waiting for you, and on no other', () => {
    const ring = (state: 'live' | 'waiting' | 'idle' | 'stale') =>
      renderStatic(<AgentFlowNode row={rowOf(state)} ownCostUsd={0.1} now={NOW} />).includes('data-wait-ring');
    expect(ring('waiting')).toBe(true);
    expect([ring('live'), ring('idle'), ring('stale')]).toEqual([false, false, false]);
  });

  it('keeps the chips in their own wrapping row, clear of the knob and never clipped', () => {
    const html = renderStatic(
      <AgentFlowNode
        row={rowOf('live')}
        ownCostUsd={0.1}
        rollup={rollup}
        onToggle={() => {}}
        finished={7}
        attention={{ waiting: 1, stale: 2 }}
        now={NOW}
      />,
    );
    expect(html).toContain('7 finished');
    expect(html).toContain('1 waiting');
    expect(html).toContain('2 stale');
    // The cost odometer clips its own digits; nothing around the state row, the chips or the node itself may clip.
    const afterCost = html.slice(html.indexOf('</span></span></span></div>') + 1);
    expect(afterCost).not.toContain('overflow-hidden');
    expect(html.slice(0, html.indexOf('>'))).not.toContain('overflow-hidden');
    const chips = html.match(/<div[^>]*data-chips[^>]*>/)?.[0] ?? '';
    expect(chips).toContain('flex-wrap');
    expect(chips).toContain('pr-5');
    // The chips sit in their own row, after the state / pill row.
    expect(html.indexOf('data-chips')).toBeGreaterThan(html.indexOf('Live'));
  });

  it('grows the node height with the chips it shows', () => {
    expect(flowNodeHeight(0)).toBe(FLOW_NODE_HEIGHT);
    expect(flowNodeHeight(2)).toBeGreaterThan(FLOW_NODE_HEIGHT);
    expect(flowNodeHeight(3)).toBeGreaterThan(flowNodeHeight(2));
  });

  it('a subagent shows only its sub id', () => {
    const sub = { ...agent, name: 'orchestrator/sub-a1b2c3d4', parentAgentId: 'a0' } as Agent;
    const html = renderStatic(<AgentFlowNode row={rowOf('live', sub)} ownCostUsd={0} now={NOW} />);
    expect(html).toContain('sub-a1b2c3d4');
    expect(html).not.toContain('orchestrator/');
  });

  it('a parent shows the summary and the fold knob', () => {
    const html = renderStatic(
      <AgentFlowNode row={rowOf('live')} ownCostUsd={0.1} rollup={rollup} onToggle={() => {}} now={NOW} />,
    );
    expect(html).toContain('3 agents');
    expect(html).toContain('$0.42');
    expect(html).toContain('aria-label="Fold the branch of orchestrator"');
    expect(html).toContain('aria-expanded="true"');
  });

  it('a folded parent still shows the waiting chip and offers to expand', () => {
    const html = renderStatic(
      <AgentFlowNode
        row={rowOf('live')}
        ownCostUsd={0.1}
        rollup={rollup}
        attention={{ waiting: 2, stale: 1 }}
        folded
        onToggle={() => {}}
        now={NOW}
      />,
    );
    expect(html).toContain('data-folded="true"');
    expect(html).toContain('2 waiting');
    expect(html).toContain('1 stale');
    expect(html).toContain('aria-label="Expand the branch of orchestrator"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('a leaf has no knob', () => {
    const html = renderStatic(<AgentFlowNode row={rowOf('live')} ownCostUsd={0.1} now={NOW} />);
    expect(html).not.toContain('the branch of');
  });

  describe('opening', () => {
    const toggle = () => {};
    const control = (html: string) => html.match(/<button[^>]*aria-controls="[^"]*"[^>]*>/)?.[0] ?? '';

    it('a closed node has a button pointing at its empty panel, and no preview', () => {
      const html = renderStatic(
        <AgentFlowNode
          row={rowOf('live')}
          ownCostUsd={0.1}
          now={NOW}
          onOpenChange={toggle}
          preview={<p>preview body</p>}
        />,
      );
      expect(control(html)).toContain('type="button"');
      expect(control(html)).toContain('aria-expanded="false"');
      expect(control(html)).toContain(`aria-controls="${flowNodePanelId('a1')}"`);
      expect(html).toMatch(new RegExp(`<div[^>]*id="${flowNodePanelId('a1')}"[^>]*hidden`));
      expect(html).not.toContain('preview body');
    });

    it('an open node shows the preview in its panel, below the header', () => {
      const html = renderStatic(
        <AgentFlowNode
          row={rowOf('live')}
          ownCostUsd={0.1}
          now={NOW}
          open
          onOpenChange={toggle}
          preview={<p>preview body</p>}
        />,
      );
      expect(control(html)).toContain('aria-expanded="true"');
      const panel = html.match(new RegExp(`<div[^>]*id="${flowNodePanelId('a1')}"[^>]*>`))?.[0] ?? '';
      expect(panel).not.toContain('hidden');
      expect(html.indexOf('preview body')).toBeGreaterThan(html.indexOf(panel));
      expect(html.indexOf('preview body')).toBeGreaterThan(html.indexOf('Live'));
    });

    it('keeps the fold knob out of the button, so a click on the knob does not open the node', () => {
      const html = renderStatic(
        <AgentFlowNode
          row={rowOf('live')}
          ownCostUsd={0.1}
          rollup={rollup}
          onToggle={toggle}
          now={NOW}
          open
          onOpenChange={toggle}
          preview={<p>preview body</p>}
        />,
      );
      expect(html).toContain('aria-label="Fold the branch of orchestrator"');
      // No button inside a button.
      expect(html).not.toMatch(/<button(?:(?!<\/button>).)*<button/);
    });

    it('has no control without onOpenChange', () => {
      const html = renderStatic(<AgentFlowNode row={rowOf('live')} ownCostUsd={0.1} now={NOW} />);
      expect(html).not.toContain('aria-controls');
      expect(html).not.toContain(flowNodePanelId('a1'));
    });
  });

  it('shows the finished chip', () => {
    const html = renderStatic(<AgentFlowNode row={rowOf('live')} ownCostUsd={0.1} finished={2} now={NOW} />);
    expect(html).toContain('2 finished');
  });
});

describe('ProjectFlowTile', () => {
  it('links the project and shows agents, cost, live count, chips and knob', () => {
    const html = renderStatic(
      <ProjectFlowTile
        project={{ id: 'p1', name: 'AWM' }}
        agents={3}
        costUsd={1.5}
        live={2}
        attention={{ waiting: 1, stale: 0 }}
        onToggle={() => {}}
      />,
    );
    expect(html).toContain('href="/projects/p1"');
    expect(html).toContain('3 agents');
    expect(html).toContain('$1.50');
    expect(html).toContain('2 live');
    expect(html).toContain('1 waiting');
    expect(html).toContain('aria-label="Fold the branch of AWM"');
  });

  it('without agents says so and has no knob', () => {
    const html = renderStatic(
      <ProjectFlowTile project={{ id: 'p1', name: 'AWM' }} agents={0} costUsd={0} live={0} attention={none} />,
    );
    expect(html).toContain('no agents');
    expect(html).not.toContain('the branch of');
  });
});
