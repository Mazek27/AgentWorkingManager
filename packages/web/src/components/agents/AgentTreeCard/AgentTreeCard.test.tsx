import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { renderStatic } from '@/test/renderStatic';
import { AgentTreeCard } from './AgentTreeCard';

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

const row: AgentRowData = { agent, projectName: 'AWM', state: 'live', task: null, question: null };
const rollup = { agents: 3, live: 2, costUsd: 0.42, startedAt: agent.registeredAt, lastSeenAt: agent.lastSeenAt };
const toggle = <button type="button">3 agents &middot; $0.42</button>;

describe('AgentTreeCard', () => {
  it('a folded branch is one line: name, state and the roll-up, without task or time details', () => {
    const html = renderStatic(
      <AgentTreeCard row={row} rollup={rollup} ownCostUsd={0.1} now={NOW} toggle={toggle} folded />,
    );
    expect(html).toContain('data-folded="true"');
    expect(html).toContain('orchestrator');
    expect(html).toContain('3 agents');
    expect(html).not.toContain('no task');
    expect(html).not.toContain('seen ');
  });

  it('an open card shows state, task line, time since registration, cost and the branch row', () => {
    const html = renderStatic(<AgentTreeCard row={row} rollup={rollup} ownCostUsd={0.1} now={NOW} toggle={toggle} />);
    expect(html).not.toContain('data-folded');
    expect(html).toContain('Live');
    expect(html).toContain('no task');
    expect(html).toContain('up 1h');
    expect(html).toContain('aria-label="Cost of orchestrator"');
    expect(html).toContain('aria-label="Branch cost of orchestrator"');
    expect(html).toContain('>planner<');
  });

  it('a leaf has no branch row', () => {
    const html = renderStatic(<AgentTreeCard row={row} rollup={rollup} ownCostUsd={0.1} now={NOW} />);
    expect(html).not.toContain('Branch cost');
  });
});
