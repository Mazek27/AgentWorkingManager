import type { AgentMetrics } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentsCard, doneText, mergeAgentRows } from './AgentsCard';

const H = 3_600_000;


describe('AgentsCard', () => {
  const agent = (over: Partial<AgentMetrics>): AgentMetrics => ({
    agentId: 'a1',
    name: 'main',
    sessions: 38,
    totalSessionMs: 41 * H + 10 * 60_000,
    longestSessionMs: 3 * H + 2 * 60_000,
    tasksCompleted: 9,
    subtasksCompleted: 40,
    lastActiveAt: '2026-01-15T12:00:00.000Z',
    ...over,
  });

  it('renders one row per actor with the done counts', () => {
    const html = renderToStaticMarkup(
      <AgentsCard agents={[agent({}), agent({ agentId: null, name: 'You (UI)', tasksCompleted: 0, subtasksCompleted: 0 })]} now={Date.parse('2026-01-15T12:30:00.000Z')} />,
    );
    expect(html).toContain('<th class="py-2 px-2 text-left font-semibold border-b border-line pl-0">Agent</th>');
    expect(html).toContain('1d 17h');
    expect(html).toContain('3h 02m');
    expect(html).toContain('9<span class="text-muted"> / 40</span>');
    expect(html).toContain('Last active 30m ago');
    expect(html).toContain('You (UI)');
    expect(html).not.toContain('Last active column');
    expect(doneText({ tasksCompleted: 0, subtasksCompleted: 0 })).toEqual({ tasks: '0', subtasks: null });
    expect(doneText({ tasksCompleted: 0, subtasksCompleted: 3 })).toEqual({ tasks: '0', subtasks: '/ 3' });
  });

  it('merges open/done counts and appends unlisted rows', () => {
    const html = renderToStaticMarkup(
      <AgentsCard
        agents={[agent({}), agent({ agentId: 'a2', name: 'idle' })]}
        byAgent={[
          { agentId: 'a1', name: 'main', open: 4, done: 7 },
          { agentId: null, name: 'You (UI)', open: 0, done: 5 },
        ]}
        now={0}
      />,
    );
    expect(html).toContain('Open: assigned tasks not done');
    expect(html).toContain('Done: tasks completed in the throughput weeks');
    expect(html).toContain('tabular-nums border-b border-divider">4</td>');
    expect(html).toContain('You (UI)');
    expect(mergeAgentRows([agent({ agentId: 'a2' })], []).map((r) => [r.open, r.done])).toEqual([[0, 0]]);
  });

  it('has an empty state', () => {
    const html = renderToStaticMarkup(<AgentsCard agents={[]} now={0} />);
    expect(html).toContain('No agent sessions in this window.');
    expect(html).not.toContain('<table');
  });
});
