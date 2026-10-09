import type { AgentEffort, StepEffort } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { StepEffortCard } from './StepEffortCard';

const step = (over: Partial<StepEffort>): StepEffort => ({
  title: 'Write tests',
  count: 3,
  totalSeconds: 3 * 754,
  avgSeconds: 754,
  avgInputTokens: 30_000,
  avgOutputTokens: 4_000,
  ...over,
});
const agent = (over: Partial<AgentEffort>): AgentEffort => ({
  agentId: 'a1',
  name: 'claude-code-3f2a9c',
  count: 3,
  totalSeconds: 3 * 754,
  avgSeconds: 754,
  avgInputTokens: 30_000,
  avgOutputTokens: 4_000,
  ...over,
});

describe('StepEffortCard', () => {
  it('renders a row per step and per agent: count, avg time, avg in / out tokens, total', () => {
    const html = renderStatic(
      <StepEffortCard
        effort={{
          steps: [step({}), step({ title: 'Review', count: 1, totalSeconds: 45, avgSeconds: 45, avgInputTokens: null, avgOutputTokens: null })],
          agents: [agent({}), agent({ agentId: null, name: 'You (UI)', count: 1 })],
        }}
      />,
    );
    expect(html).toContain('id="metrics-effort"');
    expect(html).toContain('>Effort per step</h2>');
    expect(html).toContain('>Per step</caption>');
    expect(html).toContain('>Per agent</caption>');
    expect(html).toMatch(/>Write tests<\/td><td[^>]*>3<\/td><td[^>]*>12m<\/td><td[^>]*>30k<\/td><td[^>]*>4k<\/td><td[^>]*>37m<\/td>/);
    // Unknown token averages show "-".
    expect(html).toMatch(/>Review<\/td><td[^>]*>1<\/td><td[^>]*>45s<\/td><td[^>]*>-<\/td><td[^>]*>-<\/td><td[^>]*>45s<\/td>/);
    expect(html).toContain('claude-code-3f2a9c');
    expect(html).toMatch(/text-muted">You \(UI\)<\/td>/);
    expect(html).not.toContain('No measured steps in this window');
  });

  it('has an empty state', () => {
    const html = renderStatic(<StepEffortCard effort={{ steps: [], agents: [] }} />);
    expect(html).toContain('No measured steps in this window');
    expect(html).not.toContain('<table');
  });
});
