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
  it('renders a row per step (avg time, avg tokens) and the agent and model tables in a disclosure', () => {
    const html = renderStatic(
      <StepEffortCard
        effort={{
          steps: [
            step({}),
            step({
              title: 'Review',
              count: 1,
              totalSeconds: 45,
              avgSeconds: 45,
              avgInputTokens: null,
              avgOutputTokens: null,
            }),
          ],
          agents: [agent({}), agent({ agentId: null, name: 'You (UI)', count: 1 })],
          models: [
            {
              model: 'claude-haiku-4-5',
              count: 3,
              totalSeconds: 3 * 754,
              avgSeconds: 754,
              withTokens: 3,
              inputTokens: 90_000,
              outputTokens: 12_000,
              cacheReadTokens: 1_500_000,
            },
            {
              model: null,
              count: 1,
              totalSeconds: 45,
              avgSeconds: 45,
              withTokens: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
            },
          ],
        }}
      />,
    );
    expect(html).toContain('id="metrics-effort"');
    expect(html).toContain('>Effort per step</h2>');
    expect(html).toContain('data-slot="collapsible"');
    expect(html).toContain('Per agent and per model');
    expect(html).toContain('>Per agent</caption>');
    expect(html).toContain('>Write tests</span>');
    expect(html).toMatch(/>12m<\/span><span[^>]*>34k<\/span>/);
    // Unknown token averages show "-".
    expect(html).toMatch(/>45s<\/span><span[^>]*>–<\/span>/);
    expect(html).toContain('claude-code-3f2a9c');
    expect(html).toMatch(/text-muted">You \(UI\)<\/td>/);
    expect(html).not.toContain('No measured steps in this window');
    // Per model: token sums; the unknown model is muted, its tokens "-".
    expect(html).toContain('>Per model</caption>');
    expect(html).toMatch(
      />claude-haiku-4-5<\/td><td[^>]*>3<\/td><td[^>]*>12m<\/td><td[^>]*>90k<\/td><td[^>]*>12k<\/td><td[^>]*>1.5M<\/td><td[^>]*>37m<\/td>/,
    );
    expect(html).toMatch(
      /text-muted">Unknown<\/td><td[^>]*>1<\/td><td[^>]*>45s<\/td><td[^>]*>-<\/td><td[^>]*>-<\/td><td[^>]*>-<\/td>/,
    );
  });

  it('shows a model chip on a step row only when the step has a model', () => {
    const html = renderStatic(
      <StepEffortCard
        effort={{
          steps: [step({ model: 'sonnet' }), step({ title: 'Review', model: null }), step({ title: 'Deploy' })],
          agents: [],
          models: [],
        }}
      />,
    );
    expect(html.match(/>sonnet</g)).toHaveLength(1);
  });

  it('hides the model table without models', () => {
    const html = renderStatic(<StepEffortCard effort={{ steps: [step({})], agents: [agent({})], models: [] }} />);
    expect(html).not.toContain('Per model');
  });

  it('has an empty state', () => {
    const html = renderStatic(<StepEffortCard effort={{ steps: [], agents: [], models: [] }} />);
    expect(html).toContain('No measured steps in this window');
    expect(html).not.toContain('<table');
  });
});
