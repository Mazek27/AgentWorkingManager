import type { Agent } from '@awm/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { agentRowState } from '@/lib/agents/agents';
import { renderStatic } from '@/test/renderStatic';
import { AgentOutline } from './AgentOutline';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const agent = (id: string, name: string, parent: string | null): Agent =>
  ({
    id,
    name,
    projectId: 'p1',
    sessionLabel: null,
    role: null,
    registeredAt: at(3_600_000),
    lastSeenAt: at(5_000),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    parentAgentId: parent,
  }) as Agent;
const rowOf = (a: Agent, state?: AgentRowData['state']): AgentRowData => ({
  agent: a,
  projectName: 'AWM',
  state: state ?? agentRowState(a, null, NOW),
  task: null,
  question: null,
});
const props = {
  projects: [
    { id: 'p1', name: 'AWM' },
    { id: 'p2', name: 'Empty project' },
  ],
  costOf: () => 0.1,
  now: NOW,
};

afterEach(() => vi.unstubAllGlobals());

describe('AgentOutline', () => {
  const rows = [rowOf(agent('m', 'orchestrator', null)), rowOf(agent('c1', 'orchestrator/sub-aaa', 'm'), 'waiting')];
  const html = renderStatic(<AgentOutline rows={rows} {...props} />);

  it('groups by project, leaves out one without agents, and names a subagent by its sub id', () => {
    expect(html).toContain('2 agents');
    expect(html).not.toContain('no agents');
    expect(html).not.toContain('Empty project');
    expect(html).toContain('sub-aaa');
    expect(html).not.toContain('orchestrator/sub-aaa');
  });

  it('says so when no project has a shown agent', () => {
    expect(renderStatic(<AgentOutline rows={rows} {...props} isShown={() => false} />)).toContain(
      'No agents right now.',
    );
  });

  it('shows the waiting chip on the project header and keeps the sheet closed', () => {
    expect(html).toContain('1 waiting');
    expect(html).not.toContain('Close preview');
  });

  it('gives rows and fold buttons 44px targets', () => {
    expect(html).toContain('aria-label="Preview sub-aaa"');
    expect(html).toContain('size-11');
    expect(html).toContain('min-h-11');
  });

  it('folds a project from ?folded=project:<id>', () => {
    const folded = renderStatic(<AgentOutline rows={rows} {...props} />, { route: '/agents?folded=project:p1' });
    expect(folded).toContain('aria-expanded="false"');
  });

  it('draws no agent row before it is near the viewport, and keeps the project header', () => {
    vi.stubGlobal('IntersectionObserver', class {});
    const windowed = renderStatic(<AgentOutline rows={rows} {...props} />);
    expect(windowed).not.toContain('Preview sub-aaa');
    expect(windowed).toContain('style="height:72px"');
    expect(windowed).toContain('2 agents');
  });
});
