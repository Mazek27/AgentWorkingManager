import type { ProjectMetrics } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CostCard } from './CostCard';

type Effort = ProjectMetrics['effort'];

const effort = (cost: Effort['cost']): Effort => ({
  steps: [],
  agents: [
    {
      agentId: 'a1',
      name: 'claude-code-1',
      count: 2,
      totalSeconds: 100,
      avgSeconds: 50,
      avgInputTokens: 1,
      avgOutputTokens: 1,
      costUsd: 1.5,
    },
    {
      agentId: null,
      name: 'You (UI)',
      count: 1,
      totalSeconds: 10,
      avgSeconds: 10,
      avgInputTokens: null,
      avgOutputTokens: null,
      costUsd: null,
    },
  ],
  models: [
    {
      model: 'claude-sonnet-5',
      count: 2,
      totalSeconds: 100,
      avgSeconds: 50,
      withTokens: 2,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      costUsd: 0.0123,
    },
    {
      model: null,
      count: 1,
      totalSeconds: 10,
      avgSeconds: 10,
      withTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: null,
    },
  ],
  cost,
});

const full = {
  totalUsd: 12.345,
  pricedEntries: 2,
  unpricedEntries: 1,
  tasks: [
    { taskId: 't1', taskKey: 'AWM-7', title: 'Costly task', costUsd: 0.5, budgetUsd: 0.6 },
    { taskId: 't2', taskKey: 'AWM-8', title: 'Free task', costUsd: 0.2, budgetUsd: null },
  ],
  prices: [{ model: 'claude-sonnet-5', input: 2, output: 10, cacheRead: 0.2 }],
  source: 'default' as const,
};

describe('CostCard', () => {
  it('renders the total, model costs, agents, top tasks, footnote and price table', () => {
    const html = renderStatic(<CostCard effort={effort(full)} projectId="p1" />);
    expect(html).toContain('>Cost</h2>');
    expect(html).toContain('>$12.35<');
    expect(html).toContain('>Cost</th>');
    expect(html).toContain('>$0.0123<');
    expect(html).toContain('claude-code-1');
    expect(html).not.toContain('You (UI)');
    expect(html).toContain('AWM-7');
    expect(html).toContain('of $0.6000 (83%)');
    expect(html.match(/data-testid="cost-budget"/g)).toHaveLength(1);
    expect(html).toContain('2 priced, 1 unpriced entries');
    expect(html).toContain('built-in defaults');
    expect(html).toContain('data-slot="collapsible"');
  });

  it('is hidden without a cost block and shows an empty state without priced entries', () => {
    expect(renderStatic(<CostCard effort={effort(undefined)} projectId="p1" />)).toBe('');
    const html = renderStatic(
      <CostCard effort={effort({ ...full, totalUsd: 0, pricedEntries: 0, tasks: [] })} projectId="p1" />,
    );
    expect(html).toContain('No priced token usage in this window');
    expect(html).not.toContain('Top tasks');
  });
});
