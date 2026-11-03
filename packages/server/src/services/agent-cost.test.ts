import { DEFAULT_MODEL_PRICES, type Effort } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { buildAgentCosts } from './agent-cost.js';

const eff = (over: Partial<Effort> = {}): Effort => ({
  seconds: 60,
  measuredAt: '2026-01-01T00:10:00.000Z',
  agentId: 'a1',
  ...over,
});

describe('buildAgentCosts', () => {
  it('sums time and priced cost per agent, skips efforts without an agent, null cost when nothing is priced', () => {
    const r = buildAgentCosts(
      [
        { projectId: 'p', effort: eff({ seconds: 10, outputTokens: 1_000_000, model: 'claude-opus-4-5' }) },
        { projectId: 'p', effort: eff({ seconds: 5, outputTokens: 1_000_000, model: 'claude-opus-4-5' }) },
        { projectId: 'p', effort: eff({ agentId: 'a2', seconds: 7 }) },
        { projectId: 'p', effort: eff({ agentId: null, seconds: 99 }) },
      ],
      DEFAULT_MODEL_PRICES,
    );
    expect(r.map((x) => x.agentId)).toEqual(['a1', 'a2']);
    expect(r[0]).toMatchObject({ entries: 2, seconds: 15 });
    expect(r[0]!.costUsd).toBeGreaterThan(0);
    expect(r[1]).toMatchObject({ entries: 1, seconds: 7, costUsd: null });
  });
});
